import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
function installed(name) {
  try { require.resolve(name); return true } catch { return false }
}
const run = installed('eslint') ? test : test.skip

const rule = {
  meta: { fixable: 'code', schema: [] },
  create(context) {
    return {
      Identifier(node) {
        context.report({ node, message: 'Rename', fix: fixer => fixer.replaceText(node, 'newName') })
      }
    }
  }
}

const breaks = { lf: '\n', crlf: '\r\n', cr: '\r', ls: '\u2028', ps: '\u2029' }
const cases = `
no	lf	error
yes	crlf	warn
yes	cr	error
no	cr	warn
no	crlf	error
yes	ls	error
yes	ps	warn
yes	lf	warn
no	ls	warn
no	ps	error
`.trim().split('\n')

for (const row of cases) {
  run(`flat plugin reports UTF-16 ranges: ${row}`, async () => {
    const { lintESLint } = await import('../dist/eslint.mjs')
    const [bom, newline, level] = row.split('\t')
    const prefix = (bom === 'yes' ? '\uFEFF' : '') + '// test' + breaks[newline] + '/*😃*/ '
    const config = {
      plugins: { demo: { rules: { rename: rule } } },
      rules: { 'demo/rename': level }
    }
    const start = prefix.length
    const end = start + 5
    assert.deepEqual(await lintESLint(prefix + 'value;', { config, fileName: 'app.js' }), [{
      fileName: resolve('app.js'), ruleId: 'demo/rename', message: 'Rename',
      severity: level === 'warn' ? 1 : 2, fatal: false, start, end,
      line: 2, column: 8, fix: { start, end, text: 'newName' }
    }])
  })
}

run('preserves parse errors and unmatched files', async () => {
  const { lintESLint } = await import('../dist/eslint.mjs')
  const [error] = await lintESLint('const a = ;', { config: [{}] })
  assert.equal(error.fatal, true)
  assert.equal(error.start, 10)
  assert.equal(error.end, 10)
  const [ignored] = await lintESLint('const a = 1', { fileName: 'a.ts', config: {} })
  assert.equal(ignored.start, 0)
  assert.equal(ignored.severity, 1)
  assert.equal(ignored.ruleId, 'eslint')
})

run('runs a typed plugin using the explicit parser configuration', {
  skip: !installed('typescript-eslint')
}, async () => {
  const { lintESLint } = await import('../dist/eslint.mjs')
  const { default: ts } = await import('typescript-eslint')
  const config = {
    files: ['**/*.ts'],
    languageOptions: {
      parser: ts.parser,
      parserOptions: {
        projectService: { allowDefaultProject: ['example.ts'] },
        tsconfigRootDir: process.cwd()
      }
    },
    plugins: { ts: ts.plugin },
    rules: { 'ts/no-floating-promises': 'error' }
  }
  const messages = await lintESLint('Promise.resolve(42);', { config, fileName: 'example.ts' })
  assert.deepEqual(messages.map(d => d.ruleId), ['ts/no-floating-promises'])
})

run('exposes typed parser services to plugins and corrects first-line BOM offsets', async () => {
  const { lintESLint } = await import('../dist/eslint.mjs')
  const { default: ts } = await import('typescript')
  const { Linter } = await import('eslint')
  const text = '42;'
  const program = ts.createProgram({
    rootNames: ['file.js'], options: { allowJs: true, noLib: true },
    host: {
      ...ts.createCompilerHost({}),
      getSourceFile(name) {
        if (name === 'file.js') return ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
      }
    }
  })
  const parser = {
    parseForESLint(source) {
      let ast
      const capture = { create(ctx) { ast = ctx.sourceCode.ast; return {} } }
      new Linter().verify(source, {
        plugins: { demo: { rules: { capture } } }, rules: { 'demo/capture': 'error' }
      })
      return { ast, services: { program } }
    }
  }
  const typed = {
    create(ctx) {
      const { program } = ctx.sourceCode.parserServices
      const checker = program.getTypeChecker()
      return {
        Literal(node) {
          const literal = program.getSourceFile('file.js').statements[0].expression
          ctx.report({ node, message: checker.typeToString(checker.getTypeAtLocation(literal)) })
        }
      }
    }
  }
  const config = {
    languageOptions: { parser },
    plugins: { demo: { rules: { typed } } },
    rules: { 'demo/typed': 'error' }
  }
  const [diagnostic] = await lintESLint('\uFEFF' + text, { config })
  assert.equal(diagnostic.ruleId, 'demo/typed')
  assert.equal(diagnostic.message, '42')
  assert.equal(diagnostic.column, 2)
  assert.equal(diagnostic.start, 1)
  assert.equal(diagnostic.end, 3)
})

run('returns no messages when the configured rule passes', async () => {
  const { lintESLint } = await import('../dist/eslint.mjs')
  assert.deepEqual(await lintESLint('let n = 1;', { config: { rules: { 'no-debugger': 'error' } } }), [])
})

run('an embedded BOM does not shift offsets', async () => {
  const { lintESLint } = await import('../dist/eslint.mjs')
  const [diagnostic] = await lintESLint('/*\uFEFF*/debugger;', { config: { rules: { 'no-debugger': 'error' } } })
  assert.equal(diagnostic.start, 5)
  assert.equal(diagnostic.column, 6)
})
