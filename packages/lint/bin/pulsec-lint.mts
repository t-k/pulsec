#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { readFileSync, writeFileSync, statSync, readdirSync } from 'node:fs'
import { resolve, join, relative } from 'node:path'
import { execFileSync } from 'node:child_process'
import type { LintDiagnostic, ProjectOptions } from '../src/engine.mjs'

const { createProject, applyFixes, loadConfig, noDebugger, recommended } = (await import(
  new URL('../index.mjs', import.meta.url).href
)) as typeof import('../src/index.mjs')
const { builtinRuleNames } = (await import(
  new URL('../engine.mjs', import.meta.url).href
)) as typeof import('../src/engine.mjs')
const { tryNativeLintC, isTsUnavailableError } = (await import(
  new URL('../native-lint.mjs', import.meta.url).href
)) as typeof import('../src/native-lint.mjs')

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
      config: { type: 'string' },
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
    console.log(
      'pulsec-lint [files or directories] [--config path] [--tsconfig path] [--syntax] [--assume-valid] [--fix] [--watch] [--cache-dir path] [--changed ref] [--affected] [--json]',
    )
    return
  }
  if (v.watch && v.fix) throw new Error('Use --fix separately from --watch')
  const options: ProjectOptions = v.config ? { ...(await loadConfig(v.config)) } : {}
  if (v.tsconfig) options.tsconfig = v.tsconfig
  if (v['assume-valid']) options.assumeValid = true
  if (v.syntax) options.rules = [noDebugger]
  if (v['cache-dir']) options.cacheDir = v['cache-dir']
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
    return files
  }
  function print(results: LintDiagnostic[] | undefined, error?: unknown): void {
    if (error) {
      console.error(error instanceof Error ? error.message : String(error))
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
  function runWithFallback(activeProject: typeof project): LintDiagnostic[] {
    try {
      return activeProject.lint(files)
    } catch (error: unknown) {
      if (!v.tsconfig && !v.config && !v.syntax && isTsUnavailableError(error)) {
        return createProject({ ...options, rules: [noDebugger] }).lint(files)
      }
      throw error
    }
  }
  if (v.fix) {
    const originals = new Map(files.map((file) => [file, readFileSync(file, 'utf8')]))
    const results = runWithFallback(project)
    const edits = Map.groupBy(
      results.filter((d) => d.fix),
      (d) => d.fileName,
    )
    const outputs = Array.from(edits, ([file, ds]) => [file, applyFixes(originals.get(file)!, ds)] as const)
    for (const [file, text] of outputs) {
      if (readFileSync(file, 'utf8') !== originals.get(file))
        throw new Error('File changed during lint: ' + file)
      writeFileSync(file, text)
    }
  }
  print(runWithFallback(project))
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 2
})
