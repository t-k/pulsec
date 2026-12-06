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
 * Run jobs in one child process. Returns Map<id, observation>.
 * @param {object[]} jobs
 * @param {{ timeoutMs?: number, workDir: string }} opts total wall-clock limit for the whole batch
 */
export function runJobs(jobs, { timeoutMs = 20000, workDir }) {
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
      const results = new Map();
      for (const line of out.split('\n')) {
        if (!line.trim()) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (rec.id !== undefined) results.set(rec.id, rec.obs);
      }
      for (const job of jobs) {
        if (!results.has(job.id)) {
          results.set(job.id, killedForTimeout
            ? { phase: 'timeout', error: 'Timeout', value: null, exports: null, log: [] }
            : { phase: 'crash', error: `exit:${code ?? signal}`, value: null, exports: null, log: [] });
        }
      }
      resolve(results);
    });
  });
}
