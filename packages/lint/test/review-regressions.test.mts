import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { applyFixes } from '../dist/fix.mjs'
import { lintText, noDebugger, noMisusedPromises, noUnnecessaryCondition } from '../dist/engine.mjs'
import { partitionFilesByTsconfig, scanDebuggerStatements, tryNativeLintC } from '../dist/native-lint.mjs'

const ts = createRequire(import.meta.url)('typescript') as typeof import('typescript')
const cli = resolve(import.meta.dirname, '../dist/bin/pulsec-lint.mjs')
const bin = resolve(import.meta.dirname, '../../check/build/pulsec-check-c')
const skip = existsSync(bin) ? false : 'pulsec-check-c binary not built'
const strictOptions = { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', noEmit: true, types: [] }

function workspace(t: TestContext, files: Record<string, string>): string {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'pulsec-lint-review-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true })
    writeFileSync(join(cwd, name), text)
  }
  return cwd
}

const ts7 = {
  'node_modules/typescript/package.json': '{"name":"typescript","version":"7.0.2","main":"index.js"}',
  'node_modules/typescript/index.js': 'module.exports = { version: "7.0.2" }\n',
}

function run(cwd: string, args: string[], env: Record<string, string> = {}) {
  const { PULSEC_TS_PATH: _path, PULSEC_LINT_NO_NATIVE: _off, PULSEC_CHECK_C_BIN: _bin, ...inherited } = process.env
  const result = spawnSync(process.execPath, [cli, '--json', ...args], { cwd, env: { ...inherited, ...env }, encoding: 'utf8' })
  const rules = result.stdout.trim() ? (JSON.parse(result.stdout) as { ruleId: string }[]).map((d) => d.ruleId).sort() : null
  return { status: result.status, stderr: result.stderr, rules }
}

// 2-2: tsconfig外のTypeScriptがあれば、型を使うルールを黙って外さない。

const floating = 'export async function p() { return 1 }\np()\n'

test('TypeScript 7: a .ts file outside the tsconfig fails typed rules instead of dropping them', { skip }, (t) => {
  const cwd = workspace(t, {
    ...ts7,
    'tsconfig.json': JSON.stringify({ compilerOptions: strictOptions, include: ['src'] }),
    'src/a.ts': 'export {}\n',
    'test/b.ts': floating,
    'tools/c.js': 'debugger\n',
  })
  for (const args of [['src', 'test'], ['--tsconfig', 'tsconfig.json', 'src', 'test'], ['--tsconfig', 'tsconfig.json', 'test'], ['--rule', 'await-thenable', 'src', 'test']]) {
    const result = run(cwd, args)
    assert.deepEqual([result.status, result.rules], [2, null], args.join(' ') + result.stderr)
    assert.match(result.stderr, /test[\\/]b\.ts is outside the tsconfig/)
  }
  // 自動で選んだtsconfigが何も含まないときの案内は変えない。
  assert.match(run(cwd, ['test']).stderr, /tsconfig\.json includes none of the files.*--no-tsconfig/)
  // 型を使わないルールと、もともと構文だけのJavaScriptは、これまでどおり検査する。
  assert.deepEqual(run(cwd, ['--rule', 'no-debugger', 'src', 'test']).status, 0)
  assert.deepEqual(run(cwd, ['src', 'tools']).rules, ['no-debugger'])
})

const configs: Record<string, [Record<string, unknown>, Record<string, unknown>?]> = {
  dot: [{ include: ['.'] }],
  'dot slash': [{ include: ['./'] }],
  configDir: [{ include: ['${configDir}'] }],
  'configDir src': [{ include: ['${configDir}/src'] }],
  default: [{}],
  folder: [{ include: ['src/'] }],
  star: [{ include: ['src/*'] }],
  'leading star': [{ include: ['*/a.ts'] }],
  'two globs': [{ include: ['**/src/**/*.ts'] }],
  'glob then recursion': [{ include: ['s*/d/**/*'] }],
  question: [{ include: ['sr?/a.ts'] }],
  parent: [{ include: ['../base'] }],
  hidden: [{ include: ['.hid'] }],
  'trailing recursion': [{ include: ['src/**'] }],
  'dotted folder': [{ include: ['foo.bar'] }],
  'dependency by name': [{ include: ['node_modules/x'] }],
  'exclude folder': [{ exclude: ['src'] }],
  'exclude recursion': [{ exclude: ['**/__tests__'] }],
  'exclude configDir': [{ exclude: ['${configDir}/src'] }],
  'exclude dot': [{ exclude: ['.'] }],
  'exclude empty': [{ exclude: [] }],
  'outDir default': [{ compilerOptions: { outDir: 'dist' } }],
  'outDir with exclude': [{ compilerOptions: { outDir: 'dist' }, exclude: ['test'] }],
  declarationDir: [{ compilerOptions: { declaration: true, declarationDir: 'dist' } }],
  files: [{ files: ['test/b.ts'] }],
  'files beat exclude': [{ files: ['test/b.ts'], include: ['src'], exclude: ['test'] }],
  allowJs: [{ compilerOptions: { allowJs: true }, include: ['src'] }],
  'extends dot': [{ extends: '../base/t.json' }, { include: ['.'] }],
  'extends sibling': [{ extends: '../base/t' }, { include: ['../p/src'] }],
  'extends configDir': [{ extends: '../base/t.json' }, { include: ['${configDir}/src'], exclude: ['${configDir}/src/d'] }],
  'extends array': [{ extends: ['../base/t.json'] }, { include: ['../p/src'] }],
  'extends files': [{ extends: '../base/t.json', include: ['src'] }, { files: ['z.ts'] }],
  'extends exclude': [{ extends: '../base/t.json', include: ['src'] }, { exclude: ['../p/src/d'] }],
  'extends outDir': [{ extends: '../base/t.json' }, { compilerOptions: { outDir: '../p/dist' } }],
  'extends package': [{ extends: 'preset/tsconfig.json' }],
}

test('the files a tsconfig covers match TypeScript, wherever include and exclude were written', (t) => {
  const names = ['p/src/a.ts', 'p/src/j.js', 'p/src/d/e.ts', 'p/src/__tests__/t.ts', 'p/test/b.ts', 'p/dist/o.ts', 'p/.hid/h.ts', 'p/foo.bar/w.ts', 'p/node_modules/x/i.ts', 'base/z.ts']
  const cwd = workspace(t, Object.fromEntries(names.map((name) => [name, 'export {}\n'])))
  const write = (name: string, value: unknown) => {
    mkdirSync(dirname(join(cwd, name)), { recursive: true })
    writeFileSync(join(cwd, name), JSON.stringify(value))
  }
  write('p/node_modules/preset/package.json', { name: 'preset', version: '1.0.0' })
  write('p/node_modules/preset/tsconfig.json', { include: ['../../src'] })
  const files = names.map((name) => join(cwd, name))
  for (const [label, [own, base]] of Object.entries(configs)) {
    write('p/tsconfig.json', own)
    if (base) write('base/t.json', base)
    const tsconfig = join(cwd, 'p/tsconfig.json')
    const parsed = ts.getParsedCommandLineOfConfigFile(tsconfig, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: assert.fail })!
    const expected = new Set(parsed.fileNames.map((name) => resolve(name)))
    const { inside } = partitionFilesByTsconfig(tsconfig, files) ?? assert.fail(label)
    assert.deepEqual(inside, files.filter((f) => expected.has(f)), label)
  }
  // 読めない設定では対象を決められないので、全件を対象内とみなさずに辞退する。
  for (const own of [{ extends: 'missing-preset' }, { extends: './tsconfig.json' }]) {
    write('p/tsconfig.json', own)
    assert.equal(partitionFilesByTsconfig(join(cwd, 'p/tsconfig.json'), files), null)
    if (skip) continue
    let reason = ''
    const result = tryNativeLintC(files, { tsconfig: join(cwd, 'p/tsconfig.json'), builtinRuleNames: ['no-debugger'], onDecline: (r) => { reason = r } }, cwd)
    assert.equal(result, null)
    assert.match(reason, /could not be read/)
  }
})

test('TypeScript 7: include "." and an inherited include reach pulsec-check-c', { skip }, (t) => {
  for (const [own, base] of [[{ include: ['.'] }], [{ include: ['./'] }], [{ extends: './config/base.json' }, { include: ['../src'] }]] as const) {
    const cwd = workspace(t, {
      ...ts7,
      'tsconfig.json': JSON.stringify({ ...own, ...(base ? {} : { compilerOptions: strictOptions }) }),
      'config/base.json': JSON.stringify({ ...base, compilerOptions: strictOptions }),
      'src/a.ts': floating,
    })
    for (const flag of [[], ['--tsconfig', 'tsconfig.json']]) {
      const result = run(cwd, [...flag, 'src'])
      assert.deepEqual([result.status, result.rules], [1, ['no-floating-promises']], JSON.stringify(own) + result.stderr)
    }
  }
})

// 2-3: 添字アクセスはundefinedになり得るので、存在確認を不要とは言わない。

test('no-unnecessary-condition accepts presence checks on indexed values in any operand', () => {
  const declarations =
    'declare const m: Record<string, { a: number }>; declare const k: string; declare const xs: { a: number }[];' +
    ' declare const flag: boolean; declare const o: { a: number }; let v: { a: number };\n'
  // 1行に1件ずつ並べ、Programは1回だけ作る。
  const accepted = [
    'if (!m[k]) m[k] = { a: 1 }',
    'if (!xs[0]) {}',
    'if (!!xs[0]) {}',
    'if (!(xs[0])) {}',
    'if (!m.key) {}',
    'if (xs[0]!) {}',
    'if (xs[0] || flag) {}',
    'if ((xs[0] || o) && flag) {}',
    'const r = (xs[0] ?? o) ? 1 : 2',
    'if (!(xs[0] && o)) {}',
    'if (!(flag ? xs[0] : o)) {}',
    'while (!xs[0]) { break }',
    'if (v = xs[0]) {}',
    'if (v ||= xs[0]) {}',
  ]
  // 添字アクセスを含まない判定は、これまでどおり報告する。
  const rejected = [
    ['if (!o) {}', 'falsy'],
    ['if (o || flag) {}', 'truthy'],
    ['if (!(o && o)) {}', 'falsy'],
  ] as const
  // 前の行の絞り込みが残らないよう、行ごとに関数で囲む。
  const lines = [...accepted, ...rejected.map(([code]) => code)].map((code, i) => `export function f${i}() { ${code} }`)
  const found = lintText(declarations + lines.join('\n'), { rules: [noUnnecessaryCondition] })
  accepted.forEach((code, i) => assert.deepEqual(found.filter((d) => d.line === i + 2), [], code))
  rejected.forEach(([code, verdict], i) =>
    assert.ok(found.some((d) => d.line === accepted.length + i + 2 && d.message.endsWith(`always ${verdict}.`)), code))
})

// Should Fix 1

test('no-misused-promises accepts an async callback of Promise.prototype.finally only', () => {
  const declarations =
    'declare const p: Promise<number>; declare function close(): Promise<void>; interface Task extends Promise<number> { id: string }\n' +
    'declare const task: Task; declare const u: Promise<number> | undefined; declare const mine: { finally(cb: () => void): void };\n'
  const accepted = ['p.finally(async () => {})', 'p.finally(() => close())', 'p.finally(close)', 'task.finally(close)', 'u?.finally(close)', 'p.then(() => 1).finally(close)']
  const rejected = ['mine.finally(close)', '[1].forEach(async () => {})', 'p.finally(() => { [1].forEach(close) })']
  const found = lintText(declarations + [...accepted, ...rejected].join(';\n'), { rules: [noMisusedPromises] })
  assert.deepEqual(found.map((d) => d.line), rejected.map((_, i) => accepted.length + i + 3))
})

// Only debugger statements can be edited.

const scan = (text: string, fileName = 'a.ts') => scanDebuggerStatements(fileName, text)

test('the scanner leaves debugger alone where it is not a statement', () => {
  for (const [text, fileName] of [
    ['const a = <p>Use the debugger</p>', 'a.tsx'],
    ['const a = <p>debugger</p>', 'a.tsx'],
    ['const a = <p>{x} debugger</p>', 'a.jsx'],
    ['if (x) /debugger/.test(y)'],
    ['if (x) /;debugger;/.test(y)'],
    ['while (f(x)) /;debugger;/.test(y)'],
    ['if (x) {}\n/;debugger;/.test(y)'],
    ['import { debugger as d } from "./x"'],
    ['import {\n  debugger as d\n} from "./x"'],
    ['import { a as debugger } from "./x"'],
    ['export { debugger } from "./x"'],
    ['export {\n  debugger\n} from "./x"'],
    ['class C { debugger; }'],
    ['class C { debugger }'],
    ['class C {\n  a = 1\n  debugger\n  b() {}\n}'],
    ['class C { static debugger; readonly debugger; }'],
    ['class C<T extends { a: 1 }> extends B<{ b: 2 }> implements I { debugger; }'],
    ['class C extends mixin({ a: 1 }) { debugger; }'],
    ['const C = class { debugger; }'],
    ['f(class A { debugger; })'],
    ['class C { #debugger; m() { this.#debugger; } }'],
    ['interface I { debugger; }'],
    ['enum E { debugger }'],
    ['type T = { debugger; }'],
    ['let x: { debugger; }'],
    ['function f(a: { debugger; }): { debugger; } { return a }'],
  ] as [string, string?][])
    assert.deepEqual(scan(text, fileName), [], text)
})

test('the scanner still finds and fixes debugger statements next to the forms it skips', () => {
  for (const [text, output, fileName] of [
    ['if (x) debugger', 'if (x) ;'],
    ['if (x) debugger; else debugger', 'if (x) ; else ;'],
    ['while (x) debugger;', 'while (x) ;'],
    ['for (;;) debugger;', 'for (;;) ;'],
    ['for (x in o) debugger;', 'for (x in o) ;'],
    ['for (x of o) debugger;', 'for (x of o) ;'],
    ['with (o) debugger;', 'with (o) ;'],
    ['do debugger; while (x)', 'do ; while (x)'],
    ['foo()\ndebugger\nbar()', 'foo()\n;\nbar()'],
    ['i++\ndebugger', 'i++\n;'],
    ['let a: B<C>\ndebugger\n', 'let a: B<C>\n;\n'],
    ['function f(): void { debugger }', 'function f(): void { ; }'],
    ['switch (x) { case 1: debugger; case a ? b : c: { debugger } default: debugger }', 'switch (x) { case 1: ; case a ? b : c: { ; } default: ; }'],
    ['label: debugger', 'label: ;'],
    ['const s = "\u2028"; debugger', 'const s = "\u2028"; ;'],
    ['label: { debugger }', 'label: { ; }'],
    ['class C { static { debugger; } m() { debugger } get x(): T { debugger; } f = () => { debugger } }', 'class C { static { ; } m() { ; } get x(): T { ; } f = () => { ; } }'],
    ['const o = { m() { debugger; }, f: () => { debugger }, class: 1 }; debugger', 'const o = { m() { ; }, f: () => { ; }, class: 1 }; ;'],
    ['try { debugger } catch { debugger } finally { debugger }', 'try { ; } catch { ; } finally { ; }'],
    ['namespace N { debugger }', 'namespace N { ; }'],
    ['function f(): { a: 1 } { debugger }', 'function f(): { a: 1 } { ; }'],
    ['x => { debugger /* why */ }', 'x => { ; /* why */ }'],
    ['const s = `${(() => { debugger; })()} debugger;`', 'const s = `${(() => { ; })()} debugger;`'],
    ['x.class; { debugger }', 'x.class; { ; }'],
    ['const a = () => { debugger; return <p>it</p> }', 'const a = () => { ; return <p>it</p> }', 'a.tsx'],
    ['const a = <p onClick={() => { debugger; }}>debugger</p>', 'const a = <p onClick={() => { ; }}>debugger</p>', 'a.tsx'],
  ] as [string, string, string?][])
    assert.equal(applyFixes(text, scan(text, fileName)), output, text)
})

test('JSX text and type members are not statements, and parse errors disable fixes', () => {
  for (const [text, fileName] of [
    ['const a = <p>\n  Use the\n  debugger\n</p>', 'a.tsx'],
    ['const a = <pre>\n  a();\n  debugger;\n</pre>', 'a.tsx'],
    ['const a = <pre>\n  {b}\n  debugger;\n  {c}\n</pre>', 'a.jsx'],
    ['type F = () => {\n  a: string\n  debugger\n}'],
    ['type F = () => {\n  debugger\n  a?: string\n}'],
  ] as [string, string?][]) assert.deepEqual(scan(text, fileName), [], text)

  const asi = 'class C {\n  a = {\n    b\n  }\n}\ndebugger\n(x)'
  assert.equal(applyFixes(asi, scan(asi)), asi.replace('debugger', ';'))
  for (const text of ['debugger; const a = `x', 'debugger; }', 'x = a +\ndebugger']) {
    const found = scan(text)
    assert.equal(found.length, 1, text)
    assert.equal(applyFixes(text, found), text)
  }
})

test('inserting a debugger line anywhere in real sources never yields a report or fix TypeScript disagrees with', () => {
  const root = resolve(import.meta.dirname, '../src')
  let statements = 0
  for (const name of ['fix.mts', 'lsp.mts', 'native.mts', 'project.mts', 'eslint.mts']) {
    const lines = readFileSync(join(root, name), 'utf8').split('\n')
    for (let at = 0; at <= lines.length; at++) {
      const text = lines.toSpliced(at, 0, at % 2 ? 'debugger' : 'debugger;').join('\n')
      const expected = lintText(text, { rules: [noDebugger], fileName: name })
      if (expected.some((d) => d.ruleId === 'parse-error')) continue
      const found = scan(text, name)
      assert.deepEqual(found.map((d) => [d.start, d.end]), expected.map((d) => [d.start, d.end]), `${name}:${at + 1}`)
      statements += found.length
    }
  }
  assert.ok(statements > 200, String(statements))
})

test('TypeScript 7: --syntax --fix keeps every non-statement byte for byte', { skip }, (t) => {
  const kept = {
    'src/a.tsx': 'export const a = <p>Use the debugger</p>\n',
    'src/b.ts': 'export const f = (x: boolean, y: string) => { if (x) /debugger/.test(y) }\n',
    'src/c.ts': 'import { debugger as d } from "./x"\nd\n',
    'src/d.ts': 'export class C { debugger; }\n',
    'src/regexp.ts': 'if (ok) {} /;debugger;x/.test(s) && emit();\n',
    'src/generic.ts': 'export const C = class<T> { debugger; }\n',
  }
  const cwd = workspace(t, { ...ts7, ...kept, 'src/e.ts': 'if (1) debugger;\n' })
  const result = run(cwd, ['--syntax', '--fix', 'src'], { PULSEC_LINT_NO_NATIVE: '1' })
  assert.deepEqual([result.status, result.rules], [0, []], result.stderr)
  for (const [name, text] of Object.entries(kept)) assert.equal(readFileSync(join(cwd, name), 'utf8'), text)
  assert.equal(readFileSync(join(cwd, 'src/e.ts'), 'utf8'), 'if (1) ;\n')
})

test('block-ending braces allow a same-line regexp while objects allow division', () => {
  const source = 'if (ok) {} /;debugger;x/.test(s) && emit(); const n = {} / 2; debugger;'
  assert.deepEqual(scanDebuggerStatements('a.ts', source).map(d => d.start), [source.lastIndexOf('debugger')])
})

test('anonymous generic class fields survive fixes in expressions and arguments', () => {
  const source = 'export const C = class<T> { debugger; }; use(class<T extends {}> { debugger; });'
  assert.deepEqual(scanDebuggerStatements('a.ts', source), [])
})

test('--affected includes changes above cwd but reports only selected files', (t) => {
  const cwd = workspace(t, {
    'pkg/main.ts': "import { f } from '../shared'; f()",
    'shared.ts': 'export function f() {}',
  })
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  git('init', '-q')
  git('add', 'pkg/main.ts')
  const withoutShared = git('write-tree')
  git('add', 'shared.ts')
  const withShared = git('write-tree')
  writeFileSync(join(cwd, 'shared.ts'), 'export async function f() { debugger; }')
  for (const base of [withShared, withoutShared]) {
    if (base === withoutShared) git('update-index', '--force-remove', 'shared.ts')
    const result = run(join(cwd, 'pkg'), ['--affected', '--changed', base, '--no-tsconfig', '.'], {
      PULSEC_TS_PATH: createRequire(import.meta.url).resolve('typescript'),
    })
    assert.deepEqual(result.rules, ['no-floating-promises'], result.stderr)
  }
})

test('syntax cache separates the fallback scanner from the TypeScript parser', (t) => {
  const cwd = workspace(t, { ...ts7, 'bad.ts': 'const = ;' })
  const args = ['--syntax', '--cache-dir', '.cache', 'bad.ts']
  assert.deepEqual(run(cwd, args).rules, [])
  const parsed = run(cwd, args, { PULSEC_TS_PATH: createRequire(import.meta.url).resolve('typescript') })
  assert.ok(parsed.rules?.includes('parse-error'), parsed.stderr)
})

test('syntax fixes preserve regex literals after function and class expression division', { skip }, (t) => {
  const source = ['function() {}', 'class {}', 'async function named() {}', 'function* g() {}']
    .map((expr, i) => `const n${i} = ${expr} / 2; const ok${i} = /;debugger;x/.test(s);`)
    .join('\n')
  const cwd = workspace(t, { ...ts7, 'a.ts': source + '\ndebugger;\n' })
  const result = run(cwd, ['--syntax', '--fix', 'a.ts'], { PULSEC_LINT_NO_NATIVE: '1' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(cwd, 'a.ts'), 'utf8'), source + '\n;\n')
})

test('explicit TSX syntax lint survives a same-name TS root', { skip }, (t) => {
  const cwd = workspace(t, {
    ...ts7,
    'tsconfig.json': JSON.stringify({ compilerOptions: strictOptions, include: ['src/**/*'] }),
    'src/a.ts': 'export {}\n',
    'src/a.tsx': 'debugger;\n',
  })
  const result = run(cwd, ['--syntax', '--tsconfig', 'tsconfig.json', 'src/a.tsx'])
  assert.deepEqual([result.status, result.rules], [1, ['no-debugger']], result.stderr)
})

test('declarations allow a following regex and expression bodies still contain statements', () => {
  for (const declaration of ['function f() {}', 'class C {}']) {
    assert.deepEqual(scanDebuggerStatements('a.ts', `${declaration} /;debugger;x/.test(s)`), [])
  }
  for (const [prefix, suffix] of [['(', ')'], ['[', ']'], ['x, ', ''], ['x ? y : ', ''], ['x ? ', ' : y'], ['return ', ''], ['throw ', ''], ['x + ', '']]) {
    const source = `${prefix}function() { debugger; } / 2${suffix}; /;debugger;x/.test(s)`
    assert.deepEqual(scanDebuggerStatements('a.ts', source).map(d => d.fix?.start), [source.indexOf('debugger')])
  }
})

test('explicit tsconfig files survive sibling extension priority', (t) => {
  const cwd = workspace(t, {
    'tsconfig.json': JSON.stringify({ files: ['a.tsx'], include: ['**/*'] }),
    'a.ts': '',
    'a.tsx': '',
  })
  const files = [join(cwd, 'a.tsx')]
  assert.deepEqual(partitionFilesByTsconfig(join(cwd, 'tsconfig.json'), files), { inside: files, outside: [] })
})

test('update division and comparison regexes preserve literal contents', () => {
  for (const file of ['a.ts', 'a.js', 'a.tsx', 'a.jsx']) {
    for (const expr of [
      'n++ / 2', 'n-- / 2', 'a[i]++ / 2', '(n)-- / 2', 'obj.return++ / 2',
      '0 < /;debugger;x/.source.length', '0</;debugger;x/.source.length', '0</x>;debugger;x/.source.length', '++/;debugger;x/.lastIndex',
    ]) {
      const text = `let n=2; const q=${expr}; const r=/;debugger;x/;`
      assert.deepEqual(scan(text, file), [], file + text)
      assert.equal(applyFixes(text, scan(text, file)), text)
    }
  }
})

test('JSX closing tags leave subsequent debugger statements visible', () => {
  for (const file of ['a.jsx', 'a.tsx']) {
    const text = 'const view = <p>text</p>; debugger;'
    assert.equal(applyFixes(text, scan(text, file)), 'const view = <p>text</p>; ;')
  }
})

test('property calls and contextual of preserve regex boundaries', () => {
  for (const expression of ['obj.if() / 2', 'obj?.while() / 2', 'of++ / 2', 'of / 2']) {
    const text = expression + '; const re = /;debugger;x/;'
    assert.deepEqual(scan(text), [], expression)
  }
  for (const loop of ['for (; of++ / 2;) {}', 'for (const x of /;debugger;x/) {}', 'for await (const x of /;debugger;x/) {}']) {
    const text = loop + ' const re = /;debugger;x/; debugger;'
    assert.deepEqual(scan(text).map(d => d.fix?.start), [text.lastIndexOf('debugger')], loop)
  }
})

test('JSX preserves subsequent regexes and JavaScript preserves ambiguous comparisons', () => {
  assert.deepEqual(scan('const view = <p>text</p>; const re = /;debugger;x/;', 'a.jsx'), [])
  const text = 'const ok = a > b </x>;debugger;x/.source.length'
  assert.equal(applyFixes(text, scan(text, 'a.js')), text)
})

test('nested heritage classes retain all fields and the outer statement boundary', () => {
  const text = 'class C extends class extends class {} { debugger; } { debugger; } /;debugger;x/.test(s); debugger;'
  assert.deepEqual(scan(text).map(d => d.fix?.start), [text.lastIndexOf('debugger')])
})

test('of bindings leave the loop operator available for a regex iterable', () => {
  for (const declaration of ['const', 'let', 'var']) {
    for (const binding of ['of', '{of}', '[of]']) {
      const text = `for (${declaration} ${binding} of /[x{debugger;}]/.source) {} debugger;`
      assert.deepEqual(scan(text).map(d => d.fix?.start), [text.lastIndexOf('debugger')], text)
    }
  }
})

test('private control keyword calls end expressions before division', () => {
  for (const [name, receiver] of [['if', 'this.'], ['while', 'obj.'], ['for', 'obj?.'], ['with', 'this.']]) {
    const text = `class C { #${name}(){return 2} m(obj){const n=${receiver}#${name}()/2;return /;debugger;x/;} } debugger;`
    assert.deepEqual(scan(text).map(d => d.fix?.start), [text.lastIndexOf('debugger')], text)
  }
})

test('relational operators cannot register JSX tags before regex literals', () => {
  for (const ext of ['js', 'ts', 'mjs', 'cjs', 'mts', 'cts', 'jsx', 'tsx']) {
    for (const lhs of ['1', 'x', '(1)', '[1]']) {
      const text = `const x=2; const ok=${lhs} <x > 0 </x>;debugger;x/.source.length; debugger;`
      assert.deepEqual(scan(text, 'a.' + ext).map(d => d.fix?.start), [text.lastIndexOf('debugger')], ext + text)
    }
  }
})

test('heritage bodies preserve the enclosing class field scope', () => {
  for (const base of ['function() {}', '(() => { return Base; })()', '(class extends Base { m(){} })']) {
    const text = `class C extends ${base} { debugger; } Object.hasOwn(new C(), "debugger"); debugger;`
    assert.deepEqual(scan(text).map(d => d.fix?.start), [text.lastIndexOf('debugger')], text)
  }
})

test('JSX child tags and comparisons inside JSX expressions have separate scopes', () => {
  for (const view of ['<p>text<b>bold</b></p>', '<x>{1 <x > 0 </x>;debugger;x/.source.length}</x>']) {
    const text = `const view = ${view}; debugger;`
    assert.deepEqual(scan(text, 'a.tsx').map(d => d.fix?.start), [text.lastIndexOf('debugger')], text)
  }
})

test('lintText retains native no-debugger reports on exit 2 without the TS API', { skip }, t => {
  const cwd = workspace(t, ts7)
  const engine = new URL('../dist/engine.mjs', import.meta.url).href
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { lintText, noDebugger } from ${JSON.stringify(engine)}
    const diagnostics = lintText('outer: { debugger; }', { rules: [noDebugger] })
    console.log(JSON.stringify(diagnostics.map(d => [d.ruleId, d.start, d.end])))
  `], {
    cwd, encoding: 'utf8',
    env: { ...process.env, PULSEC_TS_PATH: join(cwd, 'node_modules/typescript'), PULSEC_CHECK_C_BIN: bin },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [['no-debugger', 9, 18]])
})
