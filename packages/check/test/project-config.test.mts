import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
  // moduleだけでは有効にならない。resolutionがbundlerか、esModuleInteropがあれば有効になる。
  assert.equal(native(project(clean, { ...widening, module: 'ESNext' })).status, 2)
  assert.equal(native(project(clean, { ...widening, module: 'ESNext', moduleResolution: undefined })).status, 2)
  assert.equal(native(project(clean, { ...widening, module: 'ESNext', esModuleInterop: true })).status, 0)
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
  // 新しい版向けの条件は、plainなtypesより先に選ばれる。どちらの並びでも、入れ子でも、版を解釈しない限り答えない。
  'new conditions': (dir, file, sub) => ({
    [`${dir}/package.json`]: json({ exports: { [sub]: { 'types@>=5.0': `./new/${file}.d.ts`, types: `./${file}.d.ts` } } }),
    [`${dir}/${file}.d.ts`]: 'export type N = number\n', [`${dir}/new/${file}.d.ts`]: 'export type N = string\n',
  }),
  'new conditions behind types': (dir, file, sub) => ({
    [`${dir}/package.json`]: json({ exports: { [sub]: { types: `./${file}.d.ts`, 'types@>=5.0': `./new/${file}.d.ts` } } }),
    [`${dir}/${file}.d.ts`]: 'export type N = number\n', [`${dir}/new/${file}.d.ts`]: 'export type N = string\n',
  }),
  'nested new conditions': (dir, file, sub) => ({
    [`${dir}/package.json`]: json({ exports: { [sub]: { import: { 'types@>=5.0': `./new/${file}.d.ts`, types: `./${file}.d.ts` } } } }),
    [`${dir}/${file}.d.ts`]: 'export type N = number\n', [`${dir}/new/${file}.d.ts`]: 'export type N = string\n',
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

test('a versioned types condition is never passed over', { skip }, () => {
  const use = (value: string) => `import type { N } from 'p'\nexport const n: N = ${value}\n`
  const typings = { 'index.d.ts': 'export type N = number\n', 'new.d.ts': 'export type N = string\n' }
  for (const dir of ['node_modules/p', 'node_modules/@types/p'])
    for (const [target, status] of [
      [{ 'types@>=5.0': './new.d.ts', types: './index.d.ts' }, 2],
      [{ types: './index.d.ts', 'types@>=5.0': './new.d.ts' }, 2],
      [{ 'types@*': './new.d.ts', types: './index.d.ts' }, 2],
      [{ import: { 'types@>=5.0': './new.d.ts', types: './index.d.ts' } }, 2],
      [{ 'types@<=5.0': './new.d.ts', types: './index.d.ts' }, 0],
      [{ import: { 'types@<5.1': './new.d.ts', types: './index.d.ts' } }, 0],
    ] as const) {
      const files: Files = { 'src/a.ts': use('1'), [`${dir}/package.json`]: json({ exports: { '.': target } }) }
      for (const [name, text] of Object.entries(typings)) files[`${dir}/${name}`] = text
      assert.equal(agree(files, {}, dir + json(target)), status, dir + json(target))
    }
})

test('allowImportingTsExtensions needs noEmit or emitDeclarationOnly', { skip }, () => {
  const on = { allowImportingTsExtensions: true }
  for (const module of [{}, { module: 'Preserve' }, { module: 'NodeNext', moduleResolution: 'NodeNext' }, { module: 'CommonJS', moduleResolution: 'bundler' }]) {
    const dir = project(clean, { ...module, ...on, noEmit: false })
    assert.ok(oracle(dir).includes(5096), json(module))
    const { status, stderr } = native(dir)
    assert.equal(status, 2, json(module))
    assert.match(stderr, /allowImportingTsExtensions/)
  }
  assert.equal(agree(clean, { ...on, noEmit: true }), 0)
  assert.equal(agree(clean, { ...on, noEmit: false, declaration: true, emitDeclarationOnly: true }), 0)
  assert.equal(agree(clean, { allowImportingTsExtensions: false, noEmit: false }), 0)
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

// PICTで作った組み合わせ(ts-extensions.pict、必須の組み合わせはts-extensions.seed.tsv)
const extensions = readFileSync(join(import.meta.dirname, 'ts-extensions.tsv'), 'utf8').trim().split(/\r?\n/).slice(1)
test('import specifiers with TypeScript extensions agree with tsc', { skip }, () => {
  let accepted = 0
  for (const row of extensions) {
    const [ext, option, emit, form, jsx, module, body] = row.split('\t')
    const target = {
      js: 'b.ts', ts: 'b.ts', mts: 'b.mts', cts: 'b.cts', tsx: 'b.tsx', dts: 'b.d.ts', dmts: 'b.d.mts', none: 'b.ts',
      missing: 'other.ts', folder: 'b.ts/index.ts',
    }[ext]!
    const spec = { js: './b.js', none: './b', missing: './b.ts', folder: './b.ts' }[ext] ?? './' + target
    const type = body === 'bad' ? 'string' : 'number'
    const use = {
      value: `import { x } from '${spec}'\nexport const y: ${type} = x\n`,
      type: `import type { X } from '${spec}'\nexport const y: X = ${body === 'bad' ? "'s'" : 1}\n`,
      reexport: `export { x } from '${spec}'\nexport const y: ${type} = 1\n`,
      dynamic: `export async function y(): Promise<${type}> {\n  const m = await import('${spec}')\n  return m.x\n}\n`,
      side: `import '${spec}'\nexport const y: ${type} = 1\n`,
    }[form]!
    const declaration = ext === 'dts' || ext === 'dmts'
    const files = {
      'package.json': '{"type":"module"}',
      'src/a.ts': use,
      ['src/' + target]: `export ${declaration ? 'declare const x: number' : 'const x: number = 1'}\nexport type X = number\n`,
    }
    const options = {
      module: module === 'nodenext' ? 'NodeNext' : 'ESNext', moduleResolution: module, verbatimModuleSyntax: true,
      noEmit: emit === 'noEmit', allowImportingTsExtensions: option === 'on',
      ...(emit === 'declarationOnly' ? { declaration: true, emitDeclarationOnly: true } : {}),
      ...(jsx === 'on' ? { jsx: 'preserve' } : {}),
    }
    // bundlerでの5097、.d.tsの2846は、この変更の前から報告していない。
    const dir = project(files, options)
    const expected = oracle(dir)
    const known = expected.some((code) => code === 2846 || (module === 'bundler' && [5097, 6142].includes(code)))
    const { status, codes, stderr } = native(dir)
    if (status !== 2 && !known) assert.deepEqual(codes, expected, row)
    const allowed = module === 'nodenext' && option === 'on' && emit !== 'neither'
    if (allowed && (ext === 'ts' || ext === 'mts' || (ext === 'tsx' && jsx === 'on'))) {
      assert.notEqual(status, 2, row + ': ' + stderr)
      accepted++
    }
    if (module === 'nodenext' && !allowed && ['ts', 'mts', 'cts', 'tsx'].includes(ext)) assert.equal(status, 2, row)
  }
  assert.ok(accepted >= 5, String(accepted))
})

test('moduleDetection: force makes every source file a module', { skip }, () => {
  const force = { moduleDetection: 'force' }
  // ファイルどうしで同じ名前を宣言しても、別々のモジュールなので衝突しない。
  const twins = { 'src/a.ts': 'const x = 1\nvoid x\n', 'src/b.ts': "const x = 's'\nvoid x\n" }
  assert.equal(agree(twins, force), 0)
  assert.equal(agree(twins, { moduleDetection: 'Force' }), 0)
  assert.notEqual(agree(twins), 0)
  const cases: Record<string, Files> = {
    'a value of another file is not global': { 'src/a.ts': 'const shared = 1\nvoid shared\n', 'src/b.ts': 'export const y = shared\n' },
    'a type of another file is not global': { 'src/a.ts': 'interface Shared { a: 1 }\nexport {}\n', 'src/b.ts': 'export const y: Shared = { a: 1 }\n' },
    'a name that is not exported cannot be imported': { 'src/a.ts': 'const shared = 1\nvoid shared\n', 'src/b.ts': "import { shared } from './a'\nexport const y = shared\n" },
    'a file without exports can be imported': { 'src/a.ts': 'const shared = 1\nvoid shared\n', 'src/b.ts': "import './a'\nimport * as n from './a'\nexport const y = n\n" },
    'top-level await': { 'src/a.ts': 'const v = await Promise.resolve(1)\nconst s: string = v\nvoid s\n' },
    'an interface does not extend the global one': { 'src/a.ts': 'interface Array<T> { foo: T }\nconst q: Array<number> = { foo: 1 }\nvoid q\n', 'src/b.ts': 'export const y = [1].foo\n' },
    'declare global still reaches other files': { 'src/a.ts': 'declare global { interface Extra { a: 1 } }\nconst q = 1\nvoid q\n', 'src/b.ts': 'export const y: Extra = { a: 1 }\n' },
    'a declaration file stays global': { 'src/g.d.ts': 'declare const G: number\n', 'src/a.ts': 'const y: string = G\nvoid y\n' },
    'a declared module is an augmentation': { 'src/a.ts': "declare module 'foo' { export const z: number }\nconst q = 1\nvoid q\n", 'src/b.ts': "import { z } from 'foo'\nexport const y = z\n" },
    'a local may shadow a lib name': { 'src/a.ts': "const name = 'x'\nconst n: number = name\nvoid n\n" },
    'var in two files': { 'src/a.ts': 'var v = 1\nv = 2\n', 'src/b.ts': "var v = 's'\nv = 't'\n" },
  }
  for (const [label, files] of Object.entries(cases)) agree(files, force, label)
  agree({ 'src/a.ts': 'const x = 1\n' }, { ...force, noUnusedLocals: true }, 'an unused local of a module')
  for (const value of ['auto', 'legacy', true])
    assert.equal(native(project(clean, { moduleDetection: value })).status, 2, String(value))
  // 継承した値も、上書きした値も使う。
  const child = (compilerOptions: object) => json({ extends: './base.json', compilerOptions, include: ['src'] })
  const parent = json({ compilerOptions: { ...base, ...force } })
  const inherited = native(project({ ...twins, 'base.json': parent, 'tsconfig.json': child({}) }))
  assert.equal(inherited.status, 0, inherited.stderr)
  assert.equal(native(project({ ...twins, 'base.json': parent, 'tsconfig.json': child({ moduleDetection: 'auto' }) })).status, 2)
})

test('the cache tells moduleDetection: force from the default', { skip }, () => {
  const files = { 'src/a.ts': 'const x = 1\n' }
  const cache = join(root, 'force-cache')
  const dir = project(files, { noUnusedLocals: true })
  const run = () => spawnSync(bin, ['check', '-p', dir, '--json', '--cache-dir', cache], { encoding: 'utf8' }).status
  assert.equal(run(), 0)
  writeFileSync(join(dir, 'tsconfig.json'), json({ compilerOptions: { ...base, noUnusedLocals: true, moduleDetection: 'force' }, include: ['src'] }))
  assert.equal(run(), 1)
  assert.equal(run(), 1)
})

test('unsupported compilerOptions decline before any source file is read', { skip }, () => {
  // 読めないソースがあっても、設定の理由だけで辞退する。読んでいれば別の理由になる。
  const files = { 'src/a.ts': 'export const a = 1\n', 'src/b.ts': 'export const b = "\0"\n' }
  assert.match(native(project(files)).stderr, /raw NUL byte/)
  for (const [command, options, reason] of [
    ['check', { allowJs: true }, 'allowJs=true'],
    ['check', { allowJs: true, types: ['node'] }, 'allowJs=true'],
    ['check', { moduleDetection: 'auto' }, 'moduleDetection="auto"'],
    ['lint', { allowJs: true }, 'allowJs=true'],
  ] as const) {
    const args = [command, '-p', project(files, options), '--json']
    const plain = spawnSync(bin, args, { encoding: 'utf8', env: { ...process.env, PULSEC_NATIVE_STATS: '' } })
    assert.equal(plain.status, 2, plain.stderr)
    assert.equal(plain.stdout, '[]\n')
    assert.equal(plain.stderr, `unsupported ${command} (unsupported compilerOptions.${reason}; 2 files skipped)\n`)
    const stats = spawnSync(bin, args, { encoding: 'utf8', env: { ...process.env, PULSEC_NATIVE_STATS: '1' } })
    const report = JSON.parse(stats.stderr) as { Unsupported: number; Independent: number; DeclineReasons: string[] }
    assert.deepEqual([stats.status, report.Unsupported, report.Independent], [2, 2, 0])
    assert.deepEqual(report.DeclineReasons, ['unsupported compilerOptions.' + reason])
  }
  const shadow = spawnSync(bin, ['check', '--v2-shadow', '-p', project(clean, { allowJs: true })], { encoding: 'utf8' })
  assert.equal(shadow.status, 2, shadow.stderr)
  // 構文木の出力は、検査できない設定でもソースを読む。
  const dump = spawnSync(bin, ['check', '--v2-dump-ast', '-p', project(clean, { allowJs: true })], { encoding: 'utf8' })
  assert.equal(dump.status, 0, dump.stderr)
  assert.match(dump.stdout, /a\.ts/)
})
