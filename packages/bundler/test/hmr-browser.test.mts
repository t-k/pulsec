import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createBundler, createHmrRuntime } from '../dist/index.mjs';

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function waitForChromePort(proc, profileDir, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    let done = false;
    const activePortFile = path.join(profileDir, 'DevToolsActivePort');
    const finish = (port, err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poll);
      proc.stderr.off('data', onData);
      if (err) reject(err);
      else resolve(port);
    };
    const timer = setTimeout(() => finish(0, new Error(`Timed out waiting for Chrome DevTools port (stderr: ${buf.slice(0, 300)})`)), timeoutMs);
    const onData = (chunk) => {
      buf += String(chunk);
      const m = buf.match(/DevTools listening on ws:\/\/(?:127\.0\.0\.1|\[::1\]|localhost):(\d+)\//);
      if (m) finish(Number(m[1]));
    };
    const poll = setInterval(() => {
      try {
        if (fs.existsSync(activePortFile)) {
          const firstLine = fs.readFileSync(activePortFile, 'utf8').split(/\r?\n/)[0].trim();
          const p = Number(firstLine);
          if (p > 0) finish(p);
        }
      } catch {
        // retry
      }
    }, 100);
    proc.stderr.on('data', onData);
    proc.once('exit', (code) => {
      finish(0, new Error(`Chrome exited prematurely with code ${code} (stderr: ${buf.slice(0, 300)})`));
    });
  });
}

async function waitForCdpWsUrl(port, expectedPrefix, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = await res.json();
        const page = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl && (!expectedPrefix || (t.url && t.url.startsWith(expectedPrefix))));
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {
      // retry until Chrome CDP is listening
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('Timed out waiting for headless Chrome CDP endpoint');
}

function createCdpClient(wsUrl, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    let settled = false;
    const pending = new Map();
    const failAll = (err) => {
      for (const { rej, timer } of pending.values()) {
        clearTimeout(timer);
        rej(err);
      }
      pending.clear();
      if (!settled) {
        settled = true;
        clearTimeout(connTimer);
        reject(err);
      }
    };
    const connTimer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      failAll(new Error('CDP WebSocket connection timed out'));
    }, timeoutMs);

    ws.addEventListener('open', () => {
      settled = true;
      clearTimeout(connTimer);
      resolve({
        send(method, params = {}) {
          if (ws.readyState !== WebSocket.OPEN) {
            return Promise.reject(new Error('CDP WebSocket is not open'));
          }
          const id = nextId++;
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`CDP command timed out: ${method}`));
            }, timeoutMs);
            pending.set(id, { res, rej, timer });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          try { ws.close(); } catch { /* ignore */ }
        },
      });
    });
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { res, rej, timer } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || 'CDP error'));
        else res(msg.result);
      }
    });
    ws.addEventListener('error', () => failAll(new Error('CDP WebSocket error')));
    ws.addEventListener('close', () => failAll(new Error('CDP WebSocket closed')));
  });
}

test('HMR Browser E2E: applies live ESM TypeScript HMR patch in real headless Chrome while preserving DOM input state', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin || typeof WebSocket !== 'function') {
    t.skip('Headless Chrome or global WebSocket not available in this environment');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-hmr-browser-'));
  const chromeProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-chrome-prof-'));
  let server = null;
  let chrome = null;
  let cdp = null;

  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    const helperPath = path.join(dir, 'src/helper.ts');
    const entryPath = path.join(dir, 'src/entry.ts');
    fs.writeFileSync(helperPath, `export const factor: number = 10;\nif (import.meta.hot) { import.meta.hot.accept(); }\n`, 'utf8');
    fs.writeFileSync(entryPath, `
      import { factor } from './helper.ts';
      export const label: string = 'v1:' + (3 * factor);
      if (typeof document !== 'undefined') {
        const el = document.getElementById('out');
        if (el) el.textContent = label;
      }
      if (import.meta.hot) { import.meta.hot.accept(); }
    `, 'utf8');

    const bundler = createBundler({ entry: 'src/entry.ts', cwd: dir, format: 'esm' });
    bundler.build();
    const p0 = bundler.update(helperPath);
    const p1 = bundler.update(entryPath);

    // Inline the real createHmrRuntime implementation into the served HTML page
    const runtimeSrc = `(${createHmrRuntime.toString()})`;
    const html = `<!doctype html>
<html>
  <body>
    <input id="user-state" value="" />
    <div id="out"></div>
    <script>
      window.__loads = (window.__loads || 0) + 1;
      const createHmrRuntime = ${runtimeSrc};
      // Helper used by createHmrRuntime inside browser
      function toPosix(p) { return String(p).replace(/\\\\/g, '/'); }
      const path = {
        posix: {
          dirname(p) { const i = p.lastIndexOf('/'); return i < 0 ? '.' : (i === 0 ? '/' : p.slice(0, i)); },
          join(a, b) { return (a === '.' ? '' : a + '/') + b; },
          normalize(p) {
            const abs = p.startsWith('/');
            const parts = p.split('/');
            const out = [];
            for (const part of parts) {
              if (!part || part === '.') continue;
              if (part === '..') out.pop();
              else out.push(part);
            }
            return (abs ? '/' : '') + out.join('/');
          },
        },
      };
      function normalizeAcceptDepKey(ownerId, depSpec) {
        if (typeof depSpec !== 'string') return depSpec;
        if (depSpec.startsWith('./') || depSpec.startsWith('../')) {
          const dir = path.posix.dirname(toPosix(ownerId));
          const joined = dir === '.' ? depSpec : path.posix.join(dir, depSpec);
          return path.posix.normalize(joined);
        }
        return depSpec;
      }
      try {
        window.__rt = createHmrRuntime(1);
        window.__r0 = window.__rt.applyPatch(${JSON.stringify(p0)});
        window.__r1 = window.__rt.applyPatch(${JSON.stringify(p1)});
        window.__rt.require(${JSON.stringify(p1.updates[0].id)});
      } catch (e) {
        window.__err = String(e && e.stack || e);
      }
    </script>
  </body>
</html>`;

    server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const httpPort = server.address().port;

    chrome = spawn(chromeBin, [
      '--headless=new',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${chromeProfile}`,
      '--remote-debugging-port=0',
      `http://127.0.0.1:${httpPort}/`,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });

    const cdpPort = await waitForChromePort(chrome, chromeProfile);
    const wsUrl = await waitForCdpWsUrl(cdpPort, `http://127.0.0.1:${httpPort}`);
    cdp = await createCdpClient(wsUrl);
    await cdp.send('Runtime.enable');

    const evalJs = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'Browser eval error');
      return r.result.value;
    };

    // Wait for initial render
    for (let i = 0; i < 40; i++) {
      const txt = await evalJs(`document.getElementById('out')?.textContent`);
      if (txt === 'v1:30') break;
      const err = await evalJs(`window.__err || null`);
      if (err) throw new Error('Browser script error: ' + err);
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(await evalJs(`document.getElementById('out').textContent`), 'v1:30');

    // Simulate user typing into DOM input state (must survive HMR without reload!)
    await evalJs(`document.getElementById('user-state').value = 'preserved-state'`);

    // Edit entry.ts (ESM TypeScript) on disk and generate real HMR patch
    fs.writeFileSync(entryPath, `
      import { factor } from './helper.ts';
      export const label: string = 'v2:' + (3 * factor + 1);
      if (typeof document !== 'undefined') {
        const el = document.getElementById('out');
        if (el) el.textContent = label;
      }
      if (import.meta.hot) { import.meta.hot.accept(); }
    `, 'utf8');
    const p2 = bundler.update(entryPath);
    assert.equal(p2.type, 'update');

    // Deliver and apply the HMR patch live inside headless Chrome!
    const applyRes = await evalJs(`window.__rt.applyPatch(${JSON.stringify(p2)})`);
    assert.equal(applyRes.applied, true);
    assert.equal(await evalJs(`document.getElementById('out').textContent`), 'v2:31');
    assert.equal(await evalJs(`document.getElementById('user-state').value`), 'preserved-state');
    assert.equal(await evalJs(`window.__loads`), 1, 'page must NOT have reloaded');
  } finally {
    if (cdp) cdp.close();
    if (chrome && chrome.pid) {
      const exited = new Promise((r) => chrome.once('exit', r));
      try { chrome.kill('SIGTERM'); } catch { /* ignore */ }
      await Promise.race([exited, new Promise(r => setTimeout(r, 1500))]);
      if (chrome.exitCode === null) {
        try { chrome.kill('SIGKILL'); } catch { /* ignore */ }
        await Promise.race([exited, new Promise(r => setTimeout(r, 500))]);
      }
    }
    if (server) await new Promise(r => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    try {
      fs.rmSync(chromeProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Best-effort cleanup if a detached Chrome helper still flushes profile files
    }
  }
});
