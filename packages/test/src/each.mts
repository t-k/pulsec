import { format, inspect } from 'node:util';
import { describe as nodeDescribe, it as nodeIt, test as nodeTest } from 'node:test';

type Register = (name: string, options: object, fn: () => unknown) => unknown;
type Body = (...args: any[]) => unknown;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** 引用符のない文字列か、1行に収めた値。 */
function show(value: unknown): string {
  return typeof value === 'string' ? value : inspect(value, { breakLength: Infinity });
}

/** `a.b.0`のような道筋をたどる。途中で切れていればfoundがfalseになる。 */
function lookup(root: unknown, path: string): { found: boolean; value?: unknown } {
  let value = root;
  for (const key of path.split('.')) {
    if (value === null || value === undefined || !(key in Object(value))) return { found: false };
    value = (value as Record<string, unknown>)[key];
  }
  return { found: true, value };
}

/**
 * 1行分のテスト名。`%s`などは引数を先頭から順に使い、`%#`は0から、`%$`は1から数える行番号、`$a.b`は
 * オブジェクトの行のプロパティになる。引数やプロパティがなければ、書かれたとおりに残す。
 */
export function formatTitle(title: string, args: readonly unknown[], index: number): string {
  let next = 0;
  return title.replace(/%([%#$sdifjoOc])|\$([\w$]+(?:\.[\w$]+)*)/g, (text, directive?: string, path?: string) => {
    if (path !== undefined) {
      const { found, value } = isRecord(args[0]) ? lookup(args[0], path) : { found: false };
      return found ? show(value) : text;
    }
    if (directive === '%') return '%';
    if (directive === '#') return String(index);
    if (directive === '$') return String(index + 1);
    return next < args.length ? format(text, args[next++]) : text;
  });
}

/** 見出し行と値の並びを、見出しを名前に持つオブジェクトの行にする。 */
function tableRows(strings: readonly string[], values: readonly unknown[]): Record<string, unknown>[] {
  const names = strings[0].trim().split(/\r?\n/)[0].split('|').map(name => name.trim());
  if (names.some(name => !name)) throw new TypeError('each: the first line of the table must name every column');
  if (values.length % names.length) {
    throw new TypeError(`each: the table has ${names.length} column(s) but ${values.length} value(s)`);
  }
  return Array.from({ length: values.length / names.length }, (_, row) =>
    Object.fromEntries(names.map((name, column) => [name, values[row * names.length + column]])));
}

function each(register: Register) {
  return (cases: Iterable<unknown> | TemplateStringsArray, ...values: unknown[]) => {
    const rows = Array.isArray(cases) && 'raw' in cases
      ? tableRows(cases as unknown as TemplateStringsArray, values)
      : typeof cases === 'object' && cases !== null && Symbol.iterator in cases ? [...cases] : undefined;
    if (!rows) throw new TypeError('each requires an array of cases or a table');
    return (name: string, first: Body | object, second?: Body | object | number): void => {
      const fn = typeof first === 'function' ? first as Body : second;
      const given = typeof first === 'function' ? second : first;
      if (typeof fn !== 'function') throw new TypeError('each requires a function');
      const options = typeof given === 'number' ? { timeout: given } : (given as object | undefined) ?? {};
      rows.forEach((row, index) => {
        const args = Array.isArray(row) ? row : [row];
        // 引数のない関数で包む。node:testは、引数を2つ取る関数をコールバック形式とみなす。
        register(formatTitle(name, args, index), options, () => (fn as Body)(...args));
      });
    };
  };
}

/**
 * `node:test`の関数に`each`を足す。元の関数は書き換えない。Proxyは呼び出しに自分のフレームを挟まないので、
 * テストの位置は利用者のファイルを指したままになる。
 */
function withEach<T extends Function>(target: T) {
  const added = each(target as unknown as Register);
  return new Proxy(target, {
    get: (fn, key, receiver) => key === 'each' ? added : Reflect.get(fn, key, receiver),
    has: (fn, key) => key === 'each' || Reflect.has(fn, key),
  }) as T & { each: typeof added };
}

export const test = withEach(nodeTest);
export const it = withEach(nodeIt);
export const describe = withEach(nodeDescribe);
