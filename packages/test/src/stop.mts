import { subscribe } from 'node:diagnostics_channel';
import type { ChildProcess } from 'node:child_process';

const signals = ['SIGINT', 'SIGTERM'] as const;
type TerminationSignal = typeof signals[number];

/** How long the test files may take to clean up before they are killed. */
export const graceMs = 5000;

/**
 * Calls `stop` on the first termination signal, and swallows later ones while the children finish.
 * The returned function ends this: a signal that nobody else listens for then takes its default effect.
 */
export function onTermination(stop: (signal: TerminationSignal) => void): () => void {
  let received: TerminationSignal | undefined;
  const listener = (signal: TerminationSignal): void => {
    if (received) return;
    received = signal;
    stop(signal);
  };
  for (const signal of signals) process.on(signal, listener);
  return () => {
    for (const signal of signals) process.off(signal, listener);
    if (received && !process.listenerCount(received)) process.kill(process.pid, received);
  };
}

/**
 * An abort controller for `run()` in a process that does nothing else. Call it before `run()`.
 * Aborting sends SIGTERM to the test files. This process ends only after they do.
 */
export function createStopper(): { signal: AbortSignal; stop: () => void } {
  const controller = new AbortController();
  const children = new Set<ChildProcess>();
  // `run()` does not expose its processes, and one that ignores SIGTERM would outlive the runner.
  subscribe('child_process', message => {
    const { process: child } = message as { process: ChildProcess };
    children.add(child);
    child.once('exit', () => children.delete(child));
  });
  const stop = (): void => {
    if (controller.signal.aborted) return;
    controller.abort();
    setTimeout(() => {
      for (const child of children) child.kill('SIGKILL');
    }, graceMs).unref();
  };
  process.once('beforeExit', onTermination(stop));
  return { signal: controller.signal, stop };
}
