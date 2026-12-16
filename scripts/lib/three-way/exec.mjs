/**
 * Parent side of the JS execution: write jobs, run them in a child process with a hard timeout, and read the
 * NDJSON results. Jobs that did not report (hang, crash) are recorded as a timeout or a crash.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RUNNER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'runner-child.mjs');

export function makeTempDir(prefix = 'pulsec-3way-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

/**
 * Run jobs in child processes. Returns Map<id, observation>. When a child dies (a crash of Node itself, an
 * uncaught hang), the job it was running is recorded as a crash or a timeout and the remaining jobs continue
 * in a new child.
 * @param {object[]} jobs
 * @param {{ timeoutMs?: number, workDir: string }} opts wall-clock limit for one child
 */
export async function runJobs(jobs, { timeoutMs = 20000, workDir }) {
  const results = new Map();
  let pending = jobs;
  while (pending.length) {
    const { got, killedForTimeout, exit } = await runChild(pending, { timeoutMs, workDir });
    for (const [id, obs] of got) results.set(id, obs);
    const rest = pending.filter((j) => !results.has(j.id));
    if (rest.length === 0) break;
    // The first job without a result is the suspect that brought the child down.
    // On a non-timeout child crash during a multi-job batch, re-run that single job
    // in a fresh isolated child once so transient V8/Node vm crashes are not misattributed.
    if (!killedForTimeout && pending.length > 1) {
      const solo = await runChild([rest[0]], { timeoutMs, workDir });
      if (solo.got.has(rest[0].id)) {
        results.set(rest[0].id, solo.got.get(rest[0].id));
        pending = rest.slice(1);
        continue;
      }
      results.set(rest[0].id, solo.killedForTimeout
        ? { phase: 'timeout', error: 'Timeout', value: null, exports: null, log: [] }
        : { phase: 'crash', error: `exit:${solo.exit}`, value: null, exports: null, log: [] });
      pending = rest.slice(1);
      continue;
    }
    results.set(rest[0].id, killedForTimeout
      ? { phase: 'timeout', error: 'Timeout', value: null, exports: null, log: [] }
      : { phase: 'crash', error: `exit:${exit}`, value: null, exports: null, log: [] });
    pending = rest.slice(1);
  }
  return results;
}

function runChild(jobs, { timeoutMs, workDir }) {
  const jobsFile = path.join(workDir, `jobs-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(jobsFile, JSON.stringify(jobs));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RUNNER, jobsFile], { cwd: workDir, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let killedForTimeout = false;
    const timer = setTimeout(() => { killedForTimeout = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', () => {});
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      fs.rmSync(jobsFile, { force: true });
      const got = new Map();
      for (const line of out.split('\n')) {
        if (!line.trim()) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (rec.id !== undefined) got.set(rec.id, rec.obs);
      }
      resolve({ got, killedForTimeout, exit: code ?? signal });
    });
  });
}
