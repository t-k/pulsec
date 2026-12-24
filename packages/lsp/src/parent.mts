// The server must not outlive the editor that started it, even when the pipes stay open.

const INTERVAL_MS = 3000

export const isProcessId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // Anything else, such as EPERM, does not prove that the process is gone.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/** Calls `onGone` once after `pid` has ended. Returns a function that stops watching. */
export function watchProcess(pid: number, onGone: () => void): () => void {
  const timer = setInterval(() => {
    if (isAlive(pid)) return
    clearInterval(timer)
    onGone()
  }, INTERVAL_MS)
  timer.unref()
  return () => clearInterval(timer)
}
