// Project layouts and client behaviour that made diagnostics wrong, missing or harmful.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  createDiagnosticsEngine,
  createMessageReader,
  diagnoseDocument,
  encodeMessage,
  startServer,
  TextDocument,
} from '../dist/index.mjs'
import { dependsOnOverlay } from '../dist/diagnostics.mjs'
import { rangeInBuffer } from '../dist/document.mjs'
import { lintConfigProblem } from '../dist/lint-config.mjs'
import { ProjectLocator } from '../dist/project.mjs'
import { pathKey } from '../dist/program.mjs'

const bin = fileURLToPath(new URL('../dist/bin/pulsec-lsp.mjs', import.meta.url))

function workspace(t, files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-lsp-scenario-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const at = (name) => join(dir, name)
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(at(name)), { recursive: true })
    writeFileSync(at(name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  return { dir, at, uri: (name) => pathToFileURL(at(name)).href }
}

function connect(write, readable) {
  const messages = []
  const checks = new Set<() => void>()
  const reader = createMessageReader({
    onMessage(message) {
      messages.push(message)
      for (const check of [...checks]) check()
    },
    onError: (reason) => assert.fail(reason),
  })
  readable.on('data', (chunk) => reader.push(chunk))
  const waitFor = (predicate, from = 0): Promise<any> =>
    new Promise((settle, reject) => {
      const check = () => {
        const found = messages.slice(from).find(predicate)
        if (!found) return
        clearTimeout(timer)
        checks.delete(check)
        settle(found)
      }
      const timer = setTimeout(() => {
        checks.delete(check)
        reject(new Error('timeout; received ' + JSON.stringify(messages.slice(from))))
      }, 30_000)
      checks.add(check)
      check()
    })
  let nextId = 0
  const notify = (method, params) => write(encodeMessage({ jsonrpc: '2.0', method, params }))
  return {
    messages,
    notify,
    request(method, params = {}) {
      const id = ++nextId
      write(encodeMessage({ jsonrpc: '2.0', id, method, params }))
      return waitFor((m) => m.id === id && !m.method)
    },
    published: (uri, match, from = 0) =>
      waitFor(
        (m) => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri && match(m.params.diagnostics),
        from,
      ),
    open: (uri, text, version = 1) =>
      notify('textDocument/didOpen', { textDocument: { uri, version, languageId: 'typescript', text } }),
    change: (uri, version, contentChanges) =>
      notify('textDocument/didChange', { textDocument: { uri, version }, contentChanges }),
  }
}

async function start(t, ws, options = {}, capabilities = {}) {
  const input = new PassThrough()
  const output = new PassThrough()
  const server = startServer({ input, output, native: false, ...options })
  t.after(() => server.dispose())
  const c = connect((frame) => input.write(frame), output)
  const { result } = await c.request('initialize', { rootUri: pathToFileURL(ws.dir).href, capabilities })
  return { ...c, capabilities: result.capabilities }
}

const codes = (diagnostics) => diagnostics.map((d) => d.code).sort()
const starts = (diagnostic) => diagnostic.relatedInformation.map((r) => r.location.range.start)

const APP = {
  compilerOptions: {
    target: 'ES2022',
    module: 'ESNext',
    moduleResolution: 'bundler',
    strict: true,
    noEmit: true,
    types: [],
    paths: { '@/*': ['./src/*'] },
  },
  include: ['src'],
}
const VITE = {
  'tsconfig.json': { files: [], references: [{ path: './tsconfig.app.json' }, { path: './tsconfig.node.json' }] },
  'tsconfig.app.json': APP,
  'tsconfig.node.json': { ...APP, include: ['vite.config.ts'] },
}

test('a file is checked with the referenced project that includes it', (t) => {
  const text = 'export const n: number = "x"\nexport async function f() {}\nf()\n'
  const ws = workspace(t, { ...VITE, 'src/main.ts': text, 'vite.config.ts': text })
  for (const name of ['src/main.ts', 'vite.config.ts', 'src/unsaved.ts']) {
    const found = diagnoseDocument(ws.uri(name), text, { roots: [ws.dir], analyzer: false })
    assert.deepEqual(codes(found), ['TS2322', 'no-floating-promises'], name)
  }
})

test('references are followed through cycles and broken projects', (t) => {
  const ws = workspace(t, {
    // Comments are allowed.
    'tsconfig.json': '{ "files": [], /* all */ "references": [{ "path": "./gone" }, { "path": "./broken" }, { "path": "./a" }] }',
    'broken/tsconfig.json': '{ "extends": 1, "include": ',
    'a/tsconfig.json': { files: [], references: [{ path: '..' }, { path: '../b/tsconfig.lib.json' }] },
    'b/tsconfig.base.json': { compilerOptions: { allowJs: true } },
    'b/tsconfig.lib.json': { extends: './tsconfig.base.json', include: ['../lib'], exclude: ['../lib/skip'], references: [{ path: '../a' }] },
    'own/tsconfig.json': { include: ['*.ts'], references: [{ path: '../a' }] },
    'plain/tsconfig.json': { include: ['src'] },
  })
  const find = (name) => new ProjectLocator().tsconfigFor(ws.at(name), ws.dir)
  assert.equal(find('lib/deep/x.ts'), ws.at('b/tsconfig.lib.json'))
  assert.equal(find('lib/x.js'), ws.at('b/tsconfig.lib.json'))
  // Nobody includes these, so it stays the nearest one.
  assert.equal(find('lib/skip/x.ts'), ws.at('tsconfig.json'))
  assert.equal(find('other.ts'), ws.at('tsconfig.json'))
  assert.equal(find('own/x.ts'), ws.at('own/tsconfig.json'))
  assert.equal(find('plain/x.ts'), ws.at('plain/tsconfig.json'))
  assert.equal(new ProjectLocator().tsconfigFor(join(tmpdir(), 'none/x.ts'), join(tmpdir(), 'none')), undefined)
})

test('the native checker is asked about the same project', {
  skip: process.platform === 'win32' && 'scripts are not executable',
}, async (t) => {
  const ws = workspace(t, { ...VITE, 'src/main.ts': 'export {}\n' })
  const script = ws.at('checker.cjs')
  writeFileSync(
    script,
    `#!${process.execPath}
const args = process.argv.slice(2)
const entry = { fileName: ${JSON.stringify(ws.at('src/main.ts'))}, line: 1, column: 1, code: 1, message: args[args.indexOf('-p') + 1] }
process.stdout.write(JSON.stringify(args[0] === 'check' ? [entry] : []), () => process.exit(args[0] === 'check' ? 1 : 0))
`,
  )
  chmodSync(script, 0o755)
  const before = process.env.PULSEC_CHECK_C_BIN
  process.env.PULSEC_CHECK_C_BIN = script
  t.after(() => {
    if (before === undefined) delete process.env.PULSEC_CHECK_C_BIN
    else process.env.PULSEC_CHECK_C_BIN = before
  })
  const engine = createDiagnosticsEngine({ roots: [ws.dir], analyzer: false })
  const result = await engine.nativeSource(new TextDocument(ws.uri('src/main.ts'), 1, 'export {}\n'))
  assert.deepEqual(result?.diagnostics.map((d) => d.message), [ws.at('tsconfig.app.json')])
})

test('solution aliases work without the TypeScript JS API', (t) => {
  const source = 'import "@b"\n'
  const ws = workspace(t, {
    'tsconfig.json': '{ /* solution */ "files": [], "references": [{"path":"./other.json"},{"path":"./app.json"},], }',
    'other.json': { include: ['tools'], compilerOptions: { paths: { '@b': ['./wrong.ts'] } } },
    'app.json': { include: ['src/**/*.ts'], compilerOptions: { paths: { '@b': ['./src/b.ts'] } } },
    'src/a.ts': source,
    'src/b.ts': 'import "./a"\n',
  })
  const before = process.env.PULSEC_TS_PATH
  process.env.PULSEC_TS_PATH = ws.at('missing.cjs')
  t.after(() => {
    if (before === undefined) delete process.env.PULSEC_TS_PATH
    else process.env.PULSEC_TS_PATH = before
  })
  assert.equal(new ProjectLocator().tsconfigFor(ws.at('src/a.ts'), ws.dir), ws.at('app.json'))
  for (const tsconfig of [undefined, ws.at('tsconfig.json')]) {
    const found = diagnoseDocument(ws.uri('src/a.ts'), source, { roots: [ws.dir], check: false, lint: false, tsconfig })
    assert.ok(codes(found).includes('pulsec/no-circular-dependency'))
  }
})

test('exports that are only imported through aliases are used', (t) => {
  const util = 'import { page } from "@/page"\nexport const a = 1\nexport const b = () => page\nexport const lonely = 2\n'
  const page = 'import { b } from "@/util"\nexport const page = () => b\n'
  const files = (prefix) => ({
    [prefix + 'src/util.ts']: util,
    [prefix + 'src/page.ts']: page,
    [prefix + 'src/main.ts']: 'import { a } from "./util"\na\n',
  })
  const check = (ws, prefix) => {
    const found = diagnoseDocument(ws.uri(prefix + 'src/util.ts'), util, { roots: [ws.dir], check: false, lint: false })
    assert.deepEqual(codes(found), ['pulsec/no-circular-dependency', 'pulsec/no-unused-export'], prefix)
    assert.match(found.find((d) => d.code === 'pulsec/no-unused-export')!.message, /'lonely'/)
  }
  check(workspace(t, { ...VITE, ...files('') }), '')
  // The same alias means something else in each package, and the root has no tsconfig.
  const monorepo = workspace(t, {
    'one/tsconfig.json': APP,
    ...files('one/'),
    'two/tsconfig.json': { files: [], references: [{ path: './tsconfig.app.json' }] },
    'two/tsconfig.app.json': APP,
    ...files('two/'),
  })
  check(monorepo, 'one/')
  check(monorepo, 'two/')
})

test('aliases follow edits and changed configurations', async (t) => {
  const ws = workspace(t, {
    ...VITE,
    'src/util.ts': 'export const a = 1\nexport const b = 2\n',
    'src/main.ts': 'import { a } from "./util"\na\n',
    'src/page.ts': '',
  })
  const c = await start(t, ws, { check: false, lint: false })
  const uri = ws.uri('src/util.ts')
  const pull = async () => codes((await c.request('textDocument/diagnostic', { textDocument: { uri } })).result.items)
  c.open(uri, 'export const a = 1\nexport const b = 2\n')
  c.open(ws.uri('src/page.ts'), '')
  assert.deepEqual(await pull(), ['pulsec/no-unused-export'])
  c.change(ws.uri('src/page.ts'), 2, [{ text: 'import { b } from "@/util"\nb\n' }])
  assert.deepEqual(await pull(), [])
  writeFileSync(ws.at('tsconfig.app.json'), JSON.stringify({ ...APP, compilerOptions: { ...APP.compilerOptions, paths: {} } }))
  c.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: ws.uri('tsconfig.app.json'), type: 2 }] })
  assert.deepEqual(await pull(), ['pulsec/no-unused-export'])
})

for (const relation of ['extends', 'references', 'missing extends']) {
  test(`aliases follow watched changes to base.json via ${relation}`, async (t) => {
    const page = 'import { b } from "@/util"\nexport const a = () => b\n'
    const ws = workspace(t, {
      'tsconfig.json': relation === 'missing extends' ? { extends: './base' } : relation === 'extends' ? { extends: './base.json' } : { files: [], references: [{ path: './base.json' }] },
      ...(relation === 'missing extends' ? {} : { 'base.json': APP }),
      'src/page.ts': page,
      'src/util.ts': 'import { a } from "./page"\nexport const b = () => a\n',
    })
    const c = await start(t, ws, { check: false, lint: false })
    const uri = ws.uri('src/page.ts')
    c.open(uri, page)
    const hasCycle = async () => codes((await c.request('textDocument/diagnostic', { textDocument: { uri } })).result.items).includes('pulsec/no-circular-dependency')
    if (relation === 'missing extends') {
      assert.equal(await hasCycle(), false)
      writeFileSync(ws.at('base.json'), JSON.stringify(APP))
      c.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: ws.uri('base.json'), type: 1 }] })
    }
    assert.equal(await hasCycle(), true)
    writeFileSync(ws.at('base.json'), JSON.stringify({ ...APP, compilerOptions: { ...APP.compilerOptions, paths: {} } }))
    c.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: ws.uri('base.json'), type: 2 }] })
    assert.equal(await hasCycle(), false)
  })
}

test('clients that cannot be asked to pull again are pushed to', async (t) => {
  const a = 'import { b } from "./b"\nexport const a = () => b\n'
  const files = { 'a.ts': a, 'b.ts': 'export const b = 1\n' }
  const diagnostic = { dynamicRegistration: false }
  for (const workspaceCapabilities of [undefined, {}, { diagnostics: {} }, { diagnostics: { refreshSupport: false } }]) {
    const ws = workspace(t, files)
    const c = await start(t, ws, { check: false, lint: false }, { textDocument: { diagnostic }, workspace: workspaceCapabilities })
    assert.equal(c.capabilities.diagnosticProvider, undefined)
    c.open(ws.uri('a.ts'), a)
    c.open(ws.uri('b.ts'), files['b.ts'])
    await c.published(ws.uri('a.ts'), (list) => !list.length)
    const from = c.messages.length
    c.change(ws.uri('b.ts'), 2, [{ text: 'import { a } from "./a"\nexport const b = () => a\n' }])
    for (const name of ['a.ts', 'b.ts']) {
      await c.published(ws.uri(name), (list) => codes(list).includes('pulsec/no-circular-dependency'), from)
    }
    assert.ok(!c.messages.some((m) => m.method === 'workspace/diagnostic/refresh'))
  }
  const ws = workspace(t, files)
  const c = await start(t, ws, {}, { textDocument: { diagnostic }, workspace: { diagnostics: { refreshSupport: true } } })
  assert.deepEqual(c.capabilities.diagnosticProvider, { interFileDependencies: true, workspaceDiagnostics: false })
})

test('a lost change stops diagnostics and fixes until the whole text is known', async (t) => {
  const text = 'debugger\nexport const keep = 1\n'
  const start0 = { line: 0, character: 0 }
  const insert = { range: { start: start0, end: start0 }, text: '\n' }
  const inverted = { range: { start: { line: 1, character: 0 }, end: start0 }, text: '' }
  const lost = {
    'the same version': [1, [insert]],
    'an older version': [0, [insert]],
    'no version': [undefined, [insert]],
    'a malformed change': [2, [insert, inverted]],
    'no list of changes': [2, { text }],
  }
  for (const [name, [version, changes]] of Object.entries(lost)) {
    const ws = workspace(t, { 'a.ts': text })
    const c = await start(t, ws, { check: false, analyzer: false })
    const uri = ws.uri('a.ts')
    const pull = async () => codes((await c.request('textDocument/diagnostic', { textDocument: { uri } })).result.items)
    const actions = async () =>
      (
        await c.request('textDocument/codeAction', {
          textDocument: { uri },
          range: { start: start0, end: { line: 9, character: 0 } },
          context: { diagnostics: [] },
        })
      ).result
    const isEmpty = async () => {
      assert.deepEqual(await pull(), [], name)
      assert.deepEqual(await actions(), [], name)
    }
    c.open(uri, text)
    await c.published(uri, (list) => list.length === 1)
    assert.equal((await actions()).length, 2)
    const from = c.messages.length
    c.change(uri, version, changes)
    assert.equal((await c.published(uri, (list) => !list.length, from)).params.version, undefined, name)
    await isEmpty()
    // Valid changes, a save and a reset of everything do not tell what was lost.
    c.change(uri, 3, [insert])
    c.change(uri, 3, [insert])
    await isEmpty()
    c.notify('textDocument/didSave', { textDocument: { uri }, text })
    c.notify('workspace/didChangeConfiguration', { settings: {} })
    await isEmpty()
    assert.equal(c.messages.filter((m) => m.method === 'window/logMessage').length, 1, name)
    // Changes after the whole text refer to it.
    c.change(uri, 4, [{ text }, insert])
    assert.deepEqual(await pull(), ['no-debugger'], name)
    const [, all] = await actions()
    assert.deepEqual(all.edit.changes[uri], [
      { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 8 } }, newText: ';' },
    ])
    c.change(uri, 4, [insert])
    await isEmpty()
    assert.equal(c.messages.filter((m) => m.method === 'window/logMessage').length, 2, name)
    c.open(uri, text, 1)
    assert.deepEqual(await pull(), ['no-debugger'], name)
  }
})

test('an outdated batch without changes loses nothing', async (t) => {
  const ws = workspace(t, { 'a.ts': '' })
  const c = await start(t, ws, { check: false, analyzer: false })
  const uri = ws.uri('a.ts')
  c.open(uri, 'debugger\n')
  c.change(uri, 1, [])
  const { result } = await c.request('textDocument/diagnostic', { textDocument: { uri } })
  assert.deepEqual(codes(result.items), ['no-debugger'])
})

test('related locations are those of the editor buffer', (t) => {
  const shape = '// 😀\nexport interface Shape {\n  size: number\n}\n'
  const main = 'import type { Shape } from "./shape"\nexport const s: Shape = {}\n'
  const ws = workspace(t, {
    'tsconfig.json': { compilerOptions: { strict: true, noEmit: true, types: [] }, include: ['*.ts'] },
    'shape.ts': shape,
    'main.ts': main,
  })
  const related = (buffer?: string) => {
    const engine = createDiagnosticsEngine({ roots: [ws.dir], lint: false, analyzer: false })
    if (buffer !== undefined) engine.setOverlay(ws.at('shape.ts'), buffer)
    const [found] = engine.source(new TextDocument(ws.uri('main.ts'), 0, main)).diagnostics
    assert.equal(found.code, 'TS2741')
    return found.relatedInformation && starts(found)
  }
  assert.deepEqual(related(), [{ line: 2, character: 2 }])
  assert.deepEqual(related(shape), [{ line: 2, character: 2 }])
  assert.deepEqual(related('// 1\n// 2\n// 3\n' + shape), [{ line: 5, character: 2 }])
  assert.deepEqual(related(shape + '// after\n'), [{ line: 2, character: 2 }])
  // The declaration itself was edited, so there is nothing to point to.
  assert.equal(related(shape.replace('size', 'length')), undefined)
  // Editors do not count a byte order mark.
  writeFileSync(ws.at('shape.ts'), '\uFEFF' + shape.slice(6))
  assert.deepEqual(related(), [{ line: 1, character: 2 }])
})

test('ranges carry over to a buffer outside of what was edited', () => {
  const at = (saved, buffer, start, end) => rangeInBuffer(saved, buffer, start, end)
  const line0 = (start, end) => ({ start: { line: 0, character: start }, end: { line: 0, character: end } })
  assert.deepEqual(at('abcdef', 'abcdef', 2, 4), line0(2, 4))
  assert.deepEqual(at('abcdef', 'abXdef', 0, 2), line0(0, 2))
  assert.deepEqual(at('abcdef', 'abXYdef', 3, 6), line0(4, 7))
  assert.equal(at('abcdef', 'abXdef', 1, 3), undefined)
  assert.equal(at('abcdef', 'abXdef', 2, 4), undefined)
  assert.equal(at('abc', '', 0, 1), undefined)
  // The common start and the common end must not overlap.
  assert.equal(at('aaa', 'aa', 1, 3), undefined)
})

/** A server process whose pipes stay open. */
function serve(t, ...args) {
  const child = spawn(process.execPath, [bin, ...args])
  t.after(() => child.kill('SIGKILL'))
  child.stderr.resume()
  return { exited: once(child, 'exit'), child, ...connect((frame) => child.stdin.write(frame), child.stdout) }
}

test('the server ends with the process that started it', async (t) => {
  await Promise.all(
    ['argument', 'initialize'].map(async (way) => {
      const editor = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
      t.after(() => editor.kill('SIGKILL'))
      await once(editor, 'spawn')
      const s = serve(t, '--stdio', ...(way === 'argument' ? [`--clientProcessId=${editor.pid}`] : []))
      const { result } = await s.request('initialize', {
        processId: way === 'initialize' ? editor.pid : null,
        capabilities: {},
      })
      assert.ok(result)
      const gone = once(editor, 'exit')
      editor.kill('SIGKILL')
      await gone
      assert.deepEqual(await s.exited, [1, null], way)
    }),
  )
})

test('an unknown process id in initialize is not a reason to stop', async (t) => {
  // An id from another container. This one belonged to a process that has ended.
  const { pid } = spawnSync(process.execPath, ['-e', ''])
  const s = serve(t, `--clientProcessId=${process.pid}`)
  await s.request('initialize', { processId: pid, capabilities: {} })
  await new Promise((settle) => setTimeout(settle, 4000))
  assert.equal((await s.request('shutdown')).result, null)
  s.notify('exit')
  assert.deepEqual(await s.exited, [0, null])
})

test('malformed process ids are usage errors', () => {
  for (const pid of ['0', '-1', 'x', '', '1.5', '99999999999999999999']) {
    const result = spawnSync(process.execPath, [bin, `--clientProcessId=${pid}`], { encoding: 'utf8', input: '' })
    assert.equal(result.status, 2, pid)
    assert.match(result.stderr, /--clientProcessId expects a process id/)
  }
})

test('an unusable lint configuration is an error at the start', (t) => {
  const configs = {
    'export const rules = []\n': /no default export/,
    'export default null\n': /must be an object/,
    'export default [{ rules: {} }]\n': /must be an object/,
    "export default { rules: { 'no-debugger': 'error' } }\n": /`rules` must be an array/,
    "export default { rules: ['no-debugger'] }\n": /rules\[0\]: it must be a rule object/,
    'throw null\n': /--config: null/,
  }
  for (const [source, message] of Object.entries(configs)) {
    const ws = workspace(t, { 'lint.mjs': source })
    const result = spawnSync(process.execPath, [bin, '--no-check', '--config', ws.at('lint.mjs')], { encoding: 'utf8', input: '' })
    assert.equal(result.status, 2, source)
    assert.match(result.stderr, message)
    assert.doesNotMatch(result.stderr, /\n\s+at /)
  }
})

test('the shape of a lint configuration', () => {
  const create = () => ({})
  const match = { node: 'DebuggerStatement' }
  for (const good of [
    {},
    { tsconfig: 'x.json', rules: [] },
    { rules: [{ name: 'a', create }, { name: 'b', typed: false, create }, { name: 'c', match, message: 'm', fix: () => ';' }] },
  ]) {
    assert.equal(lintConfigProblem(good), undefined)
  }
  for (const bad of [
    { tsconfig: 1 },
    { rules: null },
    ...[null, { create }, { name: '', create }, { name: 'a' }, { name: 'a', create: 1 }, { name: 'a', typed: 'no', create },
      { name: 'a', match: {}, message: 'm' }, { name: 'a', match }, { name: 'a', match, message: 'm', fix: ';' }].map((rule) => ({ rules: [rule] })),
  ]) {
    assert.equal(typeof lintConfigProblem(bad), 'string', JSON.stringify(bad))
  }
})

test('rules that are passed in a wrong shape are logged and do not end the server', async (t) => {
  const text = 'export const n: number = "x"\n'
  const ws = workspace(t, { 'tsconfig.json': { include: ['*.ts'] }, 'a.ts': text })
  for (const rules of [{ 'no-debugger': 'error' }, [null]]) {
    for (const check of [true, false]) {
      const c = await start(t, ws, { native: true, check, analyzer: false, lintOptions: { rules } })
      c.open(ws.uri('a.ts'), text)
      const { params } = await c.published(ws.uri('a.ts'), () => true)
      assert.deepEqual(codes(params.diagnostics), check ? ['TS2322'] : [])
      assert.ok(c.messages.some((m) => m.method === 'window/logMessage' && /pulsec-lint/.test(m.params.message)))
    }
  }
})

test('#44 the owning parent keeps its paths when a reference also includes the importer', (t) => {
  const source = 'import "@b"\n'
  const ws = workspace(t, {
    'tsconfig.json': { include: ['src'], references: [{ path: './child.json' }], compilerOptions: { paths: { '@b': ['./src/b.ts'] } } },
    'child.json': { include: ['src'], compilerOptions: { paths: { '@b': ['./stub.ts'] } } },
    'src/a.ts': source,
    'src/b.ts': 'import "./a"\n',
    'stub.ts': 'export {}',
  })
  assert.equal(new ProjectLocator().tsconfigFor(ws.at('src/a.ts'), ws.dir), ws.at('tsconfig.json'))
  const found = diagnoseDocument(ws.uri('src/a.ts'), source, { roots: [ws.dir], check: false, lint: false })
  assert.ok(codes(found).includes('pulsec/no-circular-dependency'))
})

test('#45 without the compiler a wildcard exclusion applies to the entire matching directory', (t) => {
  const ws = workspace(t, {
    'tsconfig.json': { files: [], references: [{ path: './first.json' }, { path: './second.json' }] },
    'first.json': { include: ['src'], exclude: ['src/generated*'] },
    'second.json': { include: ['src'] },
  })
  const before = process.env.PULSEC_TS_PATH
  process.env.PULSEC_TS_PATH = ws.at('missing.cjs')
  t.after(() => {
    if (before === undefined) delete process.env.PULSEC_TS_PATH
    else process.env.PULSEC_TS_PATH = before
  })
  const locator = new ProjectLocator()
  assert.equal(locator.tsconfigFor(ws.at('src/generated/a.ts'), ws.dir), ws.at('second.json'))
  assert.equal(locator.tsconfigFor(ws.at('src/generated2/sub/a.ts'), ws.dir), ws.at('second.json'))
  assert.equal(locator.tsconfigFor(ws.at('src/regular/a.ts'), ws.dir), ws.at('first.json'))
})

const pullClient = { textDocument: { diagnostic: {} }, workspace: { diagnostics: { refreshSupport: true } } }

test('opening an importer refreshes pull diagnostics for an existing buffer', async (t) => {
  const util = 'export const a = 1\nexport const b = 2\n'
  const ws = workspace(t, {
    ...VITE,
    'src/util.ts': util,
    'src/main.ts': 'import { a } from "./util"\na\n',
    'src/page.ts': '',
  })
  const c = await start(t, ws, { check: false, lint: false }, pullClient)
  const uri = ws.uri('src/util.ts')
  const pull = async () => codes((await c.request('textDocument/diagnostic', { textDocument: { uri } })).result.items)
  c.open(uri, util)
  assert.deepEqual(await pull(), ['pulsec/no-unused-export'])
  const from = c.messages.length
  c.open(ws.uri('src/page.ts'), 'import { b } from "./util"\nb\n')
  assert.deepEqual(await pull(), [])
  assert.ok(c.messages.slice(from).some((m) => m.method === 'workspace/diagnostic/refresh'))
})

test('cached related locations follow another buffer through edits and close', async (t) => {
  const shape = 'export interface Shape {\n  size: number\n}\n'
  const main = 'import type { Shape } from "./shape"\nexport const s: Shape = {}\n'
  const ws = workspace(t, {
    'tsconfig.json': { compilerOptions: { strict: true, noEmit: true, types: [] }, include: ['*.ts'] },
    'shape.ts': shape, 'main.ts': main,
  })
  const c = await start(t, ws, { lint: false, analyzer: false }, pullClient)
  const uri = ws.uri('main.ts')
  const target = ws.uri('shape.ts')
  const pull = async () => (await c.request('textDocument/diagnostic', { textDocument: { uri } })).result.items.find((d) => d.code === 'TS2741')
  c.open(uri, main)
  c.open(target, shape)
  assert.equal(starts(await pull())[0].line, 1)
  c.change(target, 2, [{ text: '\n' + shape }])
  assert.equal(starts(await pull())[0].line, 2)
  c.change(target, 3, [{ text: shape.replace('size', 'length') }])
  assert.equal((await pull()).relatedInformation, undefined)
  c.notify('textDocument/didClose', { textDocument: { uri: target } })
  assert.equal(starts(await pull())[0].line, 1)
})

test('related paths and overlay removal use the same normalized key', (t) => {
  const shape = 'export interface Shape { size: number }'
  const main = 'import type { Shape } from "./Shape"; const s: Shape = {}'
  const ws = workspace(t, { 'Shape.ts': shape, 'main.ts': main, 'tsconfig.json': { compilerOptions: { types: [] } } })
  const engine = createDiagnosticsEngine({ roots: [ws.dir], lint: false, analyzer: false })
  const path = ws.at('Shape.ts')
  const alias = process.platform === 'win32' ? path.toLowerCase().replaceAll('\\', '/') : path.replaceAll('/', '\\')
  const source = () => engine.source(new TextDocument(ws.uri('main.ts'), 0, main))
  engine.setOverlay(alias, '// extra\n' + shape)
  const result = source()
  assert.equal(starts(result.diagnostics[0])[0].line, 1)
  assert.ok(dependsOnOverlay(result, path))
  engine.removeOverlay(path)
  assert.equal(starts(source().diagnostics[0])[0].line, 0)
  assert.equal(pathKey('C:\\work\\a.ts', 'win32'), pathKey('c:/work/a.ts', 'win32'))
})

test('first mixed-case overlay supplies analyzer diagnostics until closed', t => {
  const ws = workspace(t, { 'Main.ts': '', 'dep.ts': 'export const x = 1' })
  const engine = createDiagnosticsEngine({ roots: [ws.dir], lint: false })
  const text = 'import {x} from "./dep";'
  engine.setOverlay(ws.at('Main.ts'), text)
  const unused = () => engine.modules(new TextDocument(ws.uri('Main.ts'), 0, text)).some(d => d.code === 'pulsec/no-unused-import')
  assert.ok(unused())
  engine.removeOverlay(ws.at(process.platform === 'win32' ? 'main.ts' : 'Main.ts'))
  assert.ok(!unused())
})
