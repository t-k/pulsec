import { ts, compiler, compilerInfo, compilerHost, stripBom, sourceOffset } from './compiler.mjs'
import {
  detectTs7Native,
  collectTs7Probes,
  probesMatch,
  runTs7Tsc,
  runTs7TscDetailed,
  resolveTsconfigPath,
  resolveNativeCheckCBin,
  type Diagnostic,
  type DiagnosticCategory,
  type ProbeEntry,
  type Ts7Options,
} from './ts7-native.mjs'
import { dirname, resolve, join } from 'node:path'
import { hash, randomUUID } from 'node:crypto'
import {
  readFileSync,
  statSync,
  realpathSync,
  readdirSync,
  mkdirSync,
  writeFileSync,
  renameSync,
  rmSync,
} from 'node:fs'
import type TsTypes from 'typescript'

export { ts, compiler, compilerInfo, compilerHost, stripBom, sourceOffset, resolveNativeCheckCBin }
export type { Diagnostic, DiagnosticCategory, ProbeEntry, Ts7Options }

export interface Stats {
  hits: number
  misses: number
  programs: number
  reusedFiles: number
}

export interface ProjectOptions extends Ts7Options {
  tsconfig?: string
  cacheDir?: string
}

export interface ParsedProject {
  rootNames: string[]
  options: TsTypes.CompilerOptions
  configFileParsingDiagnostics?: TsTypes.Diagnostic[]
  projectReferences?: readonly TsTypes.ProjectReference[]
}

export interface Session {
  run<T>(
    input: readonly string[],
    mode: unknown,
    evaluate: (program: TsTypes.Program) => T,
    cacheable?: boolean,
    overlay?: Map<string, string>,
  ): T
  readonly stats: Stats
}

interface DirEntries {
  files: string[]
  directories: string[]
  symlinks?: string[]
}

interface SnapshotRecord {
  probes: ProbeEntry[]
  results: unknown[]
}

interface SourceCacheEntry {
  source: TsTypes.SourceFile
  format: string
}

interface SessionState {
  base: string
  config?: string
  sources?: Map<string, SourceCacheEntry>
  program?: TsTypes.Program
  probes: ProbeEntry[]
  memory: Map<string, unknown>
}

interface InternalTsMatchFiles {
  matchFiles(
    path: string,
    extensions: readonly string[] | undefined,
    excludes: readonly string[] | undefined,
    includes: readonly string[] | undefined,
    useCaseSensitiveFileNames: boolean,
    currentDirectory: string,
    depth: number | undefined,
    getFileSystemEntries: (path: string) => DirEntries,
    realpath: (path: string) => string,
  ): string[]
}

interface DiagnosticCarrier {
  diagnostics?: TsTypes.Diagnostic[]
}

const digest = (data: string | Uint8Array): string => hash('sha256', data, 'hex')
const keyOf = (value: unknown): string => digest(JSON.stringify(value))

function entries(path: string): DirEntries {
  const files: string[] = []
  const directories: string[] = []
  const symlinks: string[] = []
  for (const entry of readdirSync(path || '.', { withFileTypes: true })) {
    const linked = entry.isSymbolicLink()
    if (linked) symlinks.push(entry.name)
    const info = linked ? statSync(join(path, entry.name), { throwIfNoEntry: false }) : entry
    // Snapshot files cannot be project roots. Counting them would invalidate the cache on every first write.
    if (info?.isFile() && !/^\.pulsec-[0-9a-f]{64}\.snapshot$/.test(entry.name)) files.push(entry.name)
    if (info?.isDirectory()) directories.push(entry.name)
  }
  return { files: files.sort(), directories: directories.sort(), symlinks: symlinks.length ? symlinks.sort() : undefined }
}

function query(kind: string, path: string): unknown {
  try {
    switch (kind) {
      case 'readFile':
        return statSync(path, { throwIfNoEntry: false })?.isFile() ? readFileSync(path) : undefined
      case 'directoryExists':
        return !!statSync(path, { throwIfNoEntry: false })?.isDirectory()
      case 'fileExists':
        return !!statSync(path, { throwIfNoEntry: false })?.isFile()
      case 'realpath':
        return realpathSync.native(path)
      case 'entries':
        return entries(path)
      case 'getDirectories':
        return entries(path).directories
      case 'getEnvironmentVariable':
        return process.env[path] ?? ''
      default:
        throw new Error('Unknown probe')
    }
  } catch (error) {
    if (kind === 'entries' || kind === 'getDirectories')
      return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? null : undefined
    if (kind === 'directoryExists' || kind === 'fileExists') return false
    return undefined
  }
}

function fingerprint(value: unknown): string | boolean {
  if (value === undefined) return false
  if (Buffer.isBuffer(value)) return digest(value)
  if (typeof value === 'boolean') return value
  return keyOf([value])
}

function valid(probes: readonly ProbeEntry[]): boolean {
  return probes.every(([kind, path, expected]) => {
    const value = query(kind, path)
    if ((kind === 'realpath' || kind === 'entries' || kind === 'getDirectories') && value === undefined) return false
    return fingerprint(value) === expected
  })
}

function decode(bytes: Buffer | undefined): string | undefined {
  if (!bytes) return
  if (bytes[0] === 255 && bytes[1] === 254) return bytes.toString('utf16le', 2)
  if (bytes[0] === 254 && bytes[1] === 255)
    return Buffer.from(bytes.subarray(2, bytes.length & ~1))
      .swap16()
      .toString('utf16le')
  return bytes.toString('utf8')
}

function observe(overlay?: Map<string, string>) {
  const probes: ProbeEntry[] = []
  const memo = new Map<string, unknown>()
  function get(kind: string, path: string): unknown {
    if (overlay) {
      const full = resolve(path)
      if (kind === 'fileExists' && overlay.has(full)) return true
      if (kind === 'directoryExists') {
        for (const file of overlay.keys()) {
          for (let parent = dirname(file); parent !== dirname(parent); parent = dirname(parent)) {
            if (parent === full) return true
          }
        }
      }
    }
    const key = kind + '\0' + path
    if (!memo.has(key)) {
      const value = query(kind, path)
      probes.push([kind, path, fingerprint(value)])
      if (kind === 'entries' && value == null) memo.set(key, { files: [], directories: [] })
      else if (kind === 'getDirectories' && value == null) memo.set(key, [])
      else memo.set(key, kind === 'realpath' && value === undefined ? path : value)
    }
    return memo.get(key)
  }
  function track<H extends TsTypes.System | TsTypes.CompilerHost>(host: H): H {
    const rec = host as unknown as Record<string, unknown>
    for (const kind of [
      'fileExists',
      'directoryExists',
      'realpath',
      'getDirectories',
      'getEnvironmentVariable',
    ]) {
      if (rec[kind]) rec[kind] = (path: string) => get(kind, path)
    }
    rec.readFile = (path: string) => {
      if (overlay?.has(resolve(path))) return overlay.get(resolve(path))
      const text = decode(get('readFile', path) as Buffer | undefined)
      return /\.[cm]?[jt]sx?$/i.test(path) ? text : text?.replace(/^\uFEFF/, '')
    }
    rec.readDirectory = (
      path: string,
      ext?: readonly string[],
      exclude?: readonly string[],
      include?: readonly string[],
      depth?: number,
    ) =>
      (ts as unknown as InternalTsMatchFiles).matchFiles(
        path,
        ext,
        exclude,
        include,
        ts.sys.useCaseSensitiveFileNames,
        process.cwd(),
        depth,
        (p) => get('entries', p) as DirEntries,
        (p) => get('realpath', p) as string,
      )
    return host
  }
  return { probes, track }
}

export function parseProject(
  files: readonly string[],
  options: ProjectOptions = {},
  system: TsTypes.System = compiler().sys,
): ParsedProject {
  compiler()
  const rootNames = files.map((f) => resolve(f))
  if (!options.tsconfig)
    return {
      rootNames,
      options: {
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.NodeNext,
        allowJs: true,
        jsx: ts.JsxEmit.Preserve,
        strict: true,
        noEmit: true,
        types: [],
      },
    }
  let path = resolve(options.tsconfig)
  if (system.directoryExists(path)) path = join(path, 'tsconfig.json')
  const parsed = ts.getParsedCommandLineOfConfigFile(
    path,
    { noEmit: true },
    {
      ...system,
      onUnRecoverableConfigFileDiagnostic(d: TsTypes.Diagnostic) {
        throw Object.assign(new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')), {
          diagnostics: [d],
        })
      },
    },
  )
  if (!parsed) {
    throw new Error(`Cannot parse tsconfig file: ${path}`)
  }
  const errors = parsed.errors.filter((d) => !(rootNames.length && d.code === 18003))
  return {
    rootNames: [...new Set([...parsed.fileNames, ...rootNames])],
    options: parsed.options,
    configFileParsingDiagnostics: errors,
    projectReferences: parsed.projectReferences,
  }
}

function load(path: string, key: string): SnapshotRecord | undefined {
  try {
    const { record, checksum } = JSON.parse(readFileSync(path, 'utf8')) as {
      record: SnapshotRecord
      checksum: string
    }
    if (keyOf([key, record]) === checksum && Array.isArray(record.results) && valid(record.probes))
      return record
  } catch {}
  return undefined
}

function save(path: string, key: string, record: SnapshotRecord): void {
  const tmp = path + '.' + randomUUID()
  try {
    writeFileSync(tmp, JSON.stringify({ record, checksum: keyOf([key, record]) }), {
      flag: 'wx',
      mode: 0o600,
    })
    renameSync(tmp, path)
  } catch {
    try {
      rmSync(tmp, { force: true })
    } catch {}
  }
}

export function createSession(options: ProjectOptions = {}): Session {
  let state: SessionState | undefined
  const stats: Stats = { hits: 0, misses: 0, programs: 0, reusedFiles: 0 }
  function run<T>(
    input: readonly string[],
    mode: unknown,
    evaluate: (program: TsTypes.Program) => T,
    cacheable = true,
    overlay?: Map<string, string>,
  ): T {
    if (overlay) cacheable = false
    const files = [...new Set(input.map((f) => resolve(f)))]
    const ts7 =
      !overlay && mode === 'check' && !(options.tsconfig && files.length > 0)
        ? detectTs7Native(options, files)
        : null
    if (ts7) {
      const tsconfigResolved = resolveTsconfigPath(options.tsconfig)
      const base = keyOf([
        'check-ts7-30',
        ts7.version,
        ts7.tscPath,
        process.platform,
        process.cwd(),
        tsconfigResolved,
        files,
      ])
      const key = keyOf([base, mode])
      let path: string | undefined
      if (cacheable && options.cacheDir) {
        try {
          mkdirSync(options.cacheDir, { recursive: true })
          path = join(options.cacheDir, '.pulsec-' + key + '.snapshot')
        } catch {}
      }
      const current = state?.base === base && valid(state.probes)
      if (current && cacheable && state && state.memory.has(key)) {
        stats.hits++
        return structuredClone(state.memory.get(key)) as T
      }
      if (path && !current) {
        const record = load(path, key)
        if (record) {
          stats.hits++
          state = { base, probes: record.probes, memory: new Map([[key, structuredClone(record.results)]]) }
          return structuredClone(record.results) as T
        }
      }
      stats.misses++
      const pre = collectTs7Probes(files, options, ts7, [])
      const runStartMs = performance.timeOrigin + performance.now()
      const { diagnostics: results, listedFiles, listFailed } = runTs7TscDetailed(files, options, ts7)
      const extraFiles = results.map((d) => d.fileName).filter((f): f is string => Boolean(f))
      const post = collectTs7Probes(files, options, ts7, extraFiles, process.cwd(), listedFiles)
      const preTargets = new Set(pre.probes.map(([k, t]) => k + '\0' + t))
      // A deleted manifest or lookup directory leaves only its parent directory as evidence of the change.
      const listedStable = post.probes.every(([kind, target]) => {
        if (preTargets.has(kind + '\0' + target)) return true
        try {
          const st = statSync(target, { throwIfNoEntry: false })
            ?? ((kind === 'fileExists' && target === join(dirname(target), 'package.json')) ||
                (kind === 'entries' && target === join(dirname(target), 'node_modules'))
              ? statSync(dirname(target), { throwIfNoEntry: false })
              : undefined)
          return st && st.mtimeMs < runStartMs && st.ctimeMs < runStartMs
        } catch {
          return false
        }
      })
      // Unresolved modules and missing project-reference outputs are absent from --listFiles.
      const canCache = cacheable && !listFailed && !results.some(d => [2307, 2792, 2834, 2835, 2882, 5097, 6305, 7016, 2688].includes(d.code)) && post.complete && listedStable && probesMatch(pre.probes, post.probes)
      if (canCache) {
        state = { base, probes: post.probes, memory: new Map([[key, structuredClone(results)]]) }
        if (path) save(path, key, { probes: post.probes, results })
      } else {
        state = undefined
      }
      return structuredClone(results) as T
    }
    const { version, path: compilerPath } = compilerInfo()
    const base = keyOf([
      'check-2',
      version,
      compilerPath,
      process.platform,
      process.cwd(),
      options.tsconfig,
      files,
    ])
    const key = keyOf([base, mode])
    let path: string | undefined
    if (cacheable && options.cacheDir) {
      try {
        mkdirSync(options.cacheDir, { recursive: true })
        path = join(options.cacheDir, '.pulsec-' + key + '.snapshot')
      } catch {}
    }
    const current = !overlay && state?.base === base && valid(state.probes)
    if (current && cacheable && state && state.memory.has(key)) {
      stats.hits++
      return structuredClone(state.memory.get(key)) as T
    }
    if (path && (!current || !state?.program)) {
      const record = load(path, key)
      if (record) {
        stats.hits++
        state = { base, probes: record.probes, memory: new Map([[key, structuredClone(record.results)]]) }
        return record.results as T
      }
    }
    stats.misses++
    if (!current || !state?.program) {
      const { track, probes } = observe(overlay)
      const config = parseProject(files, options, track({ ...compiler().sys }))
      const host = stripBom(track(compilerHost(config.options)))
      const configKey = keyOf([config.rootNames, config.options, config.projectReferences])
      const sources = new Map<string, SourceCacheEntry>()
      const prior = state?.base === base && state.config === configKey ? state.sources : null
      const parse = host.getSourceFile
      host.getSourceFile = (
        filePath: string,
        languageVersionOrOptions: TsTypes.ScriptTarget | TsTypes.CreateSourceFileOptions,
        onError?: (message: string) => void,
        force?: boolean,
      ) => {
        const before = prior?.get(filePath)
        const format = JSON.stringify(languageVersionOrOptions)
        let source: TsTypes.SourceFile | undefined
        if (
          before &&
          !force &&
          before.format === format &&
          host.readFile(filePath) === before.source.text &&
          Number(host.hasBom(filePath)) === sourceOffset(before.source)
        ) {
          source = before.source
          stats.reusedFiles++
        } else {
          source = parse(filePath, languageVersionOrOptions, onError, force)
        }
        if (source) sources.set(filePath, { source, format })
        return source
      }
      const program = ts.createProgram({ ...config, host })
      stats.programs++
      state = { base, config: configKey, sources, program, probes, memory: new Map() }
    }
    const results = evaluate(state.program!)
    if (overlay) {
      state = undefined
    } else if (cacheable && state) {
      state.memory.set(key, structuredClone(results))
      if (path) save(path, key, { probes: state.probes, results: results as unknown[] })
    }
    return results
  }
  return {
    run,
    get stats() {
      return { ...stats }
    },
  }
}

function diagnostic(d: TsTypes.Diagnostic | TsTypes.DiagnosticRelatedInformation): Diagnostic {
  const tsMod = compiler()
  const info: Diagnostic = {
    code: d.code,
    category: tsMod.DiagnosticCategory[d.category].toLowerCase() as DiagnosticCategory,
    message: tsMod.flattenDiagnosticMessageText(d.messageText, '\n'),
  }
  if (d.file && d.start != null) {
    const pos = d.file.getLineAndCharacterOfPosition(d.start)
    Object.assign(info, {
      fileName: resolve(d.file.fileName),
      start: d.start,
      length: d.length,
      line: pos.line + 1,
      column: pos.character + 1,
    })
  }
  if ('relatedInformation' in d && d.relatedInformation) {
    info.related = d.relatedInformation.map(diagnostic)
  }
  return info
}

function evaluate(program: TsTypes.Program): Diagnostic[] {
  return compiler().getPreEmitDiagnostics(program).map(diagnostic)
}

function diagnostics(fn: () => Diagnostic[]): Diagnostic[] {
  try {
    return fn()
  } catch (e: unknown) {
    if (typeof e === 'object' && e !== null && 'diagnostics' in e) {
      const carrier = e as DiagnosticCarrier
      if (carrier.diagnostics) return carrier.diagnostics.map(diagnostic)
    }
    throw e
  }
}

export function checkSession(
  session: Session,
  files: readonly string[],
  options: ProjectOptions,
): Diagnostic[] {
  if (!files.length && !options.tsconfig) throw new Error('Specify input files or a tsconfig')
  return diagnostics(() => session.run(files, 'check', evaluate))
}

export function checkOverlay(options: ProjectOptions, path: string, text: string): Diagnostic[] {
  return diagnostics(() =>
    createSession(options).run([path], 'text', evaluate, false, new Map([[path, text]])),
  )
}

export function checkOnce(files: readonly string[], options: ProjectOptions): Diagnostic[] {
  if (!files.length && !options.tsconfig) throw new Error('Specify input files or a tsconfig')
  const ts7 = !(options.tsconfig && files.length > 0) ? detectTs7Native(options, files) : null
  if (ts7) return runTs7Tsc(files, options, ts7)
  return diagnostics(() => {
    const config = parseProject(files, options)
    return evaluate(ts.createProgram(config))
  })
}
