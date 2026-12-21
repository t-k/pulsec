import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  lintText,
  lintFiles,
  noDebugger,
  noFloatingPromises,
  defineRule,
  applyFixes,
  RuleTester,
} from '../dist/engine.mjs'

const rows = readFileSync(new URL('../../../verification/pict/lint.tsv', import.meta.url), 'utf8')
  .trim()
  .split(/\r?\n/)
  .slice(1)
for (const row of rows)
  test(row, () => {
    const [ext, type, mode] = row.split('\t')
    const text =
      'declare function f(): ' +
      { promise: 'Promise<void>', number: 'number', boolean: 'boolean' }[type] +
      ';\nf();'
    const rule =
      mode === 'visitor'
        ? defineRule({
            name: 'check',
            typed: true,
            create(ctx) {
              return {
                ExpressionStatement(n) {
                  assert.ok(ctx.ts.checker.getResolvedSignature(ctx.ts.getNode(n.expression)))
                  if (ctx.typeOf(n.expression).isPromiseLike()) ctx.report({ node: n, message: 'floating' })
                },
              }
            },
          })
        : noFloatingPromises
    const ds = lintText(text, { fileName: 'x.' + ext, rules: [rule] })
    assert.deepEqual(
      ds.map((d) => [d.line, d.column]),
      type === 'promise' ? [[2, 1]] : [],
    )
  })
test('syntax, range and overlap', () => {
  const text = '"😀";debugger;debugger;'
  const ds = lintText(text, { rules: [noDebugger] })
  assert.deepEqual(
    ds.map((d) => d.start),
    [5, 14],
  )
  assert.equal(applyFixes(text, ds), '"😀";;;')
  assert.throws(() => applyFixes(text, [ds[0], ds[0]]), /overlap/)
  assert.throws(() => applyFixes(text, [{ fix: { start: -1, end: 2, text: '' } }]), /range/)
  new RuleTester().run(noDebugger, {
    valid: ['"debugger"'],
    invalid: [{ code: 'debugger;', errors: 1, output: ';' }],
  })
})
test('project types, shadowing, custom assignability and aliases', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lint-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'a.ts'), 'export async function run(){}')
  const file = join(dir, 'b.ts')
  writeFileSync(
    file,
    'import {run as f} from "./a"; type User={id:number}; const u={id:1}; f(); {const f=()=>0; f()}',
  )
  const custom = defineRule({
    name: 'user',
    typed: true,
    create(ctx) {
      return {
        VariableDeclaration(n) {
          if (ctx.typeOf(n.name).isAssignableTo('User')) ctx.report({ node: n, message: 'user' })
        },
      }
    },
  })
  assert.deepEqual(
    lintFiles([file], { rules: [custom, noFloatingPromises] }).map((d) => d.ruleId),
    ['user', 'no-floating-promises'],
  )
})
test('promise assignment and rejection handlers consume results, collections still need handling', () => {
  const code = [
    'let p=Promise.resolve();',
    'p=Promise.resolve();',
    'p.catch(console.error);',
    'p.then(()=>0,console.error);',
    'p.then(()=>0);',
    'p.catch(undefined);',
    '[p];',
    'void p;',
    'p.finally(()=>0);',
    'p.catch(console.error).finally(()=>0);',
    'Promise.all([p]);',
    'const ps=[p]; ps.pop();',
  ].join('\n')
  assert.deepEqual(
    lintText(code).map((d) => d.line),
    [5, 6, 7, 9, 11, 12],
  )
})
test('prevalidated debugger scans only bypass absent keyword on verified files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lint-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = ['debugger;', 'const a="debugger";', 'const b=2'].map((text, i) => {
    const file = join(dir, i + '.ts')
    writeFileSync(file, text)
    return file
  })
  assert.deepEqual(
    lintFiles(files, { rules: [noDebugger], assumeValid: true }),
    lintFiles(files, { rules: [noDebugger] }),
  )
})
test('plain pattern polarity and unrelated finally/catch methods', () => {
  const rules = [true, false].map((promiseLike) => ({
    name: String(promiseLike),
    match: { node: 'ExpressionStatement', expression: { type: { promiseLike } } },
    message: 'match',
  }))
  const text =
    'const obj={finally:()=>Promise.reject(),catch:(f:()=>void)=>Promise.reject()};42;obj.finally();obj.catch(()=>{});'
  const ds = lintText(text, { rules: [...rules, noFloatingPromises] })
  assert.deepEqual(
    ds.map((d) => d.ruleId),
    ['false', 'true', 'no-floating-promises', 'true', 'no-floating-promises'],
  )
})
