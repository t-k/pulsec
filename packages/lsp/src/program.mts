// TypeScript programs that survive from one edit to the next. A program contains one unsaved buffer;
// every other file comes from disk. Whatever a program read from disk is recorded and compared with
// the disk before the program is used again, so no file watcher has to be trusted.
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync, type Stats } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type TsTypes from 'typescript'
import { compiler, compilerHost, parseProject, stripBom } from '@pulsec/check/runtime'

export const toPosix = (path: string): string => path.replaceAll('\\', '/')

type TsModule = typeof TsTypes

interface Listing {
  files: string[]
  directories: string[]
  /** What a link points to can change without changing the directory. */
  hasLinks: boolean
}

interface MatchFiles {
  matchFiles(
    path: string,
    extensions: readonly string[] | undefined,
    excludes: readonly string[] | undefined,
    includes: readonly string[] | undefined,
    useCaseSensitiveFileNames: boolean,
    currentDirectory: string,
    depth: number | undefined,
    getFileSystemEntries: (path: string) => Listing,
    realpath: (path: string) => string,
  ): string[]
}

/** Timestamps of some file systems are this coarse, so younger ones do not prove anything. */
const TIMESTAMP_GRANULARITY_MS = 2000
/** One program is kept for each tsconfig that was used recently. */
const MAX_PROJECTS = 4
/** Answers that edits may add (every half-typed import path leaves some) before a fresh start. */
const MAX_EXTRA_ANSWERS = 2000

const stat = (path: string): Stats | undefined => {
  try {
    return statSync(path, { throwIfNoEntry: false })
  } catch {
    return undefined
  }
}

/** Identifies the state of a file or directory. Undefined when it is missing or too young to tell. */
function stampOf(path: string): string | undefined {
  const now = Date.now()
  const info = stat(path)
  if (!info || Math.max(info.mtimeMs, info.ctimeMs) > now - TIMESTAMP_GRANULARITY_MS) return undefined
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join()
}

/** A value read from disk, with a cheap way to find out whether it is still what the disk says. */
class Stamped<T> {
  value: T
  private stamp: string | undefined
  private readonly path: string
  private readonly read: (path: string) => T
  private readonly same: (a: T, b: T) => boolean
  private readonly stampable: (value: T) => boolean

  constructor(
    path: string,
    read: (path: string) => T,
    same: (a: T, b: T) => boolean,
    stampable: (value: T) => boolean,
  ) {
    this.path = path
    this.read = read
    this.same = same
    this.stampable = stampable
    // The stamp is taken before reading: a write in between makes it outdated, not wrong.
    const stamp = stampOf(path)
    this.value = read(path)
    this.stamp = stampable(this.value) ? stamp : undefined
  }

  /** Whether the value is unchanged. A changed one is replaced. */
  revalidate(): boolean {
    const stamp = stampOf(this.path)
    if (stamp !== undefined && stamp === this.stamp) return true
    const value = this.read(this.path)
    const unchanged = this.same(this.value, value)
    if (!unchanged) this.value = value
    this.stamp = this.stampable(this.value) ? stamp : undefined
    return unchanged
  }
}

function decode(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString('utf16le', 2)
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return Buffer.from(bytes.subarray(2, bytes.length & ~1)).swap16().toString('utf16le')
  }
  return bytes.toString('utf8')
}

function readText(path: string): string | undefined {
  try {
    return decode(readFileSync(path))
  } catch {
    return undefined
  }
}

function readListing(path: string): Listing {
  const listing: Listing = { files: [], directories: [], hasLinks: false }
  try {
    for (const entry of readdirSync(path || '.', { withFileTypes: true })) {
      const link = entry.isSymbolicLink()
      if (link) listing.hasLinks = true
      const info = link ? stat(join(path, entry.name)) : entry
      if (info?.isFile()) listing.files.push(entry.name)
      if (info?.isDirectory()) listing.directories.push(entry.name)
    }
  } catch {
    return { files: [], directories: [], hasLinks: false }
  }
  listing.files.sort()
  listing.directories.sort()
  return listing
}

const sameNames = (a: string[], b: string[]): boolean => a.length === b.length && a.every((name, i) => name === b[i])

/** The directory of probed paths: one look at it vouches for what was found out about its entries. */
class ProbedDirectory {
  /** Whether the entries were the same at the last two revalidations. */
  unchanged = false
  private readonly path: string
  private stamp: string | undefined
  private location: string | undefined

  constructor(path: string) {
    this.path = path
    // Taken before any entry is probed, for the same reason as in `Stamped`.
    this.stamp = stampOf(path)
  }

  realpath(): string {
    return (this.location ??= realpath(this.path).value)
  }

  revalidate(): void {
    const { stamp, location } = this
    this.stamp = stampOf(this.path)
    this.location = undefined
    this.unchanged =
      stamp !== undefined && stamp === this.stamp && (location === undefined || location === this.realpath())
  }
}

interface Finding<T> {
  value: T
  /** Whether it stays the same for as long as the directory of the path does. */
  settled: boolean
}

interface Answer<T> {
  path: string
  value: T
  /** Without one, the disk has to be asked again every time. */
  vouchedBy: ProbedDirectory | undefined
}

type Probe<T> = (path: string, directory: ProbedDirectory) => Finding<T>

/** What a link points to can change without changing the directory of the link. */
function probeKind(path: string, matches: (info: Stats) => boolean): Finding<boolean> {
  let info: Stats | undefined
  try {
    info = lstatSync(path, { throwIfNoEntry: false })
  } catch {
    return { value: false, settled: false }
  }
  const linked = !!info?.isSymbolicLink()
  if (linked) info = stat(path)
  return { value: !!info && matches(info), settled: !linked }
}

const probeFile: Probe<boolean> = (path) => probeKind(path, (info) => info.isFile())
const probeDirectory: Probe<boolean> = (path) => probeKind(path, (info) => info.isDirectory())

function realpath(path: string): { value: string; found: boolean } {
  try {
    return { value: realpathSync.native(path), found: true }
  } catch {
    return { value: path, found: false }
  }
}

/** Equal for every spelling of a path that the platform treats alike. */
export const pathKey = (path: string, platform: string = process.platform): string => {
  const posix = toPosix(path)
  return platform === 'win32' ? posix.toLowerCase() : posix
}

const samePathSet = (a: readonly string[], b: readonly string[]): boolean => {
  const keys = (paths: readonly string[]): string[] => [...new Set(paths.map((path) => pathKey(path)))].sort()
  return sameNames(keys(a), keys(b))
}

const parentKey = (path: string): string => pathKey(dirname(path))

const probeRealpath: Probe<string> = (path, directory) => {
  const location = directory.realpath()
  const { value, found } = realpath(path)
  // An entry that is a link never has its own path as its real path.
  return { value, settled: found && pathKey(value) === pathKey(join(location, basename(path))) }
}

function memoize<T>(memo: Map<string, T>, path: string, create: (path: string) => T): T {
  let value = memo.get(path)
  if (value === undefined) memo.set(path, (value = create(path)))
  return value
}

/** Every answer the disk gave to the compiler. */
class DiskView {
  private readonly texts = new Map<string, Stamped<string | undefined>>()
  private earlierTexts: ReadonlyMap<string, Stamped<string | undefined>> | undefined
  private readonly listings = new Map<string, Stamped<Listing>>()
  private readonly files = new Map<string, Answer<boolean>>()
  private readonly directories = new Map<string, Answer<boolean>>()
  private readonly realpaths = new Map<string, Answer<string>>()
  /** The directories of the paths in the three maps above. */
  private readonly parents = new Map<string, ProbedDirectory>()

  /** An empty view that takes texts from `earlier`, which has just been revalidated, instead of the disk. */
  static after(earlier: DiskView): DiskView {
    const view = new DiskView()
    view.earlierTexts = earlier.texts
    return view
  }

  forgetEarlier(): void {
    this.earlierTexts = undefined
  }

  get size(): number {
    return this.texts.size + this.listings.size + this.files.size + this.directories.size + this.realpaths.size
  }

  text(path: string): string | undefined {
    const key = pathKey(path)
    return memoize(
      this.texts,
      key,
      () =>
        this.earlierTexts?.get(key) ??
        new Stamped(path, readText, (a, b) => a === b, (text) => text !== undefined),
    ).value
  }

  listing(path: string): Listing {
    return memoize(
      this.listings,
      pathKey(path),
      () =>
        new Stamped(
          path,
          readListing,
          (a, b) => sameNames(a.files, b.files) && sameNames(a.directories, b.directories),
          (listing) => !listing.hasLinks,
        ),
    ).value
  }

  isFile(path: string): boolean {
    return memoize(this.files, pathKey(path), () => this.ask(probeFile, path)).value
  }

  isDirectory(path: string): boolean {
    return memoize(this.directories, pathKey(path), () => this.ask(probeDirectory, path)).value
  }

  realpath(path: string): string {
    return memoize(this.realpaths, pathKey(path), () => this.ask(probeRealpath, path)).value
  }

  private ask<T>(probe: Probe<T>, path: string): Answer<T> {
    const parent = dirname(path)
    const directory = memoize(this.parents, parentKey(path), () => new ProbedDirectory(parent))
    const { value, settled } = probe(path, directory)
    // `dirname` only names the directory that holds the entry when the path is normalized.
    const normalized = pathKey(resolve(path)) === pathKey(path)
    return { path, value, vouchedBy: settled && normalized ? directory : undefined }
  }

  /** Ask again for whatever no unchanged directory vouches for. Returns false when an answer changed. */
  private askAgain<T>(answers: Map<string, Answer<T>>, probe: Probe<T>): boolean {
    let unchanged = true
    for (const [key, before] of answers) {
      if (before.vouchedBy?.unchanged) continue
      const now = this.ask(probe, before.path)
      answers.set(key, now)
      if (now.value !== before.value) unchanged = false
    }
    return unchanged
  }

  /** Bring every answer up to date. Returns false when one of them changed. */
  revalidate(): boolean {
    let unchanged = true
    for (const memo of [this.texts, this.listings]) {
      for (const entry of memo.values()) if (!entry.revalidate()) unchanged = false
    }
    for (const directory of this.parents.values()) directory.revalidate()
    if (!this.askAgain(this.files, probeFile)) unchanged = false
    if (!this.askAgain(this.directories, probeDirectory)) unchanged = false
    if (!this.askAgain(this.realpaths, probeRealpath)) unchanged = false
    return unchanged
  }
}

interface CachedSource {
  source: TsTypes.SourceFile
  text: string | undefined
  format: string
}

/** The latest program of one tsconfig. */
class IncrementalProject {
  private readonly ts: TsModule
  private readonly tsconfig: string | undefined
  private disk = new DiskView()
  /** The size of `disk` when the program was last built from scratch. */
  private initialAnswers = 0
  private config: ReturnType<typeof parseProject> | undefined
  /** Binding a source file depends on the options, so the files are only shared under equal ones. */
  private optionsKey = ''
  private sources = new Map<string, CachedSource>()
  private program: TsTypes.Program | undefined
  private file = ''
  private text = ''
  /** The request for which `disk` was last brought up to date. */
  private request = -1

  constructor(ts: TsModule, tsconfig: string | undefined) {
    this.ts = ts
    this.tsconfig = tsconfig
  }

  update(file: string, text: string, request: number): TsTypes.Program {
    const diskUnchanged = this.request === request || this.disk.revalidate()
    this.request = request
    if (diskUnchanged && this.program && pathKey(this.file) === pathKey(file) && this.text === text) return this.program
    const crowded = this.disk.size > this.initialAnswers + MAX_EXTRA_ANSWERS
    // Resolved modules may only be taken over while the same files exist.
    const previous = diskUnchanged && !crowded && this.hasSameFilesWith(file) ? this.program : undefined
    this.file = file
    this.text = text
    if (!previous) {
      this.disk = DiskView.after(this.disk)
      this.config = this.parse(file)
      const optionsKey = JSON.stringify(this.config.options)
      if (optionsKey !== this.optionsKey) this.sources.clear()
      this.optionsKey = optionsKey
    }
    this.program = this.ts.createProgram({ ...this.config!, host: this.host(), oldProgram: previous })
    if (!previous) {
      this.disk.forgetEarlier()
      this.initialAnswers = this.disk.size
    }
    return this.program
  }

  private parse(file: string): ReturnType<typeof parseProject> {
    return parseProject([file], { tsconfig: this.tsconfig }, this.track({ ...this.ts.sys }))
  }

  /**
   * Whether replacing the current buffer with one for `file` only changes the content of files, given
   * an unchanged disk. A buffer always counts as an existing root file, so both have to be that anyway.
   */
  private hasSameFilesWith(file: string): boolean {
    if (pathKey(this.file) === pathKey(file)) return true
    if (!this.program || !this.disk.isFile(this.file) || !this.disk.isFile(file)) return false
    return samePathSet(this.parse(file).rootNames, this.config!.rootNames)
  }

  private host(): TsTypes.CompilerHost {
    const host = stripBom(this.track(compilerHost(this.config!.options)))
    const parse = host.getSourceFile
    const before = this.sources
    const used = new Map<string, CachedSource>()
    this.sources = used
    host.getSourceFile = (path, languageVersionOrOptions, onError, force) => {
      const format = JSON.stringify(languageVersionOrOptions)
      // The text includes a byte order mark, which `stripBom` has to see again when it changes.
      const text = this.readFile(path)
      const key = pathKey(path)
      const cached = used.get(key) ?? before.get(key)
      if (cached && !force && cached.text === text && cached.format === format) {
        used.set(key, cached)
        return cached.source
      }
      const source = parse(path, languageVersionOrOptions, onError, force)
      if (source) used.set(key, { source, text, format })
      return source
    }
    return host
  }

  private readonly readFile = (path: string): string | undefined => {
    if (pathKey(resolve(path)) === pathKey(this.file)) return this.text
    const text = this.disk.text(path)
    // The offsets of source files count the byte order mark.
    return /\.[cm]?[jt]sx?$/i.test(path) ? text : text?.replace(/^\uFEFF/, '')
  }

  private holdsFile(directory: string): boolean {
    for (let parent = dirname(this.file); ; parent = dirname(parent)) {
      if (pathKey(parent) === pathKey(directory)) return true
      if (parent === dirname(parent)) return false
    }
  }

  private track<H extends TsTypes.System | TsTypes.CompilerHost>(host: H): H {
    const { disk, ts } = this
    return Object.assign(host, {
      readFile: this.readFile,
      fileExists: (path: string) => pathKey(resolve(path)) === pathKey(this.file) || disk.isFile(path),
      directoryExists: (path: string) => this.holdsFile(resolve(path)) || disk.isDirectory(path),
      getDirectories: (path: string) => [...disk.listing(path).directories],
      realpath: (path: string) => disk.realpath(path),
      readDirectory: (
        path: string,
        extensions?: readonly string[],
        excludes?: readonly string[],
        includes?: readonly string[],
        depth?: number,
      ) =>
        (ts as unknown as MatchFiles).matchFiles(
          path,
          extensions,
          excludes,
          includes,
          ts.sys.useCaseSensitiveFileNames,
          process.cwd(),
          depth,
          (directory) => disk.listing(directory),
          (target) => disk.realpath(target),
        ),
    })
  }
}

export class ProgramCache {
  private readonly projects = new Map<string, IncrementalProject>()
  private request = 0

  /** Look at the disk again. The programs of one request share a single, consistent view of it. */
  beginRequest(): void {
    this.request++
  }

  /** The program of `tsconfig` in which `file` has the content `text`. It is valid until the next call. */
  programFor(file: string, text: string, tsconfig: string | undefined): TsTypes.Program {
    const ts = compiler()
    const key = JSON.stringify([tsconfig, process.cwd(), ts.version, ts.sys.getExecutingFilePath()])
    const project = this.projects.get(key) ?? new IncrementalProject(ts, tsconfig)
    // Reinserted last, and only when it did not fail: the state of a failed update is unknown.
    this.projects.delete(key)
    const program = project.update(file, text, this.request)
    this.projects.set(key, project)
    if (this.projects.size > MAX_PROJECTS) this.projects.delete(this.projects.keys().next().value!)
    return program
  }

  clear(): void {
    this.projects.clear()
  }
}

/**
 * What concerns `file` among the diagnostics of the program, plus the ones without a file. Only `file`
 * itself is type checked. The program does not contain it when the options rule its extension out.
 */
export function programDiagnostics(program: TsTypes.Program, file: string): readonly TsTypes.Diagnostic[] {
  const ts = compiler()
  const source = program.getSourceFile(file)
  const found = source
    ? ts.getPreEmitDiagnostics(program, source)
    : ts.sortAndDeduplicateDiagnostics([
        ...program.getConfigFileParsingDiagnostics(),
        ...program.getOptionsDiagnostics(),
        ...program.getGlobalDiagnostics(),
      ])
  return found.filter((d) => !d.file || pathKey(resolve(d.file.fileName)) === pathKey(file))
}
