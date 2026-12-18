import { ts, compiler, compilerHost, parseProject, sourceOffset, stripBom } from '@pulsec/check/runtime'
import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { strict as assert } from 'node:assert'
import { applyFixes } from './fix.mjs'
import { typeQueries, isFloatingPromise } from './types.mjs'
import { compileMatcher } from './native.mjs'
import {
  scanDebuggerStatements,
  tryNativeLintC,
  isTsUnavailableError,
  withNativeLintHint,
} from './native-lint.mjs'
export { applyFixes }

function kindOf(name) {
  if (typeof compiler().SyntaxKind[name] !== 'number') throw new TypeError('Unknown syntax kind ' + name)
  return ts.SyntaxKind[name]
}
export function defineRule(rule) {
  if (!rule?.name || Boolean(rule.match) === (typeof rule.create === 'function'))
    throw new TypeError('Give a rule a name and either match or create')
  if (!rule.match) return Object.freeze({ ...rule, typed: rule.typed ?? true })
  const { node, expression } = rule.match
  if (node !== 'DebuggerStatement' && node !== 'ExpressionStatement') kindOf(node)
  if (!rule.message || Object.keys(rule.match).some((k) => !['node', 'expression'].includes(k)))
    throw new TypeError('Invalid pattern or message')
  if (
    expression !== undefined &&
    (node !== 'ExpressionStatement' ||
      (typeof expression?.type?.promiseLike !== 'boolean' && expression?.type?.floating !== true) ||
      Object.keys(expression).length !== 1 ||
      Object.keys(expression.type).length !== 1)
  )
    throw new TypeError('Expected ExpressionStatement with expression.type.promiseLike')
  return Object.freeze({ ...rule, typed: expression !== undefined })
}
export const noDebugger = defineRule({
  name: 'no-debugger',
  match: { node: 'DebuggerStatement' },
  message: 'Unexpected debugger statement.',
  fix: () => ';',
})
export const noFloatingPromises = defineRule({
  name: 'no-floating-promises',
  match: { node: 'ExpressionStatement', expression: { type: { floating: true } } },
  message: 'Handle this promise or explicitly discard it with void.',
})
export const recommended = Object.freeze([noDebugger, noFloatingPromises])

export async function loadConfig(path) {
  return (await import(pathToFileURL(resolve(path)).href)).default
}
const flatten = (d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')
function programFor(files, options, text) {
  if (options.program) return options.program
  if (!(options.rules ?? recommended).some((r) => r.typed !== false)) return
  const config = parseProject(files, options)
  if (text === undefined) return ts.createProgram({ ...config, host: stripBom(compilerHost(config.options)) })
  const host = compilerHost(config.options)
  const read = host.readFile
  host.readFile = (path) => (resolve(path) === files[0] ? text : read(path))
  return ts.createProgram({ ...config, host: stripBom(host) })
}

function runner(program, rules = recommended, readFile = (path) => readFileSync(path, 'utf8'), options = {}) {
  const errors = program?.getConfigFileParsingDiagnostics() ?? []
  if (errors.length) throw new Error(errors.map(flatten).join('\n'))
  compiler()
  const patterns = rules.filter((r) => r.match).map(defineRule)
  const byKind = new Map()
  const match = compileMatcher(
    patterns.map((r) => {
      const kind = kindOf(r.match.node)
      const flag = r.match.expression?.type.floating ? 2 : r.typed ? 1 : 0
      byKind.set(kind, flag | (byKind.get(kind) ?? 0))
      const promise = r.match.expression?.type.promiseLike
      return { kind, required: promise === false ? 0 : flag, forbidden: promise === false ? 1 : 0 }
    }),
  )
  const checker = program?.getTypeChecker()
  const query = checker && typeQueries(checker)
  let syntaxRun
  const onOutsideProgram =
    options.onOutsideProgram ??
    ((file) => {
      console.error(`pulsec-lint: ${file} is outside tsconfig include; linting with syntax-only rules.`)
    })
  return (fileName, text) => {
    const raw = program ? text : (text ?? readFile(fileName))
    const source = program
      ? program.getSourceFile(fileName)
      : ts.createSourceFile(fileName, raw.replace(/^\uFEFF/, ''), ts.ScriptTarget.Latest, true)
    if (!source) {
      const fallbackText = text ?? readFile(fileName)
      onOutsideProgram(fileName)
      syntaxRun ??= runner(
        undefined,
        rules.filter((r) => r.typed === false),
        readFile,
        options,
      )
      return syntaxRun(fileName, fallbackText)
    }
    const offset = raw !== undefined ? Number(raw.charCodeAt(0) === 0xfeff) : sourceOffset(source)
    if (text !== undefined && source.text !== text.slice(offset))
      throw new Error('Program text mismatch: ' + fileName)
    const diagnostics = []
    function finish() {
      if (offset)
        for (const d of diagnostics) {
          d.start++
          d.end++
          if (d.line === 1) d.column++
          if (d.fix) d.fix = { ...d.fix, start: d.fix.start + 1, end: d.fix.end + 1 }
        }
      return diagnostics.sort((a, b) => a.start - b.start || a.end - b.end)
    }
    function report(ruleId, { node, message, fix }) {
      const start = node.getStart(source),
        end = node.end
      const { line, character } = source.getLineAndCharacterOfPosition(start)
      diagnostics.push({
        fileName,
        ruleId,
        message,
        start,
        end,
        line: line + 1,
        column: character + 1,
        ...(fix === undefined ? {} : { fix: typeof fix === 'string' ? { start, end, text: fix } : fix }),
      })
    }
    for (const d of source.parseDiagnostics) {
      const { line, character } = source.getLineAndCharacterOfPosition(d.start)
      diagnostics.push({
        fileName,
        ruleId: 'parse-error',
        message: flatten(d),
        start: d.start,
        end: d.start + d.length,
        line: line + 1,
        column: character + 1,
      })
    }
    if (diagnostics.length) return finish()
    const visitors = new Map()
    for (const rule of rules) {
      if (rule.match) continue
      const table = rule.create({
        fileName,
        sourceFile: source,
        ts: { checker, getNode: (n) => n },
        typeOf: query,
        isFloatingPromise: (n) => isFloatingPromise(n, query),
        report: (d) => report(rule.name, d),
      })
      for (const [name, fn] of Object.entries(table)) {
        const kind = kindOf(name)
        if (!visitors.has(kind)) visitors.set(kind, [])
        visitors.get(kind).push(fn)
      }
    }
    const nodes = [],
      batch = []
    function visit(node) {
      const callbacks = visitors.get(node.kind)
      if (callbacks) for (const callback of callbacks) callback(node)
      if (byKind.has(node.kind)) {
        nodes.push(node)
        const mask = byKind.get(node.kind)
        const promise = mask & 1 && query(node.expression).isPromiseLike() ? 1 : 0
        const floating = mask & 2 && isFloatingPromise(node.expression, query) ? 2 : 0
        batch.push(node.kind, promise | floating)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    if (nodes.length) {
      const hits = match(Uint32Array.from(batch))
      for (let i = 0; i < hits.length; i += 2) {
        const node = nodes[hits[i]],
          rule = patterns[hits[i + 1]]
        report(rule.name, { node, message: rule.message, fix: rule.fix?.(node) })
      }
    }
    return finish()
  }
}
export function builtinRuleNames(rules = recommended) {
  const names = []
  for (const r of rules) {
    if (r === noDebugger) names.push('no-debugger')
    else if (r === noFloatingPromises) names.push('no-floating-promises')
    else return null
  }
  return [...new Set(names)]
}
export function lintText(text, options = {}) {
  const path = resolve(options.fileName ?? 'input.ts')
  const rules = options.rules ?? recommended
  try {
    return runner(programFor([path], options, text), rules, undefined, options)(path, text)
  } catch (error) {
    if (isTsUnavailableError(error)) {
      if (rules.every((r) => r === noDebugger)) {
        return rules.length ? scanDebuggerStatements(path, text) : []
      }
      throw withNativeLintHint(error)
    }
    throw error
  }
}
export function lintFiles(files, options = {}) {
  let paths = [...new Set(files.map((f) => resolve(f)))]
  const rules = options.rules ?? recommended
  if (
    options.assumeValid &&
    rules.length === 1 &&
    rules[0] === noDebugger &&
    !options.program
  ) {
    paths = paths.filter((file) =>
      (options.readFile?.(file) ?? readFileSync(file, 'utf8')).includes('debugger'),
    )
  }
  if (!paths.length) return []
  try {
    const run = runner(programFor(paths, options), rules, options.readFile, options)
    return paths.flatMap((path) => run(path))
  } catch (error) {
    if (isTsUnavailableError(error)) {
      if (rules.every((r) => r === noDebugger)) {
        if (!rules.length) return []
        const readFile = options.readFile ?? ((file) => readFileSync(file, 'utf8'))
        return paths.flatMap((path) => scanDebuggerStatements(path, readFile(path)))
      }
      const names = builtinRuleNames(rules)
      if (names && options.tsconfig && !options.program) {
        const native = tryNativeLintC(paths, {
          ...options,
          builtinRuleNames: names,
          ts7FallbackOnly: true,
        })
        if (native !== null) return native
      }
      throw withNativeLintHint(error)
    }
    throw error
  }
}
export class RuleTester {
  constructor(options = {}) {
    this.options = options
  }
  run(rule, { valid = [], invalid = [] }) {
    const lint = (code) => lintText(code, { ...this.options, rules: [rule] })
    for (const code of valid) assert.deepEqual(lint(code), [])
    for (const { code, errors, output } of invalid) {
      const diagnostics = lint(code)
      assert.ok(diagnostics.every((d) => d.ruleId === rule.name))
      assert.equal(diagnostics.length, errors)
      if (output !== undefined) assert.equal(applyFixes(code, diagnostics), output)
    }
  }
}
