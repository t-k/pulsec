#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { readFileSync, writeFileSync, statSync, readdirSync } from 'node:fs'
import { resolve, join, relative } from 'node:path'
import { execFileSync } from 'node:child_process'
import type { LintDiagnostic, ProjectOptions, Rule } from '../src/engine.mjs'

const { createProject, applyFixes, loadConfig, noDebugger, recommended, strict } = (await import(
  new URL('../index.mjs', import.meta.url).href
)) as typeof import('../src/index.mjs')
const { builtinRuleNames } = (await import(
  new URL('../engine.mjs', import.meta.url).href
)) as typeof import('../src/engine.mjs')
const { tryNativeLintC, isTsUnavailableError, scanDebuggerStatements } = (await import(
  new URL('../native-lint.mjs', import.meta.url).href
)) as typeof import('../src/native-lint.mjs')

const CONFIG_NAMES = ['mjs', 'js', 'cjs', 'mts', 'ts'].map((ext) => 'pulsec-lint.config.' + ext)
const PRESETS = new Map<string, readonly Rule[]>([
  ['recommended', recommended],
  ['strict', strict],
])
const RULES = new Map(strict.map((rule) => [rule.name, rule]))

const HELP = `pulsec-lint [files or directories] [options]

  --config <path>       load rules and options from a module
  --no-config           do not look for pulsec-lint.config.{mjs,js,cjs,mts,ts} in the working directory
  --preset <name>       use a built-in rule set: ${[...PRESETS.keys()].join(', ')}
  --rule <name[,name]>  use built-in rules, repeatable: ${[...RULES.keys()].join(', ')}
  --tsconfig <path>     use this TypeScript project (default: tsconfig.json in the working directory)
  --no-tsconfig         do not look for tsconfig.json in the working directory
  --syntax              run no-debugger only, without type information
  --assume-valid        with --syntax, skip files without the keyword
  --fix                 apply fixes once and lint the result
  --watch               lint again when files change
  --cache-dir <path>    reuse results across runs
  --changed <ref>       lint files changed since a Git revision
  --affected            lint files affected by changes since --changed or HEAD
  --json                print diagnostics as JSON
  --help                show this help

--preset and --rule add up and replace the rules of a config file. Its other options still apply.`

function findConfig(): string | undefined {
  return CONFIG_NAMES.find((name) => statSync(name, { throwIfNoEntry: false })?.isFile())
}

/** `--preset`と`--rule`で選んだルール。どちらもなければundefined。 */
function selectRules(preset: string | undefined, names: readonly string[]): Rule[] | undefined {
  if (preset === undefined && !names.length) return undefined
  const selected = new Set<Rule>()
  if (preset !== undefined) {
    const rules = PRESETS.get(preset)
    if (!rules) throw new Error(`Unknown preset '${preset}'. Use one of: ${[...PRESETS.keys()].join(', ')}`)
    for (const rule of rules) selected.add(rule)
  }
  for (const name of names.flatMap((value) => value.split(',')).map((value) => value.trim())) {
    const rule = RULES.get(name)
    if (!rule) throw new Error(`Unknown rule '${name}'. Use one of: ${[...RULES.keys()].join(', ')}`)
    selected.add(rule)
  }
  return [...selected]
}

/** 型を使うルールを動かすのに、作業ディレクトリのtsconfig.jsonを使えるか。 */
function findTsconfig(): string | undefined {
  return statSync('tsconfig.json', { throwIfNoEntry: false })?.isFile() ? 'tsconfig.json' : undefined
}

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return isTsUnavailableError(error)
    ? message + ' To run no-debugger only, without type information, pass --syntax.'
    : message
}

/** pulsec-check-cの診断には修正が付かないので、no-debuggerは構文だけの走査で置き換える。 */
function withDebuggerFixes(file: string, text: string, results: readonly LintDiagnostic[]): LintDiagnostic[] {
  const own = results.filter((d) => d.fileName === file)
  if (!own.some((d) => d.ruleId === 'no-debugger' && !d.fix)) return own
  return [...own.filter((d) => d.ruleId !== 'no-debugger'), ...scanDebuggerStatements(file, text)]
}

function list(path: string): string[] {
  if (!statSync(path).isDirectory()) return [resolve(path)]
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const file = join(path, entry.name)
    if (
      entry.isDirectory() &&
      !entry.name.startsWith('.') &&
      !['node_modules', 'dist', 'build'].includes(entry.name)
    )
      return list(file)
    return entry.isFile() && /\.[cm]?[jt]sx?$/.test(file) && !file.endsWith('.d.ts') ? [resolve(file)] : []
  })
}

async function main(): Promise<void> {
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      tsconfig: { type: 'string' },
      'no-tsconfig': { type: 'boolean' },
      config: { type: 'string' },
      'no-config': { type: 'boolean' },
      preset: { type: 'string' },
      rule: { type: 'string', multiple: true },
      'cache-dir': { type: 'string' },
      changed: { type: 'string' },
      help: { type: 'boolean' },
      watch: { type: 'boolean' },
      fix: { type: 'boolean' },
      json: { type: 'boolean' },
      'assume-valid': { type: 'boolean' },
      syntax: { type: 'boolean' },
      affected: { type: 'boolean' },
    },
  })
  if (v.help) {
    console.log(HELP)
    return
  }
  if (v.watch && v.fix) throw new Error('Use --fix separately from --watch')
  if (v.config !== undefined && v['no-config']) throw new Error('Use --config separately from --no-config')
  if (v.tsconfig !== undefined && v['no-tsconfig']) throw new Error('Use --tsconfig separately from --no-tsconfig')
  const rules = selectRules(v.preset, v.rule ?? [])
  if (rules && v.syntax) throw new Error('Use --syntax separately from --preset and --rule')
  const config = v.config ?? (v['no-config'] ? undefined : findConfig())
  const options: ProjectOptions = config ? { ...(await loadConfig(config)) } : {}
  if (v.tsconfig) options.tsconfig = v.tsconfig
  if (v['assume-valid']) options.assumeValid = true
  if (rules) options.rules = rules
  if (v.syntax) options.rules = [noDebugger]
  if (v['cache-dir']) options.cacheDir = v['cache-dir']
  // 対象のファイル数と、そのうちtsconfigに含まれなかった数。
  let selected = 0
  let uncovered = 0
  const typed = (options.rules ?? recommended).some((rule) => rule.typed !== false)
  if (typed && !options.tsconfig && !options.program && !v['no-tsconfig'] && findTsconfig()) {
    options.tsconfig = findTsconfig()
    const notify =
      options.onOutsideProgram ??
      ((file: string) => {
        console.error(`pulsec-lint: ${file} is outside tsconfig include; linting with syntax-only rules.`)
      })
    // 自動で選んだtsconfigがどのファイルも含まない(参照だけの構成など)なら、型を使うルールを外さずに失敗させる。
    options.onOutsideProgram = (file) => {
      if (++uncovered >= selected)
        throw new Error(
          'tsconfig.json includes none of the files to lint, so type-aware rules cannot run.' +
            ' Pass --tsconfig <path> for the project that includes them, --no-tsconfig for the default compiler options, or --syntax.',
        )
      notify(file)
    }
  }
  const project = createProject(options)
  function targets(): string[] {
    let files = [...new Set((positionals.length ? positionals : ['.']).flatMap(list))]
    if (v.changed || v.affected) {
      const git = (...args: string[]) =>
        execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      const changes = new Set(
        [
          git(
            'diff',
            '--name-only',
            '--relative',
            '-z',
            '--end-of-options',
            v.changed ?? 'HEAD',
            '--',
            '.',
          ),
          git('ls-files', '--others', '--exclude-standard', '-z', '--', '.'),
        ]
          .join('')
          .split('\0')
          .filter(Boolean)
          .map((f) => resolve(f)),
      )
      // Any project file may affect typing through global declarations or module resolution.
      if (!v.affected || v.syntax || changes.size === 0) files = files.filter((f) => changes.has(f))
    }
    selected = files.length
    uncovered = 0
    return files
  }
  function print(results: LintDiagnostic[] | undefined, error?: unknown): void {
    if (error) {
      console.error(describe(error))
      process.exitCode = 2
      return
    }
    const items = results ?? []
    if (v.json) console.log(JSON.stringify(items))
    else
      for (const d of items)
        console.log(
          relative(process.cwd(), d.fileName) +
            ':' +
            d.line +
            ':' +
            d.column +
            ' ' +
            d.ruleId +
            ' ' +
            d.message,
        )
    process.exitCode = items.length ? 1 : 0
  }
  if (v.watch) {
    project.watch(targets, print)
    return
  }
  const files = targets()
  // 対象が空のとき、pulsec-check-cはプロジェクト全体を対象にしてしまう。
  if (!files.length) {
    print([])
    return
  }
  if (!v.fix && options.tsconfig) {
    const names = builtinRuleNames(options.rules ?? recommended)
    if (names) {
      const nativeResults = tryNativeLintC(files, { ...options, builtinRuleNames: names })
      if (nativeResults !== null) {
        print(nativeResults)
        return
      }
    }
  }
  function lint(): LintDiagnostic[] {
    uncovered = 0
    return project.lint(files)
  }
  if (v.fix) {
    const originals = new Map(files.map((file) => [file, readFileSync(file, 'utf8')]))
    const results = lint()
    const edits = Map.groupBy(
      files.flatMap((file) => withDebuggerFixes(file, originals.get(file)!, results)).filter((d) => d.fix),
      (d) => d.fileName,
    )
    const outputs = Array.from(edits, ([file, ds]) => [file, applyFixes(originals.get(file)!, ds)] as const)
    for (const [file, text] of outputs) {
      if (readFileSync(file, 'utf8') !== originals.get(file))
        throw new Error('File changed during lint: ' + file)
      writeFileSync(file, text)
    }
  }
  print(lint())
}

main().catch((error: unknown) => {
  console.error(describe(error))
  process.exitCode = 2
})
