#!/usr/bin/env node

import { spawn, type SendHandle, type SerializationType } from 'node:child_process';
import { constants } from 'node:os';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
let mode: 'transform' | 'strip' = 'transform';
let sourceMap = false;
let entry: string | null = null;
const scriptArgs: string[] = [];

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (entry !== null) {
    scriptArgs.push(arg);
    continue;
  }
  if (arg === '--help' || arg === '-h') {
    console.log(
      'Usage:\n' +
      '  pulsec-node [--strip] [--sourcemap] <entry.ts> [args...]\n' +
      '  pulsec-node --version',
    );
    process.exit(0);
  } else if (arg === '--version' || arg === '-V') {
    const { name, version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { name: string; version: string };
    console.log(`${name} ${version}`);
    process.exit(0);
  } else if (arg === '--strip') {
    mode = 'strip';
  } else if (arg === '--sourcemap' || arg === '--source-map') {
    sourceMap = true;
  } else if (arg === '--') {
    if (i + 1 < args.length) {
      entry = args[++i];
      for (let j = i + 1; j < args.length; j++) scriptArgs.push(args[j]);
    }
    break;
  } else if (arg.startsWith('-')) {
    console.error(`Unknown option: ${arg}`);
    process.exit(1);
  } else {
    entry = arg;
  }
}

if (!entry) {
  console.error('Usage: pulsec-node [--strip] [--sourcemap] <entry.ts> [args...]');
  process.exit(1);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const registerUrl = pathToFileURL(path.resolve(__dirname, '../register.mjs')).href;
const entryPath = path.resolve(entry);

// Launch target as the real Node.js entry point so `import.meta.main` is true.
const nodeArgs = ['--import', registerUrl, entryPath, ...scriptArgs];
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PULSEC_NODE_MODE: mode,
  PULSEC_NODE_SOURCEMAP: sourceMap ? '1' : '0',
};

function reportStartFailure(error: unknown): void {
  console.error(`pulsec-node: failed to start ${process.execPath}: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

/** The serialization of the IPC channel, which Node.js removes from the environment. The default is JSON. */
function channelSerialization(): SerializationType {
  const symbolNamed = (target: object, name: string) =>
    Object.getOwnPropertySymbols(target).find(symbol => symbol.description === name);
  const key = symbolNamed(process, 'kChannelHandle');
  const channel = key && (process as unknown as Record<symbol, object | undefined>)[key];
  return channel && symbolNamed(channel, 'kMessageBuffer') ? 'advanced' : 'json';
}

/** Runs the target as a child, and relays signals, IPC messages and the exit status. */
function runAsChild(): void {
  const ipc = process.connected;
  const child = spawn(process.execPath, nodeArgs, {
    stdio: ipc ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit',
    serialization: ipc ? channelSerialization() : 'json',
    env,
  });

  const signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  const relays = signals.map(signal => {
    const relay = () => {
      // A console delivers Ctrl+C and its own closing to the child as well, and `kill` on Windows would end the
      // child before its handler runs. There this listener only keeps the CLI alive until the child is done.
      const fromConsole = process.platform === 'win32' ? signal !== 'SIGTERM' : signal === 'SIGINT' && process.stdin.isTTY;
      if (!fromConsole) child.kill(signal);
    };
    process.on(signal, relay);
    return () => process.off(signal, relay);
  });

  let ended: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  let channelOpen = ipc;
  const finish = () => {
    // Messages may still arrive after the exit, so wait for the end of the channel too.
    if (!ended || channelOpen) return;
    for (const remove of relays) remove();
    const { code, signal } = ended;
    if (signal) {
      process.exitCode = 128 + (constants.signals[signal] ?? 0);
      process.kill(process.pid, signal);
    } else {
      process.exitCode = code ?? 1;
    }
  };

  if (ipc) {
    // A closed channel is reported by the `disconnect` event of either side.
    const ignoreClosed = () => {};
    process.on('message', (message, handle) => {
      if (child.connected) child.send(message as object, handle as SendHandle, ignoreClosed);
    });
    child.on('message', (message, handle) => {
      if (process.connected) process.send?.(message, handle, undefined, ignoreClosed);
    });
    process.on('disconnect', () => {
      if (child.connected) child.disconnect();
    });
    child.on('disconnect', () => {
      channelOpen = false;
      if (process.connected) process.disconnect();
      finish();
    });
  }

  child.on('error', error => {
    // `error` also reports a failed `kill` or `send`; only a child without a PID did not start.
    if (child.pid !== undefined) return;
    for (const remove of relays) remove();
    reportStartFailure(error);
    if (process.connected) process.disconnect();
  });
  child.on('exit', (code, signal) => {
    ended = { code, signal };
    finish();
  });
}

// Replacing this process keeps its PID, so signals reach the target itself and no child can be orphaned.
// With an IPC channel this process may already have read messages, which only a relay can pass on.
if (process.platform !== 'win32' && typeof process.execve === 'function' && !process.connected) {
  try {
    process.execve(process.execPath, [process.execPath, ...nodeArgs], env as Record<string, string>);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM') runAsChild();
    else reportStartFailure(error);
  }
} else {
  runAsChild();
}
