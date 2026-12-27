// One diagnostic list from the type checker, the linter, and the module graph.
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type TsTypes from 'typescript'
import { compiler } from '@pulsec/check/runtime'
import { lintText, recommended, type ProjectOptions as LintProjectOptions, type Rule } from '@pulsec/lint'
import { rangeInBuffer, TextDocument, type Range } from './document.mjs'
import { ProjectGraph, isSourceFile } from './graph.mjs'
import { NativeChecker, type NativeFindings, type NativeLintDiagnostic } from './native.mjs'
import { pathKey, ProgramCache, programDiagnostics } from './program.mjs'
import { findUp, ProjectLocator } from './project.mjs'

export interface LspDiagnostic {
  range: Range
  severity: 1 | 2 | 3 | 4
  code: string
  source: 'pulsec-check' | 'pulsec-lint' | 'pulsec-analyzer'
  message: string
  tags?: 1[]
  relatedInformation?: { location: { uri: string; range: Range }; message: string }[]
}

export interface LintFix {
  diagnostic: LspDiagnostic
  /** Offsets into the document text. */
  start: number
  end: number
  newText: string
}

export interface EngineOptions {
  check?: boolean
  lint?: boolean
  analyzer?: boolean
  tsconfig?: string
  lintOptions?: LintProjectOptions
  /** Whether `nativeSource` may run `pulsec-check-c`. Defaults to true. */
  native?: boolean
  roots?: readonly string[]
  log?: (message: string) => void
}

/** `native` is `pulsec-check-c`, and `ts` a TypeScript program. */
export type Backend = 'native' | 'ts'

export interface SourceResult {
  diagnostics: LspDiagnostic[]
  fixes: LintFix[]
  /** What produced the result. */
  backend?: Backend
}

// Keep overlay dependencies alive only while the corresponding result is retained.
const relatedPaths = new WeakMap<SourceResult, ReadonlySet<string>>()

/** Includes locations temporarily hidden by edits to their declarations. */
export function dependsOnOverlay(result: SourceResult, path: string): boolean {
  return relatedPaths.get(result)?.has(pathKey(path)) ?? false
}

/** Returns the path of a `file:` URI. Every other scheme is left alone. */
export function uriToPath(uri: string): string | undefined {
  if (!/^file:/i.test(uri)) return undefined
  try {
    const path = fileURLToPath(uri)
    return path.includes('\0') ? undefined : resolve(path)
  } catch {
    return undefined
  }
}

const contains = (root: string, file: string): boolean => {
  const path = relative(root, file)
  return path !== '..' && !path.startsWith('..' + sep) && pathKey(resolve(root, path)) === pathKey(file)
}

/** By `ts.DiagnosticCategory`: warning, error, suggestion, message. */
const SEVERITY = [2, 1, 4, 3] as const

const needsTypes = (rule: Rule): boolean => !('typed' in rule) || rule.typed !== false

function addLint(result: SourceResult, document: TextDocument, item: NativeLintDiagnostic): void {
  const diagnostic: LspDiagnostic = {
    range: document.rangeAt(item.start, item.end),
    severity: item.ruleId === 'parse-error' ? 1 : 2,
    code: item.ruleId,
    source: 'pulsec-lint',
    message: item.message,
  }
  result.diagnostics.push(diagnostic)
  if (item.fix) {
    const { start, end, text } = item.fix
    result.fixes.push({ diagnostic, start, end, newText: text })
  }
}

function nativeResult(document: TextDocument, { types, lint }: NativeFindings): SourceResult {
  const result: SourceResult = { diagnostics: [], fixes: [], backend: 'native' }
  for (const { start, end, code, severity, message, related } of types) {
    result.diagnostics.push({
      range: document.rangeAt(start, end),
      severity,
      code: 'TS' + code,
      source: 'pulsec-check',
      message,
      ...(related.length ? { relatedInformation: related } : {}),
    })
  }
  for (const item of lint) addLint(result, document, item)
  return result
}

const messageOf = (d: TsTypes.DiagnosticRelatedInformation): string =>
  compiler().flattenDiagnosticMessageText(d.messageText, '\n')

/** An unreadable tsconfig is thrown as an error that carries the diagnostics. */
function carriedDiagnostics(error: unknown): readonly TsTypes.Diagnostic[] {
  const diagnostics = (error as { diagnostics?: readonly TsTypes.Diagnostic[] } | null)?.diagnostics
  if (!diagnostics) throw error
  return diagnostics
}

export function createDiagnosticsEngine(options: EngineOptions = {}) {
  const log = options.log ?? (() => {})
  const roots = (options.roots ?? []).map((root) => resolve(root))
  const graphs = new Map<string, ProjectGraph>()
  const overlays = new Map<string, string>()
  const programs = new ProgramCache()
  const native = new NativeChecker()

  const rootOf = (file: string): string | undefined =>
    roots.filter((root) => contains(root, file)).sort((a, b) => b.length - a.length)[0]

  function graphFor(file: string): ProjectGraph {
    // Outside every workspace folder, the nearest package or project directory is the root.
    let root = rootOf(file)
    if (!root && !roots.length) {
      const marker =
        findUp(dirname(file), 'tsconfig.json', undefined) ?? findUp(dirname(file), 'package.json', undefined)
      root = marker && dirname(marker)
    }
    const key = root ?? ''
    let graph = graphs.get(key)
    if (!graph) {
      graph = new ProjectGraph(root, createGraphLookup)
      graphs.set(key, graph)
      for (const [path, text] of overlays) graph.setOverlay(path, text)
    }
    return graph
  }

  function isolated(engine: string, run: () => void): boolean {
    try {
      run()
      return true
    } catch (error) {
      log(`${engine}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /** The project of each file, for as long as no configuration changes. */
  function createProjectLookup(): (file: string) => string | undefined {
    const locator = new ProjectLocator()
    return (file) => options.tsconfig ?? locator.tsconfigFor(file, rootOf(file))
  }

  const configInputs = new Set<string>()
  const visitedProjects = new Set<string>()
  let incompleteTracking = false
  const isConfigInput = (file: string): boolean =>
    (incompleteTracking && /\.json$/i.test(file)) || configInputs.has(pathKey(resolve(file)))

  // Let TypeScript resolve JSONC, package-based extends and reference paths without scanning sources.
  function trackProject(project: string): void {
    const file = resolve(project)
    const key = pathKey(file)
    if (visitedProjects.has(key)) return
    visitedProjects.add(key)
    configInputs.add(key)
    const ts = compiler()
    const parsed = ts.getParsedCommandLineOfConfigFile(file, undefined, {
      ...ts.sys,
      readDirectory: () => [],
      fileExists(path) {
        configInputs.add(pathKey(resolve(path)))
        return ts.sys.fileExists(path)
      },
      readFile(path) {
        configInputs.add(pathKey(resolve(path)))
        return ts.sys.readFile(path)
      },
      onUnRecoverableConfigFileDiagnostic() {}, // The checker reports configuration errors.
    })
    // An empty source search produces TS18003 even for valid projects.
    if (!parsed || parsed.errors.some((error) => error.code !== 18003)) incompleteTracking = true
    for (const reference of parsed?.projectReferences ?? []) trackProject(ts.resolveProjectReferencePath(reference))
  }

  function createGraphLookup(): (file: string) => string | undefined {
    const lookup = createProjectLookup()
    const directories = new Set<string>()
    return (file) => {
      const project = lookup(file)
      const directory = dirname(file)
      if (project && !directories.has(directory)) {
        directories.add(directory)
        // A sibling reference can start including this file and change the selected project.
        const root = options.tsconfig ?? findUp(directory, 'tsconfig.json', rootOf(file))
        if (root && !isolated('tsconfig', () => trackProject(root))) incompleteTracking = true
      }
      return project
    }
  }

  function reset(): void {
    incompleteTracking = false
    configInputs.clear()
    visitedProjects.clear()
    for (const graph of graphs.values()) graph.reset()
    programs.clear()
  }

  function filesChanged(files: readonly string[]): void {
    if (files.some(isConfigInput)) return reset()
    for (const graph of graphs.values()) isolated('analyzer', () => graph.refresh(...files))
  }

  const tsconfigFor = (file: string): string | undefined => createProjectLookup()(file)

  function relatedInformation(
    items: readonly TsTypes.DiagnosticRelatedInformation[] | undefined,
    document: TextDocument,
    file: string,
    paths: Set<string>,
  ): LspDiagnostic['relatedInformation'] {
    const result: NonNullable<LspDiagnostic['relatedInformation']> = []
    for (const item of items ?? []) {
      if (!item.file) continue
      const path = resolve(item.file.fileName)
      const current = pathKey(path) === pathKey(file)
      if (!current) paths.add(pathKey(path))
      // The offsets count in the text that was checked, and the editor shows the location in its buffer.
      const { text } = item.file
      const buffer = current ? document.text : (overlays.get(pathKey(path)) ?? text)
      const start = item.start ?? 0
      const range = rangeInBuffer(text, buffer, start, start + (item.length ?? 0))
      if (!range) continue
      result.push({
        location: {
          uri: current ? document.uri : pathToFileURL(path).href,
          range,
        },
        message: messageOf(item),
      })
    }
    return result.length ? result : undefined
  }

  /** `covered` is false when the project leaves the file out of type checking. */
  function check(
    document: TextDocument,
    file: string,
    tsconfig: string | undefined,
    paths: Set<string>,
  ): { covered: boolean; diagnostics: LspDiagnostic[] } {
    let covered = true
    let all: readonly TsTypes.Diagnostic[]
    try {
      all = programDiagnostics(programs.programFor(file, document.text, tsconfig), file)
    } catch (error) {
      all = carriedDiagnostics(error)
    }
    const found = all.filter((d) => {
      // Checking a JavaScript buffer makes it a root file, which a project without `allowJs`
      // rejects with TS6504. That is an artifact of the request, not a problem of the project.
      if (d.code === 6504 && /\.[cm]?jsx?$/i.test(file) && pathKey(messageOf(d)).includes(`'${pathKey(file)}'`)) {
        covered = false
        return false
      }
      return true
    })
    const diagnostics = found.map((d): LspDiagnostic => {
      const start = d.start ?? 0
      const related = relatedInformation(d.relatedInformation, document, file, paths)
      return {
        range: document.rangeAt(start, start + (d.length ?? 0)),
        severity: SEVERITY[d.category],
        code: 'TS' + d.code,
        source: 'pulsec-check',
        message: messageOf(d),
        ...(related ? { relatedInformation: related } : {}),
      }
    })
    return { covered, diagnostics }
  }

  function lint(document: TextDocument, file: string, tsconfig: string | undefined): ReturnType<typeof lintText> {
    const config: (LintProjectOptions & { program?: TsTypes.Program }) | undefined = options.lintOptions
    const rules = config?.rules ?? recommended
    const project = options.tsconfig ?? config?.tsconfig ?? tsconfig
    let program = config?.program
    if (!program && rules.some(needsTypes)) {
      try {
        // After a type check with the same tsconfig, this is the program that was just checked.
        program = programs.programFor(file, document.text, project)
      } catch {
        // `lintText` fails the same way, and knows what it can do without a compiler.
      }
    }
    return lintText(document.text, { ...config, rules, tsconfig: project, fileName: file, program })
  }

  return {
    /** Keep the module graph in step with an editor buffer. */
    setOverlay(file: string, text: string): void {
      const key = pathKey(file)
      overlays.set(key, text)
      for (const graph of graphs.values()) isolated('analyzer', () => graph.setOverlay(key, text))
    },
    removeOverlay(file: string): void {
      const key = pathKey(file)
      overlays.delete(key)
      for (const graph of graphs.values()) isolated('analyzer', () => graph.removeOverlay(key))
    },
    isConfigInput,
    fileChanged(file: string): void {
      filesChanged([file])
    },
    filesChanged,
    reset,

    /**
     * What `source` reports, from `pulsec-check-c` and without blocking. It reads the disk, so this
     * only works for a document without unsaved changes. Undefined, at once or later, means that
     * `source` has to be asked: the document is not eligible, the checker is missing or declined the
     * project, or `signal` was aborted. Type diagnostics start where `source` puts them, but span
     * only the first token.
     */
    nativeSource(
      document: TextDocument,
      signal: AbortSignal = new AbortController().signal,
    ): Promise<SourceResult | undefined> | undefined {
      const file = uriToPath(document.uri)
      const config: (LintProjectOptions & { program?: TsTypes.Program }) | undefined = options.lintOptions
      if (options.native === false || !file || config?.program) return undefined
      const check = options.check !== false
      const rules = options.lint === false ? [] : (config?.rules ?? recommended)
      // `source` logs what is wrong with the rules.
      if (!Array.isArray(rules) || !rules.every((rule) => typeof rule === 'object' && rule !== null)) return undefined
      // Without types, `source` only parses the document.
      if (!check && !rules.some(needsTypes)) return undefined
      let tsconfig: string | undefined
      isolated('tsconfig', () => (tsconfig = tsconfigFor(file)))
      const lintProject = options.tsconfig ?? config?.tsconfig ?? tsconfig
      if ((check && !tsconfig) || (rules.length && !lintProject)) return undefined
      // The caller may update its document in the meantime.
      const snapshot = new TextDocument(document.uri, document.version, document.text)
      const paths = new Set<string>()
      return native
        .inspect(
          {
            document: snapshot,
            file,
            ...(check ? { check: tsconfig } : {}),
            ...(rules.length ? { lint: { tsconfig: lintProject!, rules } } : {}),
            bufferOf: (path) => {
              paths.add(pathKey(path))
              return overlays.get(pathKey(path))
            },
          },
          signal,
        )
        ?.then((findings) => {
          if (!findings) return findings
          const result = nativeResult(snapshot, findings)
          if (paths.size) relatedPaths.set(result, paths)
          return result
        })
    },

    /** Type and lint diagnostics. They depend on this buffer and on the files on disk. */
    source(document: TextDocument): SourceResult {
      const result: SourceResult = { diagnostics: [], fixes: [], backend: 'ts' }
      const file = uriToPath(document.uri)
      if (!file || !isSourceFile(file)) return result
      programs.beginRequest()
      let tsconfig: string | undefined
      isolated('tsconfig', () => (tsconfig = tsconfigFor(file)))
      let checked = false
      if (options.check !== false) {
        isolated('pulsec-check', () => {
          const paths = new Set<string>()
          const { covered, diagnostics } = check(document, file, tsconfig, paths)
          if (paths.size) relatedPaths.set(result, paths)
          result.diagnostics.push(...diagnostics)
          checked = covered
        })
      }
      if (options.lint !== false) {
        isolated('pulsec-lint', () => {
          for (const item of lint(document, file, tsconfig)) {
            // The type checker already reports syntax errors.
            if (checked && item.ruleId === 'parse-error') continue
            addLint(result, document, item)
          }
        })
      }
      return result
    },

    /**
     * Module graph diagnostics. They follow unsaved changes of every buffer registered with
     * `setOverlay`, and this query changes none of them. When `document` differs from the registered
     * buffer of its file (another URI of the same file), ranges refer to the registered one.
     */
    modules(document: TextDocument): LspDiagnostic[] {
      const file = uriToPath(document.uri)
      const diagnostics: LspDiagnostic[] = []
      if (options.analyzer === false || !file || !isSourceFile(file)) return diagnostics
      const active = overlays.get(pathKey(file))
      const target =
        active === undefined || active === document.text ? document : new TextDocument(document.uri, 0, active)
      const add = (code: string, start: number, end: number, severity: 2 | 4, message: string) =>
        diagnostics.push({
          range: target.rangeAt(start, end),
          severity,
          code,
          source: 'pulsec-analyzer',
          message,
          ...(severity === 4 ? { tags: [1 as const] } : {}),
        })
      isolated('pulsec-analyzer', () => {
        const graph = graphFor(file)
        for (const cycle of graph.cycles(file)) {
          const path = cycle.files.map((f) => graph.displayName(f)).join(' -> ')
          add('pulsec/no-circular-dependency', cycle.start, cycle.end, 2, `Circular dependency: ${path}`)
        }
        for (const { name, start, end } of graph.unusedImports(file)) {
          add('pulsec/no-unused-import', start, end, 4, `'${name}' is imported but never used.`)
        }
        for (const { name, start, end } of graph.unusedExports(file)) {
          add('pulsec/no-unused-export', start, end, 4, `Export '${name}' is not imported by any module.`)
        }
      })
      return diagnostics
    },
  }
}

export type DiagnosticsEngine = ReturnType<typeof createDiagnosticsEngine>

/** One-shot diagnostics of a buffer that stands for `uri`. */
export function diagnoseDocument(
  uri: string,
  text: string,
  options: EngineOptions = {},
): LspDiagnostic[] {
  const engine = createDiagnosticsEngine(options)
  const document = new TextDocument(uri, 0, text)
  const file = uriToPath(uri)
  if (file) engine.setOverlay(file, text)
  return [...engine.source(document).diagnostics, ...engine.modules(document)]
}
