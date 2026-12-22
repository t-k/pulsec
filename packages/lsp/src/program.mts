// TypeScript programs that survive from one edit to the next. A program contains one unsaved buffer;
// every other file comes from disk. Whatever a program read from disk is recorded and compared with
// the disk before the program is used again, so no file watcher has to be trusted.
import { readdirSync, readFileSync, realpathSync, statSync, type Stats } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type TsTypes from 'typescript'
import { compiler, compilerHost, parseProject, stripBom } from '@pulsec/check/runtime'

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
    const stamp = this.currentStamp()
    this.value = read(path)
    this.stamp = stampable(this.value) ? stamp : undefined
  }

  private currentStamp(): string | undefined {
    const now = Date.now()
    const info = stat(this.path)
    if (!info || Math.max(info.mtimeMs, info.ctimeMs) > now - TIMESTAMP_GRANULARITY_MS) return undefined
    return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join()
  }

  /** Whether the value is unchanged. A changed one is replaced. */
  revalidate(): boolean {
    const stamp = this.currentStamp()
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

const isFile = (path: string): boolean => !!stat(path)?.isFile()
const isDirectory = (path: string): boolean => !!stat(path)?.isDirectory()
const realpath = (path: string): string => {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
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
  private readonly files = new Map<string, boolean>()
  private readonly directories = new Map<string, boolean>()
  private readonly realpaths = new Map<string, string>()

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
    return memoize(
      this.texts,
      path,
      () =>
        this.earlierTexts?.get(path) ??
        new Stamped(path, readText, (a, b) => a === b, (text) => text !== undefined),
    ).value
  }

  listing(path: string): Listing {
    return memoize(
      this.listings,
      path,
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
    return memoize(this.files, path, isFile)
  }

  isDirectory(path: string): boolean {
    return memoize(this.directories, path, isDirectory)
  }

  realpath(path: string): string {
    return memoize(this.realpaths, path, realpath)
  }

  /** Bring every answer up to date. Returns false when one of them changed. */
  revalidate(): boolean {
    let unchanged = true
    for (const memo of [this.texts, this.listings]) {
      for (const entry of memo.values()) if (!entry.revalidate()) unchanged = false
    }
    const probes: [Map<string, unknown>, (path: string) => unknown][] = [
      [this.files, isFile],
      [this.directories, isDirectory],
      [this.realpaths, realpath],
    ]
    for (const [memo, probe] of probes) {
      for (const [path, before] of memo) {
        const now = probe(path)
        if (now === before) continue
        memo.set(path, now)
        unchanged = false
      }
    }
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

  constructor(ts: TsModule, tsconfig: string | undefined) {
    this.ts = ts
    this.tsconfig = tsconfig
  }

  update(file: string, text: string): TsTypes.Program {
    // Resolved modules may only be taken over while the disk and the overlaid path stay the same.
    const reusable = this.disk.revalidate() && this.file === file
    if (reusable && this.program && this.text === text) return this.program
    const crowded = this.disk.size > this.initialAnswers + MAX_EXTRA_ANSWERS
    const previous = reusable && !crowded ? this.program : undefined
    this.file = file
    this.text = text
    if (!previous) {
      this.disk = DiskView.after(this.disk)
      this.config = parseProject([file], { tsconfig: this.tsconfig }, this.track({ ...this.ts.sys }))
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
      const cached = used.get(path) ?? before.get(path)
      if (cached && !force && cached.text === text && cached.format === format) {
        used.set(path, cached)
        return cached.source
      }
      const source = parse(path, languageVersionOrOptions, onError, force)
      if (source) used.set(path, { source, text, format })
      return source
    }
    return host
  }

  private readonly readFile = (path: string): string | undefined => {
    if (resolve(path) === this.file) return this.text
    const text = this.disk.text(path)
    // The offsets of source files count the byte order mark.
    return /\.[cm]?[jt]sx?$/i.test(path) ? text : text?.replace(/^\uFEFF/, '')
  }

  private holdsFile(directory: string): boolean {
    for (let parent = dirname(this.file); ; parent = dirname(parent)) {
      if (parent === directory) return true
      if (parent === dirname(parent)) return false
    }
  }

  private track<H extends TsTypes.System | TsTypes.CompilerHost>(host: H): H {
    const { disk, ts } = this
    return Object.assign(host, {
      readFile: this.readFile,
      fileExists: (path: string) => resolve(path) === this.file || disk.isFile(path),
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

  /** The program of `tsconfig` in which `file` has the content `text`. It is valid until the next call. */
  programFor(file: string, text: string, tsconfig: string | undefined): TsTypes.Program {
    const ts = compiler()
    const key = JSON.stringify([tsconfig, process.cwd(), ts.version, ts.sys.getExecutingFilePath()])
    const project = this.projects.get(key) ?? new IncrementalProject(ts, tsconfig)
    // Reinserted last, and only when it did not fail: the state of a failed update is unknown.
    this.projects.delete(key)
    const program = project.update(file, text)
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
  return found.filter((d) => !d.file || resolve(d.file.fileName) === file)
}
