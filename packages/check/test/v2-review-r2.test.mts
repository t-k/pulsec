import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

const bin = resolve(import.meta.dirname, '../build/pulsec-check-c')
const skip = existsSync(bin) ? false : 'pulsec-check-c binary not built'

function check(name: string, source: string, expected: number | 'unsupported' | { orUnsupported: number } = 0, exactOptionalPropertyTypes?: boolean) {
  test(name, { skip }, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'pulsec-review-r2-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const config = join(dir, 'tsconfig.json')
    writeFileSync(config, JSON.stringify({
      compilerOptions: { strict: true, exactOptionalPropertyTypes, noEmit: true, target: 'ES2022', module: 'ESNext', types: [] },
      files: ['main.ts'],
    }))
    writeFileSync(join(dir, 'main.ts'), source)
    const result = spawnSync(bin, ['check', '-p', config, '--json'], { encoding: 'utf8' })
    const output = result.stdout + result.stderr
    if (expected === 'unsupported') return assert.equal(result.status, 2, output)
    if (typeof expected === 'object' && result.status === 2) return
    const code = typeof expected === 'object' ? expected.orUnsupported : expected
    if (code === 2352 && result.status === 2) return
    assert.equal(result.status, code ? 1 : 0, output)
    if (code) assert.ok(JSON.parse(result.stdout).some((d: { code: number }) => d.code === code), output)
  })
}

check('generic assertion with incompatible return types', `
  declare const f: <T>(x: T) => string;
  export const g = f as (x: number) => number;
`, 2352)

for (const suffix of ['', ' | null', ' | undefined']) {
  check(`optional union key on record${suffix}`, `
    function read(obj: { x: number, y: number }${suffix}, key: 'x' | 'y'): number {
      return obj?.[key];
    }
  `, suffix ? 2322 : 0)
}

check('equivalent numeric spellings', `
  export const mask: 255 = 0xff;
  export const one: 1 = 1.0;
  export const bits: 10 = 0b1010;
  export const octal: 10 = 0o12;
  export const exponent: 1_000 = 1e3;
`)
check('distinct numeric values', 'export const bad: 255 = 0xfe;', 2322)

check('generic assertion rejects incompatible receivers', `
  declare const f: <T>(this: string, x: T) => number;
  export const g = f as (this: number, x: number) => number;
`, 2352)
check('generic assertion preserves compatible receivers', `
  declare const f: <T>(this: string, x: T) => number;
  export const g = f as (this: string, x: number) => number;
`)
check('boolean result cannot establish a predicate', `
  declare const test: (x: unknown) => boolean;
  export const isNumber: (x: unknown) => x is number = test;
`, 2322)
check('predicate types must agree', `
  declare const test: (x: unknown) => x is string;
  export const isNumber: (x: unknown) => x is number = test;
`, 2322)
check('predicate cannot change the guarded argument', `
  declare function test(x: unknown, y: unknown): y is number;
  export const isFirstNumber: (x: unknown, y: unknown) => x is number = test;
`, 2322)
check('predicate subjects match by position', `
  declare const test: (x: unknown) => x is number;
  export const isNumber: (value: unknown) => value is number = test;
`)
for (const suffix of ['', ' | null', ' | undefined']) {
  check(`optional unique symbol on record${suffix}`, `
    declare const key: unique symbol;
    export function read(obj: { [key]: number }${suffix}): number { return obj?.[key]; }
  `, suffix ? 2322 : 0)
}
check('equivalent bigint spellings', `
  export const hex: 255n = 0xffn;
  export const binary: 10n = 0b10_10n;
  export const octal: 10n = 0o12n;
  export const max: 18_446_744_073_709_551_615n = 0xffff_ffff_ffff_ffffn;
`)
check('bigint comparison keeps all bits', 'export const bad: 9007199254740993n = 0x20000000000000n;', 2322)
check('quotes inside a string are significant', `export const bad: "'x'" = 'x';`, 2322)
check('matching strings with nested quotes', `export const good: "'x'" = "'x'";`)
for (const zero of ['0', '0x0', '0.0', '0b0', '0o0', '0n', '0x0n']) {
  check(`logical and preserves falsy ${zero}`, `
    export function f(x: ${zero} | undefined): string | undefined { return x && "ok"; }
  `, 2322)
}
check('logical and excludes nonzero literals', `
  export function f(x: 0x1 | undefined): string | undefined { return x && "ok"; }
`)

for (const annotation of [': boolean', '']) {
  check(`contextual arrow cannot borrow a predicate (${annotation || 'implicit'})`, `
    export const isNum: (x: unknown) => x is number = (x: unknown)${annotation} => true;
  `, 2322)
}
check('contextual arrow cannot substitute another predicate', `
  export const isNum: (x: unknown) => x is number = (v: unknown): v is string => typeof v === "string";
`, 2322)
check('contextual arrow preserves its own predicate', `
  export const isNum: (x: unknown) => x is number = (v: unknown): v is number => typeof v === "number";
`)
for (const literal of [`"''"`, `'""'`, '""']) {
  check(`truthiness of ${literal} in logical or`, `
    export function f(x: ${literal} | 1): number { return x || 1; }
  `, literal === '""' ? 0 : 2322)
  check(`truthiness of ${literal} in a branch`, `
    export function f(x: ${literal} | 1): number { if (x) return x; return 1; }
  `, literal === '""' ? 0 : 2322)
}
check('embedded NUL cannot be interned as its prefix', String.raw`
  export const bad: "a\u0000b" = "a";
`, 'unsupported')

check('defer contextual predicate inference', `
  export const isText: (x: unknown) => x is string = x => typeof x === "string";
`, 'unsupported')
check('explicit boolean prevents predicate inference', `
  export const isText: (x: unknown) => x is string = (x): boolean => typeof x === "string";
`, 2322)
for (const type of ['boolean', 'number']) {
  check(`predicate union checks each candidate for ${type}`, `
    export const g: ((x: unknown) => x is string) | ((x: unknown) => x is number) =
      (x: unknown): x is ${type} => true;
  `, type === 'boolean' ? 'unsupported' : 0)
}
for (const literal of ['""', `"''"`, `'""'`]) {
  check(`logical and with fresh ${literal}`, `
    const empty = ${literal};
    export function f(x: typeof empty | "ok" | null): number | null { return x && 1; }
  `, literal === '""' ? 2322 : 0)
}
check('decode hex escapes exactly once', String.raw`
  export function f(v: "\x61"): "\u005cx61" { return v; }
`, 2322)
check('equivalent escapes in string types', String.raw`
  export function f(v: "\x61\u{1f600}\n\r\t\\\'\""): "a😀\x0a\x0d\x09\x5c\x27\x22" { return v; }
`)
check('decline an isolated surrogate', String.raw`
  export function f(v: "\ud800"): string { return v; }
`, 'unsupported')
check('logical and keeps only the empty string and null from the left', `
  const empty = "";
  export function f(x: typeof empty | "ok" | null): "" | number | null { return x && 1; }
`)

for (const annotation of ['', ': boolean', ': x is number', ': x is string']) {
  check(`function expression predicate (${annotation || 'implicit'})`, `
    export const guard: (x: unknown) => x is string = function (x)${annotation} { return true; };
  `, annotation === ': x is string' ? 0 : annotation ? 2322 : 'unsupported')
}
check('defer inferred function expression predicates', `
  export const guard: (x: unknown) => x is string = function (x) { return typeof x === "string"; };
`, 'unsupported')
for (const first of ['number', 'string']) {
  check(`source union checks every predicate after ${first}`, `
    declare const f: ((x: unknown) => x is ${first}) | ((x: unknown) => x is boolean);
    export const g: (x: unknown) => x is string = f;
  `, 2322)
}
for (const literal of ['""', "''", `"''"`, `'""'`]) {
  for (const body of ['return x || 1;', 'if (x) return x; return 1;']) {
    check(`fresh ${literal} in ${body}`, `
      const empty = ${literal};
      export function f(x: typeof empty | 1): number { ${body} }
    `, literal.length === 2 ? 0 : 2322)
  }
}

for (const target of ['o.guard', 'guard']) {
  for (const annotation of ['', ': boolean', ': x is number', ': x is string']) {
    check(`assigned predicate ${target} (${annotation || 'implicit'})`, `
      export function set(o: { guard: (x: unknown) => x is string }, guard: (x: unknown) => x is string) {
        ${target} = function (x)${annotation} { return true; };
      }
    `, annotation === ': x is string' ? 0 : annotation ? 2322 : 'unsupported')
  }
}
for (const literal of ['""', 'false', '0', '0n']) {
  for (const body of ['return x || 1;', 'if (x) return x; return 1;']) {
    check(`singleton falsy ${literal} after null removal in ${body}`, `
      const empty = ${literal};
      export function f(x: typeof empty | null): 1 { ${body} }
    `)
  }
}

for (const optional of ['', '?']) {
  for (const exact of [false, true]) {
    check(`defer predicate assignment to guard${optional} with exactOptionalPropertyTypes=${exact}`, `
      export function set(o: { guard${optional}: (x: unknown) => x is string }) {
        o.guard = function (x) { return true; };
      }
    `, 'unsupported', exact)
  }
}

check('predicate union cannot accept an ordinary boolean function', `
  export function set(o: { guard: ((x: unknown) => x is string) | ((x: unknown) => x is number) }) {
    o.guard = function (x) { return true; };
  }
`, 'unsupported')

check('a later predicate arm prevents merging contextual signatures', `
  export function set(o: { guard: ((x: unknown) => string) | ((x: unknown) => x is number) }) {
    o.guard = function (x) { return true; };
  }
`, 'unsupported')

check('function properties require contravariant parameters', `
  export function set(o: { f: (x: unknown) => boolean }) {
    o.f = function (x: string) { return true; };
  }
`, 2322)

check('method assignments retain bivariant parameters', `
  export function set(o: { f(x: unknown): boolean }) {
    o.f = function (x: string) { return true; };
  }
`)

check('predicate union initializer cannot accept an ordinary boolean function', `
  export const guard: ((x: unknown) => x is string) | ((x: unknown) => x is number) =
    function (x) { return true; };
`, 'unsupported')

for (const target of ['((x: unknown) => string) | ((x: unknown) => number)', '{ (x: unknown): number }']) {
  check(`contravariant parameters for ${target}`, `
    export function set(o: { f: ${target} }) {
      o.f = function (x: string) { return 1; };
    }
  `, 2322)
}
check('method shorthand respects function property variance', `
  export const a: { f: (x: unknown) => number } = { f(x: string) { return 1; } };
`, 2322)
check('method shorthand cannot borrow a predicate', `
  export const a: { guard: (x: unknown) => x is string } = { guard(x) { return true; } };
`, 'unsupported')
check('function assignment cannot supply a required callable property', `
  export function set(o: { f: { (x: string): number; tag: string } }) {
    o.f = function (x: string) { return 1; };
  }
`, 'unsupported')
check('method shorthand cannot supply a required callable property', `
  export const a: { f: { (x: string): number; tag: string } } = { f(x: string) { return 1; } };
`, 'unsupported')
check('arrow cannot supply a required callable property', `
  export const a: { (x: string): number; tag: string } = (x: string) => 1;
`, 'unsupported')
check('optional callable properties allow a bare function', `
  export function set(o: { f: { (x: string): number; tag?: string } }) {
    o.f = function (x: unknown) { return 1; };
  }
`)
check('a later union arm can accept both parameters and result', `
  export function set(o: { f: ((x: unknown) => string) | ((x: unknown) => number) }) {
    o.f = function (x: unknown) { return 1; };
  }
`)

for (const predicate of ['x is number', 'y is string']) {
  check(`generic method cannot substitute ${predicate} for x is string`, `
    export const a: { guard: <T>(x: unknown, y: unknown) => x is string } = {
      guard<T>(x: unknown, y: unknown): ${predicate} { return true; }
    };
  `, 'unsupported')
}

for (const requirement of ['new (): object', '[key: string]: number', '[key: number]: number']) {
  check(`function assignment cannot supply ${requirement}`, `
    export function set(o: { f: { (x: string): number; ${requirement} } }) {
      o.f = function (x: string) { return 1; };
    }
  `, 'unsupported')
  check(`arrow cannot supply ${requirement}`, `
    export const f: { (x: string): number; ${requirement} } = (x: string) => 1;
  `, 'unsupported')
}

for (const requirement of ['tag: string', 'new (): object', '[key: string]: number', '[key: number]: number', 'tag?: string']) {
  check(`async generator assignment checks ${requirement}`, `
    export function set(o: { f: { (): AsyncIterableIterator<number>; ${requirement} } }) {
      o.f = async function*() {};
    }
  `, requirement === 'tag?: string' ? 0 : 'unsupported')
}

for (const predicateFirst of [true, false]) {
  const predicate = 'guard<T>(x: unknown): x is string;'
  const ordinary = 'guard(x: unknown): boolean;'
  check(`defer overloaded guard with generic predicate ${predicateFirst ? 'first' : 'last'}`, `
    export const a: { ${predicateFirst ? predicate + ordinary : ordinary + predicate} } = {
      guard(x: unknown) { return true; }
    };
  `, 'unsupported')
}

for (const property of ['length?: string', 'name?: number', 'prototype?: string', 'arguments?: string',
  'caller?: string', 'apply?: string', 'bind?: string', 'call?: string', 'toString?: string',
  'valueOf?: string', 'hasOwnProperty?: string', 'isPrototypeOf?: string', 'propertyIsEnumerable?: string',
  'toLocaleString?: string', 'constructor?: string', '__proto__?: string']) {
  check(`weak target defers optional ${property}`, `
    declare const source: () => number;
    export const f: { ${property} } = source;
  `, 'unsupported')
  check(`function variable defers optional ${property}`, `
    declare const source: () => number;
    export const f: { (): number; ${property} } = source;
  `, 'unsupported')
  check(`async generator defers optional ${property}`, `
    export function set(o: { f: { (): AsyncIterableIterator<number>; ${property} } }) {
      o.f = async function*() {};
    }
  `, 'unsupported')
  check(`method defers optional ${property}`, `
    export const a: { f: { (): number; ${property} } } = { f() { return 1; } };
  `, 'unsupported')
  for (const expr of ['function () { return 1; }', '() => 1']) {
    check(`${expr} defers optional ${property}`, `
      export const f: { (): number; ${property} } = ${expr};
    `, 'unsupported')
  }
}

for (const [source, target] of [['y is string', 'x is string'], ['x is string', 'asserts x is string'], ['void', 'asserts x']]) {
  check(`overloaded guard defers ${source} assigned to ${target}`, `
    declare const g: <T>(x: unknown, y: unknown) => ${source};
    export const a: {
      guard<T>(x: unknown, y: number): ${target};
      guard<T>(x: unknown, y: string): ${target};
    } = { guard: g };
  `, 'unsupported')
}

check('function variable can omit a custom optional property', `
  declare const source: () => number;
  export const f: { (): number; tag?: string } = source;
`)

for (const target of ['x is string', 'y is boolean', 'asserts y is string']) {
  check(`overloaded source defers incompatible predicate ${target}`, `
    declare function g(x: unknown, y: unknown): y is string;
    declare function g(x: unknown, y: unknown): y is number;
    export const f: (x: unknown, y: unknown) => ${target} = g;
  `, 'unsupported')
}

for (const signature of ['(x: number): number', '<U>(x: U): U']) {
  check(`generic source defers length on ${signature}`, `
    declare const source: <T>(x: T) => T;
    export const f: { ${signature}; length?: string } = source;
  `, 'unsupported')
}

for (const [overload, input] of [['(x: any): any', 'unknown'], ['<T>(x: T): T', 'any']]) {
  check(`r15 predicate cannot be satisfied by overload ${overload}`, `
    declare function g(x: unknown): x is number;
    declare function g${overload};
    export const f: (x: ${input}) => x is string = g;
  `, 'unsupported')
}

check('r15 generic expando defers an incompatible built-in', `
  export function example(): void {
    function source<T>(x: T): T { return x }
    source.tag = 1;
    const f: { <U>(x: U): U; length?: string } = source;
  }
`, 'unsupported')

for (const signature of ['(x: number): number', '<U>(x: U): U']) {
  check(`r15 generic callable checks its own tag against ${signature}`, `
    declare const source: { <T>(x: T): T; tag: number };
    export const f: { ${signature}; tag?: string } = source;
  `, 'unsupported')
}

for (const property of ['toString', 'other']) {
  check(`r15 callable argument checks weak property ${property}`, `
    declare const g: { (): number };
    declare function use(x: { ${property}?: string }): void;
    use(g);
  `, 'unsupported')
}

check('r16 expando defers even a matching weak target', `
  export function example(): void {
    function source(): number { return 1 }
    source.tag = 1;
    const f: { tag?: number } = source;
  }
`, 'unsupported')

check('r15 callable argument shares a compatible weak property', `
  declare const g: { (): number; tag: number };
  declare function use(x: { tag?: number; other?: string }): void;
  use(g);
`)

check('r15 callable argument checks every shared weak property', `
  declare const g: { (): number; tag: number; other: number };
  declare function use(x: { tag?: number; other?: string }): void;
  use(g);
`, 'unsupported')

for (const [name, body] of [
  ['P1-1 widened literal', 'source.tag = 1; const f: { tag?: 1 } = source;'],
  ['P1-2 later incompatible property', 'source.tag = 1; const f: { tag?: number; other?: string } = source; source.other = 2;'],
  ['P1-2 later first property', 'const f: { tag?: number } = source; source.tag = 1;'],
  ['P1-3 callable record', 'source.tag = 1; const f: { (): number; tag?: string } = source;'],
]) {
  check(`r16 defers ${name}`, `
    export function example(): void {
      function source(): number { return 1 }
      ${body}
    }
  `, 'unsupported')
}

for (const [name, value, target] of [
  ['P1-3 variadic callable', '1', '(...args: any[]): any; tag?: string'],
  ['P1-5 exact optional property', 'undefined', '<U>(x: U): U; tag?: number'],
  ['P1-6 construct signature', '1', '<U>(x: U): U; new (): object; tag?: number'],
]) {
  check(`r16 defers generic expando with ${name}`, `
    export function example(): void {
      function source<T>(x: T): T { return x }
      source.tag = ${value};
      const f: { ${target} } = source;
    }
  `, 'unsupported', value === 'undefined')
}

for (const key of ['length', 'toString']) {
  check(`r16 P1-4 required tag cannot hide ${key}`, `
    declare const g: { (): number; tag: number };
    declare function use(x: { tag: number; ${key}?: string }): void;
    use(g);
  `, 'unsupported')
}

for (const [signature, expected] of [['(this: string, x: any): any', 2322], ['<T>(this: string, x: T): T', 'unsupported']] as const) {
  check(`r16 P1-7 incompatible receiver on ${signature}`, `
    declare function g${signature};
    export const f: (this: number, x: number) => number = g;
  `, expected)
}

check('r16 P1-2 local function without an expando still reports TS2559', `
  export function example(): void {
    function source(): number { return 1 }
    const f: { tag?: number } = source;
  }
`, 2559)

const localSource = (body: string) => `
  export function example(): void {
    function source(): number { return 1 }
    ${body}
  }
`

check('r17 P1-1 uncertain receiver', `
  declare function run(this: { fn: { other?: string }; run: unknown }): void;
  ${localSource('source.tag = 1; const obj = { fn: source, run: run }; obj.run();')}
`, 'unsupported')
check('r17 P1-1 compatible receiver', `
  declare function run(this: { fn: number; run: unknown }): void;
  const obj = { fn: 1, run: run }; obj.run();
`)

check('r17 P1-2 later callable property', localSource('const f: { (): number; tag?: string } = source; source.tag = 1;'), 'unsupported')
check('r17 P1-2 callable without later writes', localSource('const f: { (): number; tag?: string } = source;'))
for (const signature of ['', '(): number;']) {
  check(`r17 P1-2 later top-level symbol ${signature}`, `
    declare const key: unique symbol;
    function source(): number { return 1 }
    const f: { ${signature} tag?: string } = source;
    source.tag = key;
  `, 'unsupported')
}
check('r17 P1-2 top-level symbol read after write', `
  declare const key: unique symbol;
  function source(): number { return 1 }
  source.tag = key;
  const f: typeof key = source.tag;
`)
check('r17 P1-3 mutable property widens', localSource('source.tag = 1; const f: 1 = source.tag;'), 2322)
check('r17 P1-3 const assertion preserves literal', localSource('source.tag = 1 as const; const f: 1 = source.tag;'))

for (const key of ['length', 'toString', 'extra']) {
  check(`r17 P1-4 constructor with optional ${key}`, `
    declare const g: { new (): object; tag: number };
    declare function use(x: { tag: number; ${key}?: string }): void;
    use(g);
  `, key === 'extra' ? 0 : 'unsupported')
}

for (const exact of [false, true]) {
  check(`r17 P1-5 callable assignment exact=${exact}`, `
    declare const g: { <T>(x: T): T; tag: undefined };
    export const f: { <U>(x: U): U; tag?: number } = g;
  `, exact ? 'unsupported' : 0, exact)
  check(`r17 P1-5 record argument exact=${exact}`, `
    declare const g: { (): number; tag: number; other: undefined };
    declare function use(x: { tag: number; other?: string }): void;
    use(g);
  `, exact ? 'unsupported' : 0, exact)
}

for (const requirement of ['new (): object;', '[k: number]: string;', '']) {
  check(`r17 P1-6 generic callable requires ${requirement || 'tag only'}`, `
    declare const g: { <T>(x: T): T; tag: number };
    declare function use(x: { ${requirement} tag: number }): void;
    use(g);
  `, requirement ? 'unsupported' : 0)
}

for (const receiver of ['number', 'string']) {
  for (const target of [`<U>(this: ${receiver}, x: U) => U`, `{ <U>(this: ${receiver}, x: U): U }`]) {
    check(`r17 P1-7 generic receiver ${target}`, `
      declare function g<T>(this: string, x: T): T;
      export const f: ${target} = g;
    `, receiver === 'string' ? 0 : 'unsupported')
  }
}

// Round 18b pairs each fallback with a compatible control.
for (const call of ['(obj).run()', 'obj.run?.()']) {
  check(`r18 receiver mismatch ${call}`, `
    declare function run(this: { fn: { other?: string }; run: unknown }): void;
    ${localSource(`source.tag = 1; const obj = { fn: source, run: run }; ${call};`)}
  `, 'unsupported')
  check(`r18 compatible receiver ${call}`, `
    declare function run(this: { fn: number; run: unknown }): void;
    const obj = { fn: 1, run: run }; ${call};
  `)
}
for (const write of ['', 'source.tag = 1;']) {
  check(`r18 union later write ${write}`, localSource(`
    const f: { (): number; tag?: string } | null = source;
    ${write}
  `), write ? 'unsupported' : 0)
}
for (const decl of ['function source(): number { return 1 }', 'const source = () => 1;']) {
  for (const [value, type, code] of [['flag ? 1 : 2', '1 | 2', 2322], ['x', '1', 2322], ['1 as const', '1', 0], ['flag ? 1 : 2', 'number', 0]] as const) {
    check(`r18 expando ${decl} ${value} to ${type}`, `
      export function example(flag: boolean): void {
        const x = 1;
        ${decl}
        source.tag = ${value};
        const f: ${type} = source.tag;
      }
    `, code)
  }
}
for (const key of ['s?: string', 'n?: number']) {
  check(`r18 nested weak ${key}`, `
    declare const g: { new (): object; tag: { n: number } };
    declare function use(x: { tag: { ${key} } }): void;
    use(g);
  `, key.startsWith('s') ? 'unsupported' : 0)
}
for (const exact of [false, true]) {
  check(`r18 shared signature exact=${exact}`, `
    interface Base { <T>(x: T): T }
    interface S extends Base { tag: undefined }
    interface D extends Base { tag?: number }
    declare const g: S;
    export const f: D = g;
  `, exact ? 'unsupported' : 0, exact)
}
for (const requirement of ['new (): object;', '[k: number]: string;', '']) {
  check(`r18 named callable ${requirement || 'tag only'}`, `
    interface G { <T>(x: T): T; tag: number; }
    declare const g: G;
    declare function use(x: { ${requirement} tag: number }): void;
    use(g);
  `, requirement ? 'unsupported' : 0)
}
for (const receiver of ['number', 'string']) {
  check(`r18 different arity ${receiver}`, `
    declare function g(this: string, x: unknown): number;
    export const f: <U>(this: ${receiver}, x: U) => number = g;
  `, receiver === 'string' ? 0 : 'unsupported')
  check(`r18 no parameters ${receiver}`, `
    declare function g<T, V>(this: string): number;
    export const f: <U, W>(this: ${receiver}) => number = g;
  `, receiver === 'string' ? 0 : 'unsupported')
}
for (const target of ['<U>(this: U, x: U) => U', '{ <U>(this: U, x: U): U }']) {
  check(`r18 renamed receiver ${target}`, `
    declare function g<T>(this: T, x: T): T;
    export const f: ${target} = g;
  `)
}

for (const valid of [false, true]) {
  check(`r19b indexed nested weak type valid=${valid}`, `
    declare const g: { new (): object; tag: { [k: string]: number; n: number } };
    declare function use(x: { tag: { ${valid ? 'n?: number' : 's?: string'} } }): void;
    use(g);
  `, valid ? 0 : 'unsupported')
  check(`r19b same overload for receiver and arguments valid=${valid}`, `
    declare function run(this: { fn: number; run: unknown }, x: string): void;
    declare function run(this: { fn: string; run: unknown }): void;
    const obj = { fn: 1, run: run };
    (obj).run(${valid ? '"ok"' : ''});
  `, valid ? 0 : 'unsupported')
  check(`r19b renamed receiver constraints valid=${valid}`, `
    declare function g<T extends string, V>(this: T): number;
    export const f: <U extends ${valid ? 'string' : 'number'}, W>(this: U) => number = g;
  `, valid ? 0 : 'unsupported')
  check(`r19b callable property receiver valid=${valid}`, `
    interface G { <T>(x: T): T; tag: (this: string) => number; }
    declare const g: G;
    declare function use(x: { tag: (this: ${valid ? 'string' : 'number'}) => number }): void;
    use(g);
  `, valid ? 0 : 'unsupported')
  check(`r19b optional call receiver inference valid=${valid}`, `
    declare function run<T = string>(this: ${valid ? 'void' : 'T'}): T;
    const v = run?.();
    const text: string = v;
  `, valid ? 0 : 'unsupported')
}

for (const valid of [false, true]) {
  const receiver = valid ? 'void' : 'string'
  check(`r20b explicit receiver valid=${valid}`, `
    declare function run<T = string>(this: T): T;
    run<${receiver}>();
  `, valid ? 0 : 'unsupported')
  check(`r20b default receiver valid=${valid}`, `
    declare function run<T = string>(this: ${valid ? 'void' : 'T'}): T;
    const v = run();
    const text: string = v;
  `, valid ? 0 : 'unsupported')
  check(`r20b union receiver valid=${valid}`, `
    declare const run: ((this: ${receiver}) => number) | ((this: ${receiver}) => string);
    run();
  `, valid ? 0 : 'unsupported')
  check(`r20b tuple rest receiver valid=${valid}`, `
    interface D { tag: (this: number, x: number) => number; }
    class C implements D { tag(this: ${valid ? 'number' : 'string'}, ...xs: [number]): number { return 0 } }
  `, valid ? 0 : 'unsupported')
  check(`r20b weak method result valid=${valid}`, `
    interface D { tag(): { ${valid ? 'n?: number' : 's?: string'} }; }
    class C implements D { tag(): { [k: string]: number; n: number } { return { n: 0 }; } }
  `, valid ? 0 : 'unsupported')
  check(`r20b public overload constraint valid=${valid}`, `
    function tag(this: string): number;
    function tag(): number { return 1 }
    type D<T extends { tag: (this: ${valid ? 'string' : 'number'}) => number }> = T;
    type R = D<{ tag: typeof tag }>;
  `, valid ? 0 : 'unsupported')
  check(`r20b nullable optional call valid=${valid}`, `
    declare const maybeRun: (<T = string>(this: void) => T) | undefined;
    const v = maybeRun?.();
    const text: ${valid ? 'string | undefined' : 'string'} = v;
  `, valid ? 0 : 2322)
}

check('r20b later union arm requires a receiver', `
  declare const run: (() => number) | ((this: string) => string);
  run();
`, 'unsupported')

check('r20b uncertain receiver cannot be discarded in favor of another overload', `
  declare function run(this: { [key: string]: number }): string;
  declare function run(this: unknown): number;
  const obj = { run };
  obj.run();
`, 'unsupported')

for (const valid of [true, false]) {
  for (const call of ['', '?.']) {
    check(`r21b outer receiver run${call} valid=${valid}`, `
      declare function run<T>(this: T): T;
      function invoke<U>(): void { run${call}<${valid ? 'void' : 'U'}>(); }
    `, valid ? 0 : 'unsupported')
  }
  for (const arg of ['string', 'number']) {
    check(`r21b optional union second parameter=${arg} valid=${valid}`, `
      declare const run: ((x?: number) => string) | ((x?: ${arg}) => string)${valid ? '' : ' | undefined'};
      const v = run?.();
      const text: string = v;
    `, valid ? 0 : 2322)
  }
  check(`r21b nested weak result valid=${valid}`, `
    interface D { tag(): { box: { ${valid ? 'n?: number' : 's?: string'} } }; }
    class C implements D { tag(): { box: { [k: string]: number; n: number } } { return { box: { n: 0 } }; } }
  `, valid ? 0 : 'unsupported')
  for (const key of ['string', 'number']) {
    check(`r21b ${key} index result valid=${valid}`, `
      interface D { tag(): { [k: ${key}]: number; n: number }; }
      class C implements D { tag(): { [k: ${key}]: ${valid ? 'number' : 'number | string'}; n: number } { return { n: 0 }; } }
    `, valid ? 0 : 'unsupported')
  }
  const receiver = valid ? 'number' : 'string'
  check(`r21b returned function receiver valid=${valid}`, `
    declare function run(this: ${receiver}): number;
    interface D { tag(): (this: number) => number; }
    class C implements D { tag(): (this: ${receiver}) => number { return run; } }
  `, valid ? 0 : 'unsupported')
  check(`r21b tuple rest predicate valid=${valid}`, `
    interface D { tag: (this: number, x: unknown) => ${valid ? 'boolean' : 'x is string'}; }
    class C implements D { tag(this: number, ...xs: [unknown]): boolean { return true; } }
  `, valid ? 0 : 'unsupported')
}

check('r21b matching index value cannot supply a nested weak key', `
  interface D { tag(): { box: { s?: number } }; }
  class C implements D { tag(): { box: { [k: string]: number; n: number } } { return { box: { n: 0 } }; } }
`, 'unsupported')

for (const valid of [true, false]) {
  for (const key of ['string', 'number']) {
    check(`r22b implicit ${key} index valid=${valid}`, `
      ${valid ? 'type Row =' : 'interface Row'} { n: number }
      interface D { tag(): { [k: ${key}]: number; n: number } }
      class C implements D { tag(): Row { return { n: 0 } } }
    `, valid ? 0 : 'unsupported')
  }
  check(`r22b nested exact optional valid=${valid}`, `
    interface D { tag(): { box: { n?: number } } }
    class C implements D { tag(): { box: { n: undefined } } { return { box: { n: undefined } } } }
  `, valid ? 0 : 'unsupported', !valid)
  const input = valid ? 'unknown' : 'string'
  check(`r22b returned function variance valid=${valid}`, `
    declare function run(this: number, x: ${input}): number;
    interface D { tag(): (this: number, x: ${valid ? 'string' : 'unknown'}) => number }
    class C implements D { tag(): (this: number, x: ${input}) => number { return run } }
  `, valid ? 0 : 'unsupported')
  check(`r22b projected optional call valid=${valid}`, `
    interface Methods { run?: () => string }
    declare const run: Methods['run'];
    const text: ${valid ? 'string | undefined' : 'string'} = run?.();
  `, valid ? 0 : 2322)
  check(`r22b optional weak result valid=${valid}`, `
    interface D { tag(): { box?: { ${valid ? 'n' : 's'}?: number } } }
    class C implements D { tag(): { box: { [k: string]: number; n: number } } { return { box: { n: 0 } } } }
  `, valid ? 0 : 'unsupported')
}

for (const [actual, expected] of [['boolean', 'x is string'], ['x is string', 'x is string'], ['boolean', 'boolean']]) {
  check(`r22b returned predicate ${actual} to ${expected}`, `
    declare function run(this: number, x: unknown): ${actual};
    interface D { tag(): (this: number, x: unknown) => ${expected} }
    class C implements D { tag(): (this: number, x: unknown) => ${actual} { return run } }
  `, actual === expected ? 0 : 'unsupported')
}

check('r22b explicit interface index', `
  interface Row { [k: string]: number; n: number }
  interface D { tag(): { [k: string]: number; n: number } }
  class C implements D { tag(): Row { return { n: 0 } } }
`)

check('r22b exact optional permits explicit undefined', `
  interface D { tag(): { box: { n?: number | undefined } } }
  class C implements D { tag(): { box: { n: undefined } } { return { box: { n: undefined } } } }
`, 0, true)

check('r22b returned predicate must guard the same parameter', `
  declare function run(this: number, x: unknown, y: unknown): y is string;
  interface D { tag(): (this: number, x: unknown, y: unknown) => x is string }
  class C implements D { tag(): (this: number, x: unknown, y: unknown) => y is string { return run } }
`, 'unsupported')

for (const valid of [true, false]) {
  const expected = valid ? 0 : 'unsupported'
  for (const key of ['string', 'number']) {
    check(`r23b instantiated ${key} index valid=${valid}`, `
      interface Row { ${valid ? '[k: ' + key + ']: number;' : ''} n: number }
      interface Dict<T> { [k: ${key}]: T; n: T }
      interface D { tag(): Dict<number> }
      class C implements D { tag(): Row { return { n: 0 } } }
    `, expected)
  }
  check(`r23b instantiated exact optional valid=${valid}`, `
    interface Box<T> { n: T }
    interface D { tag(): { n?: number } }
    class C implements D { tag(): Box<${valid ? 'number' : 'undefined'}> { return { n: ${valid ? '0' : 'undefined'} } } }
  `, expected, true)
  check(`r23b nested predicate valid=${valid}`, `
    interface R { guard(x: unknown, y: unknown): ${valid ? 'x' : 'y'} is string }
    declare const r: R
    interface D { tag(): { guard(x: unknown, y: unknown): x is string } }
    class C implements D { tag(): R { return r } }
  `, expected)
  check(`r23b nested assertion valid=${valid}`, `
    interface R { guard(x: unknown): ${valid ? 'asserts x is string' : 'x is string'} }
    declare const r: R
    interface D { tag(): { guard(x: unknown): asserts x is string } }
    class C implements D { tag(): R { return r } }
  `, expected)
  const tuple = `(...xs: [${valid ? 'unknown' : 'string'}, ...number[]])`
  const generic = valid ? '<T>(this: number, x: T)' : '(this: number, x: string)'
  const receiver = `(this: ${valid ? 'number' : 'string'})`
  for (const [name, actual, target] of [
    ['rest tuple', tuple, '(...xs: [unknown, ...number[]])'],
    ['generic', generic, '<T>(this: number, x: T)'],
    ['rest receiver', receiver, '(this: number, ...args: any[])'],
  ]) {
    check(`r23b ${name} valid=${valid}`, `
      declare function run${actual}: number
      interface D { tag(): ${target} => number }
      class C implements D { tag(): ${actual} => number { return run } }
    `, expected)
  }
  for (const absent of ['null', 'undefined']) {
    check(`r23b projected ${absent} valid=${valid}`, `
      interface Methods { run: (() => string) | ${absent} }
      declare const run: Methods['run']
      const text: ${valid ? 'string | undefined' : 'string'} = run?.()
    `, valid ? 0 : 2322)
  }
}

for (const valid of [false, true]) {
  const expected = valid ? 0 : 'unsupported'
  check(`r24b instantiated weak target valid=${valid}`, `
    interface Row { s: string${valid ? '; n: number' : ''} }
    interface Options<T> { n?: T }
    interface D { tag(): Options<number> }
    class C implements D { tag(): Row { return { s: ""${valid ? ', n: 0' : ''} } } }
  `, expected)
  check(`r24b private owner valid=${valid}`, `
    class Token { private n: number = 0 }
    interface Box<T> { n: T }
    interface D { tag(): Token }
    declare const box: Box<number>
    class C implements D { tag(): ${valid ? 'Token' : 'Box<number>'} { return ${valid ? 'new Token()' : 'box'} } }
  `, expected)
  check(`r24b callback result constraint valid=${valid}`, `
    interface D { tag(): () => string }
    class C<T extends ${valid ? 'string' : 'string | number'}> implements D { tag(): () => T { throw 0 } }
  `, expected)
  for (const [name, actual, target] of [
    ['readonly', valid ? 'readonly unknown[]' : 'unknown[]', 'readonly unknown[]'],
    ['sink', valid ? 'Sink<string>' : 'Sink<unknown>', valid ? 'Sink<unknown>' : 'Sink<string>'],
    ['parameter', valid ? 'unknown' : 'string', valid ? 'string' : 'unknown'],
  ]) {
    check(`r24b rest tuple ${name} valid=${valid}`, `
      interface Sink<T> { put: (v: T) => void }
      declare function run(...xs: [${actual}, ...number[]]): number
      function wrap(): (...xs: [${target}, ...number[]]) => number { return run }
    `, expected)
  }
}

check('r25b private source cannot satisfy a public application', `
  class Token { private n: number = 0 }
  interface Box<T> { n: T }
  interface D { tag(): Box<number> }
  class C implements D { tag(): Token { return new Token() } }
`, 'unsupported')

check('r25b inherited private owner', `
  class Token { private n: number = 0 }
  class Derived extends Token {}
  interface D { tag(): Token }
  class C implements D { tag(): Derived { return new Derived() } }
`)

check('r25b public source cannot satisfy a private target', `
  class Token { private n: number = 0 }
  interface Box { n: number }
  interface D { tag(): Token }
  class C implements D { tag(): Box { return { n: 0 } } }
`, 'unsupported')

for (const tuple of ['[number]', '[number, ...number[]]']) {
  check(`r25b readonly ${tuple} cannot become mutable`, `
    interface D { tag(): ${tuple} }
    class C implements D { tag(): readonly ${tuple} { throw 0 } }
  `, 'unsupported')
}

check('r25b mutable array can become readonly', `
  interface D { tag(): readonly unknown[] }
  class C implements D { tag(): unknown[] { throw 0 } }
`)

for (const factory of ['Factory<number>', 'PlainFactory']) {
  check(`r25b function lacks constructor for ${factory}`, `
    interface Factory<T> { (): T; new (): object }
    interface PlainFactory { (): number; new (): object }
    interface D { tag(): ${factory} }
    class C implements D { tag(): () => number { throw 0 } }
  `, 'unsupported')
}

check('r25b readonly mapped array cannot become mutable', `
  type Frozen<T> = { readonly [K in keyof T]: T[K] }
  interface D { tag(): unknown[] }
  class C<T extends unknown[]> implements D { tag(): Frozen<T> { throw 0 } }
`, 'unsupported')

for (const valid of [false, true]) {
  check(`r25b distinct constructor signatures valid=${valid}`, `
    interface Factory<T> { (): T; new (): object }
    interface Source { (): number; new (${valid ? '' : 'n: number'}): object }
    interface D { tag(): Factory<number> }
    class C implements D { tag(): Source { throw 0 } }
  `, valid ? 0 : 'unsupported')
}

for (const valid of [false, true]) {
  for (const requirement of ['new (): object', '[key: string]: number', '[key: number]: number']) {
    check(`r26b callable property requires ${requirement} valid=${valid}`, `
      interface Factory { (): number; ${requirement} }
      interface D { tag: Factory }
      class C implements D { ${valid ? 'tag!: Factory' : 'tag(): number { return 0 }'} }
    `, valid ? 0 : 'unsupported')
  }

  for (const key of ['string', 'number']) {
    for (const target of ['Factory<number>', 'PlainFactory']) {
      check(`r26b ${target} result requires ${key} index valid=${valid}`, `
        interface Factory<T> { (): T; [key: ${key}]: T }
        interface PlainFactory { (): number; [key: ${key}]: number }
        interface D { tag(): ${target} }
        class C implements D { tag(): ${valid ? target : '() => number'} { throw 0 } }
      `, valid ? 0 : 'unsupported')
    }
  }

  check(`r26b variadic tuple requires a head valid=${valid}`, `
    interface D { tag(): [unknown, ...number[]] }
    class C implements D { tag(): [number${valid ? '' : '?'}] { throw 0 } }
  `, valid ? 0 : 'unsupported')

  check(`r26b array parameter versus rest valid=${valid}`, `
    interface D { tag(${valid ? '...' : ''}xs: number[]): number }
    class C implements D { tag(...xs: number[]): number { return 0 } }
  `, valid ? 0 : 'unsupported')

  check(`r26b mapped array preserves its key domain valid=${valid}`, `
    type M<T> = { [K in keyof T${valid ? '' : ' | "extra"'}]: boolean }
    interface D { tag(): readonly unknown[] }
    class C<T extends unknown[]> implements D { tag(): M<T> { throw 0 } }
  `, valid ? 0 : 'unsupported')
}

for (const marker of ['missing', 'number', 'string']) {
  check(`r27b callable property marker=${marker}`, `
    interface Factory { (): number; marker: string }
    ${marker === 'missing' ? '' : `interface Source { (): number; marker: ${marker} }`}
    interface D { tag: Factory }
    class C implements D { ${marker === 'missing' ? 'tag(): number { return 0 }' : 'tag!: Source'} }
  `, marker === 'string' ? 0 : 'unsupported')
}

check('r27b array rest cannot accept an optional array as its first element', `
  interface D { tag(...xs: number[]): number }
  class C implements D { tag(...xs: [number[]?]): number { return 0 } }
`, 'unsupported')

for (const valid of [false, true]) {
  check(`r27b variadic result preserves the generic tail valid=${valid}`, `
    interface D { tag<T extends number[]>(): [unknown, ...T] }
    class C implements D { tag<T extends number[]>(): [number${valid ? ', ...T' : ''}] { throw 0 } }
  `, valid ? 0 : 'unsupported')
}

check('r27b remapped array keys decline array compatibility', `
  type M<T> = { [K in keyof T as "fixed"]: boolean }
  interface D { tag(): readonly unknown[] }
  class C<T extends unknown[]> implements D { tag(): M<T> { throw 0 } }
`, 'unsupported')

check('r28b conditional tuple heads require the same extends type', `
  interface D { tag<T extends unknown[]>(): [T extends [unknown] ? number : string, ...T] }
  class C implements D { tag<T extends unknown[]>(): [T extends [number] ? number : string, ...T] { throw 0 } }
`, { orUnsupported: 2416 })

check('r28b conditional tuple heads allow a renamed type parameter', `
  interface D { tag<T extends unknown[]>(): [T extends [unknown] ? number : string, ...T] }
  class C implements D { tag<U extends unknown[]>(): [U extends [unknown] ? number : string, ...U] { throw 0 } }
`, { orUnsupported: 0 })

check('r28b generic rest cannot supply a missing required head', `
  interface D { tag<T extends unknown[]>(): [unknown, ...T] }
  class C implements D { tag<T extends unknown[]>(): [number?, ...T] { throw 0 } }
`, { orUnsupported: 2416 })

for (const same of [false, true]) {
  check(`r29b conditional alias tuple heads same test=${same}`, `
    type Head<T, U> = T extends U ? number : string
    interface D { tag<T extends unknown[]>(): [Head<T, [unknown]>, ...T] }
    class C implements D { tag<T extends unknown[]>(): [Head<T, [${same ? 'unknown' : 'number'}]>, ...T] { throw 0 } }
  `, { orUnsupported: same ? 0 : 2416 })

  check(`r29b Pick tuple heads same keys=${same}`, `
    interface D { tag<T extends unknown[]>(): [Pick<T, 0 | 1>, ...T] }
    class C implements D { tag<T extends unknown[]>(): [Pick<T, ${same ? '0 | 1' : '0'}>, ...T] { throw 0 } }
  `, { orUnsupported: same ? 0 : 2416 })

  check(`r29b Omit tuple heads same keys=${same}`, `
    interface D { tag<T extends unknown[]>(): [Omit<T, 'length'>, ...T] }
    class C implements D { tag<T extends unknown[]>(): [Omit<T, ${same ? "'length'" : "'length' | 'push'"}>, ...T] { throw 0 } }
  `, { orUnsupported: same ? 0 : 2416 })
}

check('r29b conditional tuple heads require the same checked type', `
  interface D { tag<T extends unknown[]>(): [[T, unknown] extends [T, number] ? number : string, ...T] }
  class C implements D { tag<T extends unknown[]>(): [[T, number] extends [T, number] ? number : string, ...T] { throw 0 } }
`, { orUnsupported: 2416 })

for (const same of [false, true]) {
  check(`r30b mapped conditional tuple heads same arguments=${same}`, `
    type Head<X, U> = X extends U ? number : string
    type M<T, U> = { [K in keyof T]: Head<T[K], U> }
    interface D { tag<T extends unknown[]>(): [M<T, ${same ? 'number' : 'unknown'}>, ...T] }
    class C implements D { tag<T extends unknown[]>(): [M<T, number>, ...T] { throw 0 } }
  `, { orUnsupported: same ? 0 : 2416 })
}

check('r30b wrapped Pick tuple head lacks a required key', `
  type MyPick<T, K extends keyof T> = Pick<T, K>
  interface D { tag<T extends unknown[]>(): [MyPick<T, 0 | 1>, ...T] }
  class C implements D { tag<T extends unknown[]>(): [MyPick<T, 0>, ...T] { throw 0 } }
`, { orUnsupported: 2416 })

check('r30b Omit tuple head with a narrower excluded key set', `
  interface D { tag<T extends unknown[]>(): [Omit<T, 0 | 1>, ...T] }
  class C implements D { tag<T extends unknown[]>(): [Omit<T, 0>, ...T] { throw 0 } }
`, { orUnsupported: 2416 })

for (const [need, have, expected] of [
  ['Promise<number>', 'PromiseLike<number>', { orUnsupported: 2416 }],
  ['PromiseLike<number>', 'Promise<number>', { orUnsupported: 0 }],
  ['number[]', 'T', { orUnsupported: 2416 }],
  ['unknown', 'T', { orUnsupported: 0 }],
  ['T', 'T | number[]', { orUnsupported: 2416 }],
  ['T', 'unknown', { orUnsupported: 2416 }],
  ['Omit<T, never>', 'Omit<T | number[], never>', { orUnsupported: 2416 }],
  ['Pick<T, 0>', 'Pick<T | number[], 0>', { orUnsupported: 2416 }],
  ['T', 'T', { orUnsupported: 0 }],
  ['unknown', 'number', 0],
] as const) {
  check(`r31b generic tuple head ${have} implementing ${need}`, `
    interface D { tag<T extends unknown[]>(): [${need}, ...T] }
    class C implements D { tag<T extends unknown[]>(): [${have}, ...T] { throw 0 } }
  `, expected)
}

check('bench: IIFE with explicit this: unknown is accepted', `
  const g = (function (this: unknown) { return this })()
`, 0)

check('bench: IIFE with incompatible explicit this is rejected', `
  const g = (function (this: { a: number }) { return this.a })()
`, { orUnsupported: 2684 })

check('bench: generic rest overload matches generic rest implementation', `
  export function prod<T>(...arrs: Array<readonly T[]>): T[][];
  export function prod<T>(...arrs: Array<readonly T[]>): T[][] { return [] }
`, 0)

check('bench: overloaded interface return with tuple-wrapped conditional', `
  interface Payload { sub?: string }
  interface Res<P = Payload> {
    payload: P & Payload & ([P] extends [object] ? unknown : unknown extends P ? unknown : never)
    header: string
  }
  export function decode<P = Payload>(jwt: string): Res<P>;
  export function decode(jwt: string) { return { payload: {} as Payload, header: jwt } }
`, 0)

check('bench: ProxyHandler traps use method bivariance under strictFunctionTypes', `
  const handler: ProxyHandler<Record<string, unknown>> = {
    set(target, prop: string, value) { target[prop] = value; return true },
  }
`, 0)
