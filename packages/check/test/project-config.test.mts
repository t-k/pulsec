import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'

// tsconfigの解釈とパッケージの型解決を、同じプロジェクトをtscで検査した結果と比べる。
const bin = resolve(import.meta.dirname, '../build/pulsec-check-c')
const skip = existsSync(bin) ? false : 'pulsec-check-c binary not built'
const root = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-project-config-')))
after(() => rmSync(root, { recursive: true, force: true }))

const base = {
  strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', noEmit: true,
  skipLibCheck: true, lib: ['ES2023'], types: [],
}
type Files = Record<string, string>
const json = JSON.stringify
const libs = new Map<string, ts.SourceFile | undefined>()
let serial = 0

function project(files: Files, compilerOptions: object = {}): string {
  const dir = join(root, String(serial++))
  const all: Files = {
    'tsconfig.json': json({ compilerOptions: { ...base, ...compilerOptions }, include: ['src'] }),
    ...files,
  }
  for (const [name, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  return dir
}

function oracle(dir: string): number[] {
  const host = { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} }
  const parsed = ts.getParsedCommandLineOfConfigFile(join(dir, 'tsconfig.json'), {}, host)!
  const compiler = ts.createCompilerHost(parsed.options)
  const read = compiler.getSourceFile
  compiler.getSourceFile = (name, options, onError) => {
    if (!/[\\/]lib\.[^\\/]*\.d\.ts$/.test(name)) return read(name, options, onError)
    if (!libs.has(name)) libs.set(name, read(name, options, onError))
    return libs.get(name)
  }
  const program = ts.createProgram(parsed.fileNames, parsed.options, compiler)
  return [...parsed.errors, ...ts.getPreEmitDiagnostics(program)].map((d) => d.code).sort()
}

function native(dir: string): { status: number; codes: number[]; stderr: string } {
  const result = spawnSync(bin, ['check', '-p', dir, '--json'], {
    encoding: 'utf8', env: { ...process.env, PULSEC_NATIVE_STATS: '' },
  })
  assert.ok(result.status !== null && result.status <= 2, result.stderr)
  const codes = result.status === 1 ? (JSON.parse(result.stdout) as { code: number }[]).map((d) => d.code).sort() : []
  return { status: result.status!, codes, stderr: result.stderr }
}

/** 辞退しないときはtscと同じ診断になることを確かめ、nativeの終了コードを返す。 */
function agree(files: Files, options: object = {}, label = json(options)): number {
  const dir = project(files, options)
  const expected = oracle(dir)
  const actual = native(dir)
  if (actual.status !== 2) assert.deepEqual(actual.codes, expected, `${label}: ${json(files)}`)
  return actual.status
}

const clean: Files = { 'src/a.ts': 'export const ok: number = 1\n' }
const strictMembers = [
  'noImplicitAny', 'strictNullChecks', 'strictFunctionTypes', 'strictBindCallApply', 'strictBuiltinIteratorReturn',
  'noImplicitThis', 'alwaysStrict',
]

test('explicit members of strict are accepted only as true and only under strict', { skip }, () => {
  for (const name of [...strictMembers, 'strictPropertyInitialization', 'useUnknownInCatchVariables'])
    assert.equal(agree(clean, { [name]: true }), 0, name)
  for (const name of strictMembers) {
    for (const options of [{ [name]: false }, { strict: undefined, [name]: true }, { strict: false, [name]: true }]) {
      const { status, stderr } = native(project(clean, options))
      assert.equal(status, 2, json(options))
      assert.match(stderr, new RegExp(name), json(options))
    }
  }
  assert.equal(agree(clean, Object.fromEntries(strictMembers.map((name) => [name, true]))), 0)
})

test('redundant strict members keep every strict check', { skip }, () => {
  const all = Object.fromEntries(strictMembers.map((name) => [name, true]))
  const rejected = [
    'export const a: string = null\n',
    'export function f(x) { return x }\n',
    'declare const g: (x: string) => void; export const h: (x: string | number) => void = g\n',
    'export function f(this: { a: number }) { return this.a.b }\n',
    'export class C { a: string }\n',
  ]
  for (const source of rejected) assert.notEqual(agree({ 'src/a.ts': source }, all, source), 0, source)
})

test('strict members resolve through extends', { skip }, () => {
  const child = (compilerOptions: object) => json({ extends: './base.json', compilerOptions, include: ['src'] })
  const parent = (compilerOptions: object) => json({ compilerOptions: { ...base, ...compilerOptions } })
  const run = (from: object, to: object) => {
    const dir = project({ ...clean, 'base.json': parent(from), 'tsconfig.json': child(to) })
    const { status, codes } = native(dir)
    if (status !== 2) assert.deepEqual(codes, oracle(dir))
    return status
  }
  assert.equal(run({ strictNullChecks: true }, {}), 0)
  assert.equal(run({ strict: undefined }, { strict: true, strictNullChecks: true }), 0)
  assert.equal(run({ strict: undefined, strictNullChecks: true }, { strict: true }), 0)
  assert.equal(run({ strictNullChecks: true }, { strict: false }), 2)
  assert.equal(run({ strictNullChecks: true }, { strictNullChecks: false }), 2)
  assert.equal(run({ allowSyntheticDefaultImports: true }, { allowSyntheticDefaultImports: false }), 2)
})

test('options that repeat their default false are accepted, and true still declines', { skip }, () => {
  for (const name of ['noStrictGenericChecks', 'noPropertyAccessFromIndexSignature']) {
    assert.equal(agree(clean, { [name]: false }), 0, name)
    assert.equal(native(project(clean, { [name]: true })).status, 2, name)
  }
})

test('allowSyntheticDefaultImports is accepted where it is already effective', { skip }, () => {
  const effective: object[] = [
    {}, { esModuleInterop: true }, { module: 'Preserve' }, { module: 'NodeNext', moduleResolution: 'NodeNext' },
    { module: 'CommonJS', moduleResolution: 'node10', esModuleInterop: true },
  ]
  for (const options of effective)
    assert.equal(native(project(clean, { allowSyntheticDefaultImports: true, ...options })).status, 0, json(options))
  const widening = { module: 'ES2020', moduleResolution: 'node10', allowSyntheticDefaultImports: true }
  assert.equal(native(project(clean, widening)).status, 2)
  assert.equal(native(project(clean, { ...widening, esModuleInterop: false })).status, 2)
  assert.equal(native(project(clean, { allowSyntheticDefaultImports: false })).status, 2)
})

test('allowSyntheticDefaultImports never hides a default import error', { skip }, () => {
  const modules: Record<string, [file: string, text: string]> = {
    ts: ['src/ts.ts', 'export const x = 1\n'],
    dts: ['src/dts.d.ts', 'export declare const x: number\n'],
    equals: ['src/equals.d.ts', 'declare const value: { x: number }\nexport = value\n'],
    real: ['src/real.ts', 'const value: { x: number } = { x: 1 }\nexport default value\n'],
  }
  const decided = new Set<string>()
  // 未対応の宣言が1つでもあると全体が辞退するので、使うモジュールだけを置く。
  for (const [name, [file, text]] of Object.entries(modules))
    for (const type of ['number', 'string'])
      for (const [form, source] of Object.entries({
        default: `import d from './${name}'\nexport const y: ${type} = d.x\n`,
        namespace: `import * as d from './${name}'\nexport const y: ${type} = d.x\n`,
        dynamic: `export const y = async (): Promise<${type}> => (await import('./${name}')).default.x\n`,
      }))
        if (agree({ [file]: text, 'src/a.ts': source }, { allowSyntheticDefaultImports: true }, source) !== 2)
          decided.add([name, form, type].join(' '))
  for (const label of ['real default number', 'real default string', 'ts namespace number', 'dts namespace string'])
    assert.ok(decided.has(label), `${label} declined; decided: ${[...decided].join(', ')}`)
})

// パッケージ自身の型はstring、@typesの型はnumberにして、どちらを読んだかを診断の有無で見分ける。
const own: Record<string, (dir: string, file: string, sub: string) => Files> = {
  absent: () => ({}),
  'js main': (dir, file) => ({ [`${dir}/package.json`]: json({ main: `./${file}.js` }), [`${dir}/${file}.js`]: 'export const x = 1\n' }),
  'js exports': (dir, file, sub) => ({ [`${dir}/package.json`]: json({ exports: { [sub]: { default: `./${file}.js` } } }), [`${dir}/${file}.js`]: 'export const x = 1\n' }),
  'mjs exports with d.mts': (dir, file, sub) => ({ [`${dir}/package.json`]: json({ exports: { [sub]: `./lib/${file}.mjs` } }), [`${dir}/lib/${file}.mjs`]: '', [`${dir}/lib/${file}.d.mts`]: 'export type N = string\n' }),
  'exports with sibling': (dir, file, sub) => ({ [`${dir}/package.json`]: json({ exports: { [sub]: `./lib/${file}.js` } }), [`${dir}/lib/${file}.js`]: '', [`${dir}/lib/${file}.d.ts`]: 'export type N = string\n' }),
  'main with sibling': (dir, file) => ({ [`${dir}/package.json`]: json({ main: `./lib/${file}.js` }), [`${dir}/lib/${file}.js`]: '', [`${dir}/lib/${file}.d.ts`]: 'export type N = string\n', [`${dir}/index.d.ts`]: 'export type N = boolean\n' }),
  'main directory': (dir) => ({ [`${dir}/package.json`]: json({ main: './lib' }), [`${dir}/lib/index.js`]: '', [`${dir}/lib/index.d.ts`]: 'export type N = string\n' }),
  'untyped export beside types': (dir, file, sub) => ({ [`${dir}/package.json`]: json({ types: './t.d.ts', exports: { [sub]: `./${file}.js` } }), [`${dir}/${file}.js`]: '', [`${dir}/t.d.ts`]: 'export type N = string\n' }),
  typesVersions: (dir, file) => ({ [`${dir}/package.json`]: json({ main: './index.js', typesVersions: { '*': { '*': ['t/*'] } } }), [`${dir}/index.js`]: '', [`${dir}/t/${file}.d.ts`]: 'export type N = string\n' }),
  'missing types file': (dir) => ({ [`${dir}/package.json`]: json({ types: './missing.d.ts' }) }),
}
const definitelyTyped: Record<string, (dir: string, file: string, sub: string) => Files> = {
  none: () => ({}),
  index: (dir, file) => ({ [`${dir}/${file}.d.ts`]: 'export type N = number\n' }),
  types: (dir, file) => ({ [`${dir}/package.json`]: json({ types: `${file}.d.ts` }), [`${dir}/${file}.d.ts`]: 'export type N = number\n' }),
  // @types/reactと同じ形。古い版向けの条件は読み飛ばす。
  conditions: (dir, file, sub) => ({
    [`${dir}/package.json`]: json({ types: `${file}.d.ts`, exports: { [sub]: { 'types@<=5.0': { default: `./old/${file}.d.ts` }, types: { default: `./${file}.d.ts` } } } }),
    [`${dir}/${file}.d.ts`]: 'export type N = number\n', [`${dir}/old/${file}.d.ts`]: 'export type N = boolean\n',
  }),
  'old typesVersions': (dir, file) => ({
    [`${dir}/package.json`]: json({ types: `${file}.d.ts`, typesVersions: { '<=5.0': { '*': ['old/*'] }, '<5.8': { '*': ['old/*'] } } }),
    [`${dir}/${file}.d.ts`]: 'export type N = number\n', [`${dir}/old/${file}.d.ts`]: 'export type N = boolean\n',
  }),
  'new typesVersions': (dir, file) => ({
    [`${dir}/package.json`]: json({ types: `${file}.d.ts`, typesVersions: { '>=5.0': { '*': ['new/*'] } } }),
    [`${dir}/${file}.d.ts`]: 'export type N = number\n', [`${dir}/new/${file}.d.ts`]: 'export type N = boolean\n',
  }),
  'unexported subpath': (dir, file) => ({ [`${dir}/package.json`]: json({ exports: { './other': './other.d.ts' } }), [`${dir}/${file}.d.ts`]: 'export type N = number\n' }),
}

// 4因子(パッケージの形、@typesの形、名前空間、サブパス)は全組み合わせを回せる大きさなので、PICTで間引かない。
for (const [ownName, ownFiles] of Object.entries(own))
  test(`package without usable types falls back to @types like tsc: ${ownName}`, { skip }, () => {
    for (const [typedName, typedFiles] of Object.entries(definitelyTyped))
      for (const scoped of [false, true])
        for (const subpath of [false, true]) {
          const file = subpath ? 'sub' : 'index', key = subpath ? './sub' : '.'
          const spec = (scoped ? '@s/p' : 'p') + (subpath ? '/sub' : '')
          const files: Files = {
            ...ownFiles('node_modules/' + (scoped ? '@s/p' : 'p'), file, key),
            ...typedFiles('node_modules/@types/' + (scoped ? 's__p' : 'p'), file, key),
          }
          const label = [ownName, typedName, spec].join(', ')
          for (const value of ['1', "'text'"]) {
            const source = `import type { N } from '${spec}'\nexport const n: N = ${value}\n`
            const status = agree({ ...files, 'src/a.ts': source }, {}, label)
            // 型を持たないパッケージと、素直な@typesの組は、辞退せずに答えを出す。
            const plain = ['absent', 'js main', 'js exports'].includes(ownName)
            if (plain && ['index', 'types', 'conditions', 'old typesVersions'].includes(typedName))
              assert.equal(status, value === '1' ? 0 : 1, label)
          }
        }
  })

test('@types is found in an ancestor and never replaces a package that has its own types', { skip }, () => {
  const use = (value: string) => `import type { N } from 'p'\nexport const n: N = ${value}\n`
  const js = { 'src/node_modules/p/package.json': json({ main: 'index.js' }), 'src/node_modules/p/index.js': '' }
  const typed = { 'node_modules/@types/p/index.d.ts': 'export type N = number\n' }
  assert.equal(agree({ ...js, ...typed, 'src/a.ts': use('1') }), 0)
  const bundled = { 'node_modules/p/package.json': json({ types: 'p.d.ts' }), 'node_modules/p/p.d.ts': 'export type N = string\n' }
  assert.equal(agree({ ...bundled, ...typed, 'src/a.ts': use("'text'") }), 0)
  assert.equal(agree({ ...bundled, ...typed, 'src/a.ts': use('1') }), 1)
})

test('a package with only JavaScript is never read as TypeScript', { skip }, () => {
  const source = "import { x } from 'p'\nexport const y: number = x\n"
  for (const manifest of [{ exports: './index.js' }, { exports: { '.': { import: './index.js' } } }, { main: './index.js' }, {}])
    assert.equal(
      native(project({ 'src/a.ts': source, 'node_modules/p/package.json': json(manifest), 'node_modules/p/index.js': 'export const x = 1\n' })).status,
      2, json(manifest),
    )
})

test('lint takes types from @types and never from JavaScript', { skip }, () => {
  const lint = (files: Files) => {
    const dir = project({ ...files, 'src/a.ts': "import { go } from 'p'\ngo()\n" })
    return spawnSync(bin, ['lint', '-p', dir, '--rule', 'no-floating-promises'], { encoding: 'utf8' }).status
  }
  const js = { 'node_modules/p/package.json': json({ exports: './index.js' }), 'node_modules/p/index.js': 'export async function go() {}\n' }
  assert.equal(lint(js), 2)
  assert.equal(lint({ ...js, 'node_modules/@types/p/index.d.ts': 'export function go(): Promise<void>\n' }), 1)
  assert.equal(lint({ ...js, 'node_modules/@types/p/index.d.ts': 'export function go(): void\n' }), 0)
})

test('package entries cannot leave the package or carry control bytes', { skip }, () => {
  const source = "import type { N } from 'p'\nexport const n: N = 1\n"
  const outside = { 'evil.d.ts': 'export type N = number\n', 'node_modules/evil.d.ts': 'export type N = number\n' }
  for (const field of ['main', 'types', 'exports'])
    for (const entry of ['../evil', '../evil.d.ts', './a/../../evil.d.ts', '..', 'a/..', '/evil.d.ts', 'a\\evil.d.ts', 'a\u007f.d.ts']) {
      const files = { ...outside, 'src/a.ts': source, 'node_modules/p/package.json': json({ [field]: entry }), 'node_modules/p/a/x.js': '' }
      assert.equal(native(project(files)).status, 2, `${field}: ${json(entry)}`)
    }
  const dotted = { 'node_modules/p/package.json': json({ types: './..a/b..d.ts' }), 'node_modules/p/..a/b..d.ts': 'export type N = number\n' }
  assert.equal(agree({ ...dotted, 'src/a.ts': source }), 0)
})
