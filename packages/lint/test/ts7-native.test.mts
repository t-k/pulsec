import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { lintFiles, lintText, noDebugger } from '../dist/engine.mjs'
import { scanDebuggerStatements } from '../dist/native-lint.mjs'
import { resolveNativeCheckCBin } from '@pulsec/check/runtime'
import { applyFixes } from '../dist/fix.mjs'

const cli = resolve(import.meta.dirname, '../dist/bin/pulsec-lint.mjs')
const enginePath = resolve(import.meta.dirname, '../dist/engine.mjs')
const projectPath = resolve(import.meta.dirname, '../dist/project.mjs')
const nativeCheckBin = resolve(import.meta.dirname, '../../check/build/pulsec-check-c')
const hasNativeBin = existsSync(nativeCheckBin)
const hasBundledParser = !!resolveNativeCheckCBin({ env: {} })

function makeFakeTs7Project(t, files = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'pulsec-lint-ts7-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const ts7Dir = join(tmp, 'node_modules', 'typescript')
  mkdirSync(join(ts7Dir, 'lib'), { recursive: true })
  writeFileSync(
    join(ts7Dir, 'package.json'),
    JSON.stringify({ name: 'typescript', version: '7.0.2', main: 'index.js' }),
  )
  writeFileSync(join(ts7Dir, 'index.js'), 'module.exports = { version: "7.0.2" };\n')
  mkdirSync(join(tmp, 'src'), { recursive: true })
  writeFileSync(
    join(tmp, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true, noEmit: true, types: [] },
      include: ['src'],
    }),
  )
  for (const [rel, content] of Object.entries(files)) {
    const full = join(tmp, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  return tmp
}

test('scanDebuggerStatements handles comments, strings, templates, regexes, property names, BOM and UTF-16 offsets', () => {
  const ignored = [
    '// debugger;',
    '/* debugger; */',
    'const s1 = "debugger";',
    "const s2 = 'debugger';",
    'const s3 = `debugger`;',
    'const r = /debugger/;',
    'const o = { debugger: 1 };',
    'const m = { debugger() {} };',
    'const x = o.debugger + o?.debugger;',
    'const debuggerMode = 1;',
  ].join('\n')
  assert.deepEqual(scanDebuggerStatements('a.ts', ignored), [])

  const bom = '\ufeffif (true) debugger;'
  const bomDiags = scanDebuggerStatements('bom.ts', bom)
  assert.equal(bomDiags.length, 1)
  assert.equal(bomDiags[0].start, 11)
  assert.equal(bomDiags[0].line, 1)
  assert.equal(bomDiags[0].column, 12)
  assert.equal(applyFixes(bom, bomDiags), '\ufeffif (true) ;')

  const shebang = '\ufeff#!/usr/bin/env node\ndebugger;'
  const shDiags = scanDebuggerStatements('sh.ts', shebang)
  assert.equal(shDiags.length, 1)
  assert.equal(shDiags[0].line, 2)
  assert.equal(shDiags[0].column, 1)
  assert.equal(shDiags[0].start, shebang.indexOf('debugger'))

  const emoji = '"😀";debugger;debugger'
  const emojiDiags = scanDebuggerStatements('e.ts', emoji)
  assert.deepEqual(
    emojiDiags.map((d) => d.start),
    [5, 14],
  )
  assert.equal(applyFixes(emoji, emojiDiags), '"😀";;;')

  const tmpl = 'const t = `before ${(() => { debugger; })()} debugger`;'
  const tmplDiags = scanDebuggerStatements('t.ts', tmpl)
  assert.equal(tmplDiags.length, 1)
  assert.equal(tmplDiags[0].start, tmpl.indexOf('debugger;'))
})

test('TS 7.x project: pulsec-lint uses pulsec-check-c for built-in rules with --tsconfig and filters target files', { skip: !hasNativeBin ? 'pulsec-check-c binary not built' : false }, (t) => {
  const cwd = makeFakeTs7Project(t, {
    'src/bad.ts': 'debugger;\nPromise.resolve(1);\n',
    'src/clean.ts': 'export const ok: number = 1;\n',
  })

  // Both rules via pulsec-check-c
  const all = spawnSync(process.execPath, [cli, '--tsconfig', 'tsconfig.json', '--json', 'src'], {
    cwd,
    encoding: 'utf8',
  })
  assert.equal(all.status, 1, all.stderr)
  const allDiags = JSON.parse(all.stdout)
  assert.deepEqual(
    allDiags.map((d) => d.ruleId).sort(),
    ['no-debugger', 'no-floating-promises'],
  )
  assert.ok(allDiags.every((d) => d.fileName.endsWith('src/bad.ts')))

  // --syntax with --tsconfig passes --rule no-debugger to pulsec-check-c
  const syn = spawnSync(process.execPath, [cli, '--tsconfig', 'tsconfig.json', '--syntax', '--json', 'src'], {
    cwd,
    encoding: 'utf8',
  })
  assert.equal(syn.status, 1, syn.stderr)
  const synDiags = JSON.parse(syn.stdout)
  assert.deepEqual(
    synDiags.map((d) => d.ruleId),
    ['no-debugger'],
  )

  // Targeting only clean file filters out diagnostics from src/bad.ts
  const clean = spawnSync(process.execPath, [cli, '--tsconfig', 'tsconfig.json', '--json', 'src/clean.ts'], {
    cwd,
    encoding: 'utf8',
  })
  assert.equal(clean.status, 0, clean.stderr)
  assert.deepEqual(JSON.parse(clean.stdout), [])
})

test('TS 7.x project: syntax-only mode and --fix work with the standalone parser', { skip: !hasNativeBin }, (t) => {
  const cwd = makeFakeTs7Project(t, {
    'src/a.ts': '\ufeffconst x = 1;\ndebugger;\n',
  })
  const env = { ...process.env, PULSEC_LINT_NO_NATIVE: '1' }

  const syn = spawnSync(process.execPath, [cli, '--syntax', '--json', 'src'], { cwd, env, encoding: 'utf8' })
  assert.equal(syn.status, 1, syn.stderr)
  const diags = JSON.parse(syn.stdout)
  assert.equal(diags.length, 1)
  assert.equal(diags[0].ruleId, 'no-debugger')
  assert.equal(diags[0].line, 2)
  assert.equal(diags[0].column, 1)

  // --syntaxがなければ、型を使う既定のルールを黙って外さずに失敗する
  const noTsconfig = spawnSync(process.execPath, [cli, '--json', 'src'], { cwd, env, encoding: 'utf8' })
  assert.equal(noTsconfig.status, 2, noTsconfig.stderr)
  assert.equal(noTsconfig.stdout, '')
  assert.match(noTsconfig.stderr, /--syntax/)

  // --syntax --fix edits file in place without TS 6
  const fixed = spawnSync(process.execPath, [cli, '--syntax', '--fix', 'src'], { cwd, env, encoding: 'utf8' })
  assert.equal(fixed.status, 0, fixed.stderr)
  assert.equal(readFileSync(join(cwd, 'src/a.ts'), 'utf8'), '\ufeffconst x = 1;\n;\n')
})

test('TS 7.x project: declined (exit 2) or absent PULSEC_CHECK_C_BIN falls through cleanly', (t) => {
  const cwd = makeFakeTs7Project(t, {
    'src/a.ts': 'debugger;\nPromise.resolve(1);\n',
  })
  const fakeDecline = join(cwd, 'fake-decline.sh')
  writeFileSync(fakeDecline, '#!/bin/sh\nexit 2\n')
  chmodSync(fakeDecline, 0o755)

  // Exit 2 on type-aware --tsconfig falls through to JS engine -> structured TS 7 error
  const declinedTyped = spawnSync(process.execPath, [cli, '--tsconfig', 'tsconfig.json', 'src'], {
    cwd,
    env: { ...process.env, PULSEC_CHECK_C_BIN: fakeDecline },
    encoding: 'utf8',
  })
  assert.equal(declinedTyped.status, 2)
  assert.match(declinedTyped.stderr, /TypeScript 5\.9\.3-6\.x is required; found 7\.0\.2/)
  assert.match(declinedTyped.stderr, /pulsec-check-c/)

  // Syntax-only lint can still use the bundled parser after exit 2.
  const declinedSyntax = spawnSync(
    process.execPath,
    [cli, '--tsconfig', 'tsconfig.json', '--syntax', '--json', 'src'],
    {
      cwd,
      env: { ...process.env, PULSEC_CHECK_C_BIN: fakeDecline },
      encoding: 'utf8',
    },
  )
  assert.equal(declinedSyntax.status, hasBundledParser ? 1 : 2, declinedSyntax.stderr)
  if (hasBundledParser) assert.deepEqual(JSON.parse(declinedSyntax.stdout).map(d => d.ruleId), ['no-debugger'])
  else assert.match(declinedSyntax.stderr, /pulsec-check-c.*debugger/)

  // Absent binary falls through identically
  const missingBin = spawnSync(process.execPath, [cli, '--tsconfig', 'tsconfig.json', 'src'], {
    cwd,
    env: { ...process.env, PULSEC_CHECK_C_BIN: join(cwd, 'does-not-exist') },
    encoding: 'utf8',
  })
  assert.equal(missingBin.status, 2)
  assert.match(missingBin.stderr, /TypeScript 5\.9\.3-6\.x is required; found 7\.0\.2/)
})

test('TS 7.x project: programmatic lintText, lintFiles, and createProject work without TS 6', { skip: !hasNativeBin }, (t) => {
  const cwd = makeFakeTs7Project(t, {
    'src/a.ts': 'debugger;\nPromise.resolve(1);\n',
  })
  const script = `
    import assert from 'node:assert/strict';
    import { lintText, lintFiles, noDebugger } from ${JSON.stringify(pathToFileURL(enginePath).href)};
    import { createProject } from ${JSON.stringify(pathToFileURL(projectPath).href)};

    const t = lintText('debugger;', { rules: [noDebugger] });
    assert.equal(t.length, 1);
    assert.equal(t[0].ruleId, 'no-debugger');

    const syn = lintFiles(['src/a.ts'], { rules: [noDebugger] });
    assert.equal(syn.length, 1);
    assert.equal(syn[0].ruleId, 'no-debugger');

    if (${JSON.stringify(hasNativeBin)}) {
      const proj = createProject({ tsconfig: 'tsconfig.json' });
      const typed = proj.lint(['src/a.ts']);
      assert.deepEqual(typed.map((d) => d.ruleId).sort(), ['no-debugger', 'no-floating-promises']);
    }
    console.log('OK');
  `
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd,
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout.trim(), 'OK')
})

test('TS 7.x project: --fix rewrites the reported debugger statements and nothing else', { skip: !hasNativeBin ? 'pulsec-check-c binary not built' : false }, (t) => {
  const members = [
    'export class C { debugger = 1; }',
    'export class D { static debugger = 1; "😀" = 2 }',
    'export class E { debugger: number = 1; debugger2 = 3 }',
    'export class F { debugger?: number; }',
    'export class G { debugger; }',
    'export const o = { debugger: 1 };',
  ]
  const statements = '/* 😀 */ debugger; if (o) { debugger }\n'
  const cwd = makeFakeTs7Project(t, {
    'src/a.ts': '\ufeff' + members.join('\n') + '\n' + statements,
    'src/clean.ts': 'export class C { debugger = 1; }\n',
  })
  const result = spawnSync(process.execPath, [cli, '--tsconfig', 'tsconfig.json', '--rule', 'no-debugger,no-floating-promises', '--fix', 'src'], { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(readFileSync(join(cwd, 'src/a.ts'), 'utf8'), '\ufeff' + members.join('\n') + '\n/* 😀 */ ; if (o) { ; }\n')
  assert.equal(readFileSync(join(cwd, 'src/clean.ts'), 'utf8'), 'export class C { debugger = 1; }\n')
})

test('scanDebuggerStatements leaves members named debugger alone', () => {
  for (const text of ['class C { debugger = 1; }', 'class C { static debugger = 1 }', 'class C { debugger?: number }', 'class C { debugger: number }', 'class C { debugger() {} }'])
    assert.deepEqual(scanDebuggerStatements('a.ts', text), [], text)
  for (const text of ['debugger', 'debugger;', 'debugger\n!x', 'if (x) debugger\nelse y()']) assert.equal(scanDebuggerStatements('a.ts', text).length, 1, text)
})

test('an invalid compiler override requires a working standalone parser', (t) => {
  const cwd = makeFakeTs7Project(t, { 'src/a.ts': 'debugger;' })
  const previous = { ...process.env }
  t.after(() => {
    for (const key of ['PULSEC_TS_PATH', 'PULSEC_CHECK_C_BIN', 'TMPDIR']) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  })
  process.env.TMPDIR = cwd
  process.env.PULSEC_TS_PATH = join(cwd, 'missing-ts')
  process.env.PULSEC_CHECK_C_BIN = join(cwd, 'missing-bin')
  const unavailable = /TypeScript.*pulsec-check-c.*debugger/s
  assert.throws(() => scanDebuggerStatements('a.ts', 'debugger;'), unavailable)
  process.env.PULSEC_TS_PATH = join(cwd, 'node_modules/typescript')
  assert.throws(() => lintText('debugger;', { rules: [noDebugger] }), unavailable)
  assert.throws(() => lintFiles([join(cwd, 'src/a.ts')], { rules: [noDebugger] }), unavailable)
  assert.deepEqual(lintText('const x = 1;', { rules: [noDebugger] }), [])
  const broken = join(cwd, 'broken')
  writeFileSync(broken, '#!/bin/sh\necho invalid-json\n', { mode: 0o755 })
  process.env.PULSEC_CHECK_C_BIN = broken
  assert.throws(() => scanDebuggerStatements('a.ts', 'debugger;'), unavailable)
  const decline = join(cwd, 'decline')
  writeFileSync(decline, '#!/bin/sh\nexit 2\n', { mode: 0o755 })
  process.env.PULSEC_CHECK_C_BIN = decline
  if (hasBundledParser) assert.deepEqual(scanDebuggerStatements('a.ts', 'debugger;').map(d => d.fix), [{ start: 0, end: 9, text: ';' }])
  else assert.throws(() => scanDebuggerStatements('a.ts', 'debugger;'), unavailable)
  assert.deepEqual(readdirSync(cwd).filter(name => name.startsWith('pulsec-debugger-')), [])
  if (!hasNativeBin) return
  process.env.PULSEC_CHECK_C_BIN = nativeCheckBin
  const text = '\ufeff"😀";debugger /* comment */;\r\nif (ok) debugger; else debugger;'
  const found = scanDebuggerStatements('a.ts', text)
  assert.deepEqual(found.map(d => [d.line, d.column, d.start]), [[1, 7, 6], [2, 9, text.indexOf('debugger;', 7)], [2, 24, text.lastIndexOf('debugger')]])
  assert.equal(applyFixes(text, found), '\ufeff"😀";;\r\nif (ok) ; else ;')
  const script = '\ufeff#!/usr/bin/env node\ndebugger;'
  assert.equal(scanDebuggerStatements('a.mjs', script)[0].start, script.indexOf('debugger'))
  assert.deepEqual(scanDebuggerStatements('a.ts', 'const x = ; debugger;').map(d => [d.ruleId, d.start, d.fix]), [['no-debugger', 12, undefined]])
  assert.deepEqual(readdirSync(cwd).filter(name => name.startsWith('pulsec-debugger-')), [])
})
