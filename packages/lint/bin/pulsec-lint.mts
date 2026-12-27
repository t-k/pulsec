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
const { tryNativeLintC, isTsUnavailableError, scanDebuggerStatements, describeOutsideFiles } = (await import(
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
  --no-config           do not run code from the working directory: neither pulsec-lint.config.{mjs,js,cjs,mts,ts}
                        nor its node_modules/typescript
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
  --stats               print the backend, elapsed time and decline reason on stderr
  --verbose             --stats plus the binary or compiler path, every decline reason and cache counters
  --help                show this help
  -V, --version         show the version

--preset and --rule add up and replace the rules of a config file. Its other options still apply.`

/** このCLIが属するパッケージの名前と版。 */
function versionLine(): string {
  const { name, version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
    name: string
    version: string
  }
  return `${name} ${version}`
}

/** `--stats`で出す内容。1回の実行ごとに作り直す。 */
interface RunReport {
  start: number
  nativePath?: string
  declined?: { reason: string; details: readonly string[] }
}

function printStats(
  report: RunReport,
  verbose: boolean,
  compilerInfo: () => { version: string; path: string },
  outcome: { empty: boolean; failed: boolean; cache: { hits: number; misses: number } },
): void {
  const elapsed = performance.now() - report.start
  // 理由にはソースやパス由来の文字列が入るので、制御文字を端末へ出さない。
  const log = (line: string) => console.error('pulsec-lint: ' + line.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' '))
  let backend: { name: string; path?: string }
  if (outcome.empty) backend = { name: 'none (no files to lint)' }
  else if (report.nativePath) backend = { name: 'pulsec-check-c (native)', path: report.nativePath }
  else {
    try {
      const info = compilerInfo()
      backend = { name: `tsc ${info.version} (JavaScript API)`, path: info.path }
    } catch {
      backend = { name: `${outcome.failed ? 'none' : 'built-in debugger scanner'} (TypeScript unavailable)` }
    }
  }
  log(`backend: ${backend.name}, elapsed: ${elapsed.toFixed(1)} ms`)
  if (report.declined && !report.nativePath) {
    const { reason, details } = report.declined
    log(`native declined: ${reason.replace(/^it declined this project: /, '')}`)
    if (verbose && details.length > 1) for (const line of details) log(`native declined: ${line}`)
  }
  if (!verbose) return
  if (backend.path) log(`backend path: ${backend.path}`)
  log(`cache: ${outcome.cache.hits} hit(s), ${outcome.cache.misses} miss(es)`)
}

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

/**
 * pulsec-check-cの診断には修正が付かないので、no-debuggerの修正は構文だけの走査から借りる。走査は`debugger`という
 * フィールドを文と取り違えることがあるので、診断と同じ位置から始まる修正だけを使う。
 */
function withDebuggerFixes(file: string, text: string, results: readonly LintDiagnostic[]): LintDiagnostic[] {
  const own = results.filter((d) => d.fileName === file)
  if (!own.some((d) => d.ruleId === 'no-debugger' && !d.fix)) return own
  const fixes = new Map(scanDebuggerStatements(file, text).map((d) => [d.start, d.fix]))
  return own.map((d) => (d.ruleId === 'no-debugger' && !d.fix && fixes.has(d.start) ? { ...d, fix: fixes.get(d.start) } : d))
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
      stats: { type: 'boolean' },
      verbose: { type: 'boolean' },
      version: { type: 'boolean', short: 'V' },
    },
  })
  if (v.help) {
    console.log(HELP)
    return
  }
  if (v.version) {
    console.log(versionLine())
    return
  }
  if (v.watch && v.fix) throw new Error('Use --fix separately from --watch')
  if (v.config !== undefined && v['no-config']) throw new Error('Use --config separately from --no-config')
  if (v.tsconfig !== undefined && v['no-tsconfig']) throw new Error('Use --tsconfig separately from --no-tsconfig')
  if (v['no-config'] && (v.changed || v.affected)) {
    throw new Error('Cannot use --changed or --affected with --no-config (running git in an untrusted directory may execute repository filters/hooks)')
  }
  // Loading a compiler runs it. `compilerInfo` reads this on the first use, which comes later.
  if (v['no-config']) process.env.PULSEC_TS_UNTRUSTED_CWD = '1'
  const rules = selectRules(v.preset, v.rule ?? [])
  if (rules && v.syntax) throw new Error('Use --syntax separately from --preset and --rule')
  const config = v.config ?? (v['no-config'] ? undefined : findConfig())
  const options: ProjectOptions = config ? { ...(await loadConfig(config)) } : {}
  if (v.tsconfig) options.tsconfig = v.tsconfig
  if (v['assume-valid']) options.assumeValid = true
  if (rules) options.rules = rules
  if (v.syntax) options.rules = [noDebugger]
  if (v['cache-dir']) options.cacheDir = v['cache-dir']
  const wantsStats = Boolean(v.stats || v.verbose)
  let report: RunReport = { start: performance.now() }
  function decline(reason: string, details: readonly string[] = []): void {
    // 後の試行の理由は最初の理由の繰り返しになるので、最初のものを残す。
    report.declined ??= { reason, details }
  }
  const compilerInfo = wantsStats ? (await import('@pulsec/check/runtime')).compilerInfo : undefined
  if (wantsStats) {
    options.onDecline = decline
    options.onNativeRun = (path) => {
      report.nativePath = path
    }
  }
  // 型を使うルールから外れたファイル。実行ごとに1行へまとめて知らせる。
  const outside = new Set<string>()
  options.onOutsideProgram ??= (file) => {
    outside.add(file)
  }
  // 対象のファイル数と、そのうちtsconfigに含まれなかった数。
  let selected = 0
  let uncovered = 0
  const typed = (options.rules ?? recommended).some((rule) => rule.typed !== false)
  if (typed && !options.tsconfig && !options.program && !v['no-tsconfig'] && findTsconfig()) {
    options.tsconfig = findTsconfig()
    const notify = options.onOutsideProgram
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
    report = { start: performance.now() }
    outside.clear()
    if (v.watch) decline('--watch uses the TypeScript session')
    let files = [...new Set((positionals.length ? positionals : ['.']).flatMap(list))]
    if (v.changed || v.affected) {
      const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
        })
      const root = git('rev-parse', '--show-toplevel').replace(/\r?\n$/, '')
      const changes = new Set(
        [
          git(
            '-C', root, 'diff',
            '--name-only',
            '--no-relative',
            '-z',
            '--end-of-options',
            v.changed ?? 'HEAD',
            '--',
            '.',
          ),
          git('-C', root, 'ls-files', '--others', '--exclude-standard', '-z', '--', '.'),
        ]
          .join('')
          .split('\0')
          .filter(Boolean)
          .map((f) => resolve(root, f)),
      )
      // Any project file may affect typing through global declarations or module resolution.
      if (!v.affected || v.syntax || changes.size === 0) files = files.filter((f) => changes.has(f))
    }
    selected = files.length
    uncovered = 0
    return files
  }
  function print(results: LintDiagnostic[] | undefined, error?: unknown): void {
    process.exitCode = error ? 2 : results?.length ? 1 : 0
    // フォールバックが失敗したときこそ理由が要るので、エラーでも出す。
    if (compilerInfo)
      printStats(report, Boolean(v.verbose), compilerInfo, {
        empty: !selected && !error,
        failed: Boolean(error),
        cache: project.stats,
      })
    if (error) {
      console.error(describe(error))
      return
    }
    if (outside.size) console.error(describeOutsideFiles([...outside]))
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
  }
  if (v.watch) {
    project.watch(targets, print)
    return
  }
  try {
    run()
  } catch (error: unknown) {
    print(undefined, error)
  }
  function run(): void {
    const files = targets()
    // 対象が空のとき、pulsec-check-cはプロジェクト全体を対象にしてしまう。
    if (!files.length) {
      print([])
      return
    }
    const names = builtinRuleNames(options.rules ?? recommended)
    if (v.fix) decline('--fix uses the TypeScript JavaScript API')
    else if (!options.tsconfig) decline('it needs a tsconfig and none was given or found')
    else if (!names) decline('it only runs the built-in rules')
    else {
      const nativeResults = tryNativeLintC(files, { ...options, builtinRuleNames: names })
      if (nativeResults !== null) {
        print(nativeResults)
        return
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
}

main().catch((error: unknown) => {
  console.error(describe(error))
  process.exitCode = 2
})
