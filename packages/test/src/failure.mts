import { AssertionError } from 'node:assert';
import { diff, inspect } from 'node:util';

const CONTEXT = 3;
/** `diff` needs memory in proportion to the product of both sizes. */
const MAX_COMPARED = 1000;
const MAX_PRINTED = 100;
const MAX_CALLS = 20;
const MAX_CALL_LENGTH = 2000;

const print = (value: unknown): string[] => inspect(value, {
  depth: 1000, maxArrayLength: Infinity, maxStringLength: Infinity, breakLength: Infinity,
  compact: false, sorted: true, getters: true,
}).split('\n');
const clip = <T,>(items: T[], limit: number, note: (omitted: number) => T): T[] =>
  items.length > limit ? [...items.slice(0, limit), note(items.length - limit)] : items;

/** The lines that differ, with some context. Undefined when a one-line message already shows both values. */
export function difference(actual: unknown, expected: unknown): string | undefined {
  const a = print(actual);
  const e = print(expected);
  const multiline = (value: unknown): boolean => typeof value === 'string' && value.includes('\n');
  if (a.length === 1 && e.length === 1 && !multiline(actual) && !multiline(expected)) return undefined;
  let start = 0;
  while (start < a.length && start < e.length && a[start] === e[start]) start++;
  if (start === a.length && start === e.length) return 'Both values print the same.';
  let end = 0;
  while (end < a.length - start && end < e.length - start && a[a.length - 1 - end] === e[e.length - 1 - end]) end++;
  const middle = (lines: string[]): string[] =>
    clip(lines.slice(start, lines.length - end), MAX_COMPARED, omitted => `... ${omitted} more lines`);
  // Pairs start with 1 for a line of the first argument only, and with -1 for one of the second.
  const changes: [number, string][] = diff(middle(e), middle(a)).map(([side, line]) => [side, line]);
  const all: [number, string][] = [
    ...a.slice(Math.max(0, start - CONTEXT), start).map((line): [number, string] => [0, line]),
    ...changes,
    ...a.slice(a.length - end, a.length - end + CONTEXT).map((line): [number, string] => [0, line]),
  ];
  const near = new Set<number>();
  all.forEach(([side], i) => {
    if (side) for (let j = i - CONTEXT; j <= i + CONTEXT; j++) near.add(j);
  });
  const lines: string[] = [];
  let skipped = start > CONTEXT;
  all.forEach(([side, line], i) => {
    if (!near.has(i)) {
      skipped = true;
      return;
    }
    if (skipped) lines.push('  ...');
    skipped = false;
    lines.push(`${side === 0 ? ' ' : side > 0 ? '-' : '+'} ${line}`);
  });
  if (skipped || end > CONTEXT) lines.push('  ...');
  return ['- expected', '+ actual', '', ...clip(lines, MAX_PRINTED, omitted => `  ... ${omitted} more lines`)].join('\n');
}

export function describeCalls(calls: unknown[][]): string {
  const shown = calls.map((args, i) => {
    const text = `  ${i + 1}: (${args.map(arg => inspect(arg, { depth: 10 })).join(', ')})`;
    return text.length > MAX_CALL_LENGTH ? `${text.slice(0, MAX_CALL_LENGTH)}...` : text;
  });
  return [`Number of calls: ${calls.length}`, ...clip(shown, MAX_CALLS, omitted => `  ... ${omitted} more calls`)].join('\n');
}

export interface Failure {
  message: string;
  actual: unknown;
  expected: unknown;
  operator: string;
}

/** Where a matcher was called. A promise settles later, when the caller is no longer on the stack. */
export function callSite(matcher: Function): { stack?: string } {
  const site = new Error();
  Error.captureStackTrace(site, matcher);
  return site;
}

export function fail(failure: Failure, matcher: Function, site?: { stack?: string }): never {
  const error = new AssertionError({ ...failure, stackStartFn: matcher });
  const frames = site?.stack?.indexOf('\n') ?? -1;
  if (frames >= 0) error.stack = `${error.name} [${error.code}]: ${error.message}${site?.stack?.slice(frames)}`;
  throw error;
}
