#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { relative } from 'node:path'
import type { Diagnostic, Project, ProjectOptions } from '../src/index.mjs'
import type { NativeCheckReport } from '../src/ts7-native.mjs'

const { checkFiles, createProject } = (await import(
  new URL('../index.mjs', import.meta.url).href
)) as typeof import('../src/index.mjs')
const { detectTs7Native, tryNativeCheckC } = (await import(
  new URL('../ts7-native.mjs', import.meta.url).href
)) as typeof import('../src/ts7-native.mjs')
const { compilerInfo } = (await import(
  new URL('../compiler.mjs', import.meta.url).href
)) as typeof import('../src/compiler.mjs')

const HELP = `pulsec-check [files] [-p tsconfig.json] [--cache-dir path] [--json] [--quiet] [--watch] [--stats] [--verbose]

  -p, --project <path>  tsconfig file or its directory (default: tsconfig.json)
  --cache-dir <path>    reuse results across runs
  --json                print diagnostics as JSON on stdout
  --quiet               suppress the default fallback notice
  --watch               poll for changes and print changed diagnostics
  --stats               print the backend, elapsed time and decline reason on stderr
  --verbose             --stats plus the binary or compiler path, every decline reason and native counters
  --help                show this help
  -V, --version         show the version`

/** このCLIが属するパッケージの名前と版。 */
function versionLine(): string {
  const { name, version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
    name: string
    version: string
  }
  return `${name} ${version}`
}

/** フォールバック先の名前と場所。選び方は`checkOnce`とセッションの条件に合わせる。 */
function fallbackBackend(files: readonly string[], options: ProjectOptions): { name: string; path?: string } {
  try {
    const ts7 = options.tsconfig && files.length ? null : detectTs7Native(options, files)
    if (ts7) return { name: `tsc ${ts7.version}`, path: ts7.tscPath }
    const info = compilerInfo()
    return { name: `tsc ${info.version} (JavaScript API)`, path: info.path }
  } catch {
    return { name: 'none (TypeScript unavailable)' }
  }
}

// Strip terminal control characters from source locations and decline reasons.
const log = (line: string) => console.error('pulsec-check: ' + line.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' '))

function printStats(
  native: boolean,
  elapsedMs: number,
  report: NativeCheckReport,
  verbose: boolean,
  files: readonly string[],
  options: ProjectOptions,
): void {
  const backend = native ? { name: 'pulsec-check-c (native)', path: report.binPath } : fallbackBackend(files, options)
  log(`backend: ${backend.name}, elapsed: ${elapsedMs.toFixed(1)} ms`)
  const [first, ...rest] = report.declineReasons
  if (first !== undefined) {
    log(`native declined: ${first}${rest.length && !verbose ? ` (+${rest.length} more, see --verbose)` : ''}`)
    if (verbose) for (const reason of rest) log(`native declined: ${reason}`)
  }
  if (!verbose) return
  if (backend.path) log(`backend path: ${backend.path}`)
  if (!native && report.binPath) log(`native binary: ${report.binPath}`)
  if (report.stats) log(`native stats: ${JSON.stringify(report.stats)}`)
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      project: { type: 'string', short: 'p' },
      'cache-dir': { type: 'string' },
      json: { type: 'boolean' },
      quiet: { type: 'boolean' },
      help: { type: 'boolean' },
      watch: { type: 'boolean' },
      stats: { type: 'boolean' },
      verbose: { type: 'boolean' },
      version: { type: 'boolean', short: 'V' },
    },
  })
  if (values.help) console.log(HELP)
  else if (values.version) console.log(versionLine())
  else {
    const options: ProjectOptions = {
      tsconfig: values.project ?? (positionals.length ? undefined : 'tsconfig.json'),
      cacheDir: values['cache-dir'],
    }
    const project: Project | null = values.watch ? createProject(options) : null
    let last: string | undefined
    const wantsStats = values.stats || values.verbose
    function check(): void {
      const report: NativeCheckReport | undefined = wantsStats || (!values.quiet && !values.json) ? { declineReasons: [] } : undefined
      const start = performance.now()
      let nativeResults: Diagnostic[] | null = null
      if (project) report?.declineReasons.push('--watch uses the TypeScript session')
      else if (positionals.length) report?.declineReasons.push('explicit file arguments use the TypeScript compiler')
      else nativeResults = tryNativeCheckC(options, process.cwd(), report)
      if (!wantsStats && report?.binPath && nativeResults === null)
        log(`native checker declined (${report.declineReasons[0] ?? 'unsupported input'}); falling back to tsc`)
      let results: Diagnostic[] | undefined
      let json: string | undefined
      try {
        results = nativeResults ?? (project ? project.check(positionals) : checkFiles(positionals, options))
        json = JSON.stringify(results)
      } finally {
        // フォールバックが失敗したときこそ理由が要るので、例外でも出す。watchでは結果が変わったときだけ出す。
        if (wantsStats && report && (json === undefined || json !== last))
          printStats(nativeResults !== null, performance.now() - start, report, !!values.verbose, positionals, options)
      }
      if (json === last) return
      last = json
      if (values.json) console.log(json)
      else
        for (const d of results)
          console.log(
            (d.fileName ? relative(process.cwd(), d.fileName) + ':' + d.line + ':' + d.column + ' ' : '') +
              d.category +
              ' TS' +
              d.code +
              ' ' +
              d.message,
          )
      process.exitCode = results.some((d) => d.category === 'error') ? 1 : 0
    }
    check()
    if (values.watch) setInterval(check, 300)
  }
} catch (e: unknown) {
  console.error(e instanceof Error ? e.message : String(e))
  process.exitCode = 2
}
