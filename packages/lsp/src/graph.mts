// Module graph of one workspace root. Sources are held as strings (so that analyzer offsets are
// UTF-16) and unsaved editor buffers replace the disk content of their file.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { pathKey } from './program.mjs'
import { homedir } from 'node:os'
import { dirname, join, parse, relative, resolve } from 'node:path'
import { buildDependencyGraph, createResolver } from '@pulsec/analyzer'
import type { DependencyEdge, DependencyGraph, ModuleNode } from '@pulsec/analyzer'

const SOURCE_FILE = /\.[cm]?[jt]sx?$/i
const DECLARATION_FILE = /\.d(\.[^./]+)?\.[cm]?ts$/i
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'build', 'out', 'coverage'])
const MAX_FILES = 5000
const MAX_DIRECTORIES = 20000
const MAX_FILE_BYTES = 2 * 1024 * 1024

export const toPosix = (path: string): string => path.replaceAll('\\', '/')
export const isSourceFile = (path: string): boolean => SOURCE_FILE.test(path)

const isSkippedDirectory = (name: string): boolean => name.startsWith('.') || SKIPPED_DIRECTORIES.has(name)

/**
 * Whether the initial scan of `root` leaves out the directory of `file`. Without a root (or outside
 * it) only `node_modules` is known to be excluded.
 */
export function isExcludedPath(file: string, root: string | undefined): boolean {
  if (root === undefined) return toPosix(file).split('/').slice(0, -1).includes('node_modules')
  return toPosix(relative(root, file)).split('/').slice(0, -1).some(isSkippedDirectory)
}

function readSource(path: string): string | undefined {
  try {
    const stat = statSync(path)
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined
    return readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return undefined
  }
}

/** Symbolic links are not followed, so the scan stays inside the root. */
function scan(root: string): { files: string[]; truncated: boolean } {
  const files: string[] = []
  // A home or filesystem root is not a project.
  if (resolve(root) === resolve(homedir()) || resolve(root) === parse(resolve(root)).root) {
    return { files, truncated: true }
  }
  const queue = [root]
  for (let i = 0; i < queue.length; i++) {
    if (i >= MAX_DIRECTORIES) return { files, truncated: true }
    let entries
    try {
      entries = readdirSync(queue[i], { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(queue[i], entry.name)
      if (entry.isDirectory()) {
        if (!isSkippedDirectory(entry.name)) queue.push(full)
      } else if (entry.isFile() && isSourceFile(entry.name)) {
        if (files.length >= MAX_FILES) return { files, truncated: true }
        files.push(pathKey(full))
      }
    }
  }
  return { files, truncated: false }
}

export interface Span {
  start: number
  end: number
}

export interface Cycle extends Span {
  files: string[]
}

export interface UnusedName extends Span {
  name: string
}

/** What a resolver knows about its tsconfig. */
interface Aliases {
  tsconfig: unknown
  compiledPaths: unknown
  compiledRefProjects: unknown
  rootProjectScope: unknown
  ownerProjectCache: unknown
}

/** Location of `local` inside an import statement, or the whole statement. */
function bindingSpan(text: string, start: number, end: number, local: string): Span {
  const statement = text.slice(start, end)
  const clause = statement.slice(0, Math.max(0, statement.search(/\bfrom\s*['"]/)) || statement.length)
  const escaped = local.replace(/[$]/g, '\\$&')
  const matches = [...clause.matchAll(new RegExp(`(?<![\\p{ID_Continue}$])${escaped}(?![\\p{ID_Continue}$])`, 'gu'))]
  const last = matches.at(-1)
  return last ? { start: start + last.index, end: start + last.index + local.length } : { start, end }
}

export class ProjectGraph {
  private readonly root: string | undefined
  private readonly createProjectLookup: () => (file: string) => string | undefined
  private readonly overlays = new Map<string, string>()
  private readonly sources = new Map<string, string>()
  private graph: DependencyGraph | undefined
  private resolver: ReturnType<typeof createResolver> | undefined
  private truncated = false
  private components: Map<string, Set<string>> | undefined

  /**
   * Without `root`, only the open documents and what they import are part of the graph. The lookup
   * returns the tsconfig of a file, and a new one is created whenever the graph is built.
   */
  constructor(root: string | undefined, createProjectLookup: () => (file: string) => string | undefined) {
    this.root = root
    this.createProjectLookup = createProjectLookup
  }

  setOverlay(file: string, text: string): void {
    const key = pathKey(file)
    this.overlays.set(key, text)
    if (this.graph && this.sources.get(key) !== text) this.apply(new Map([[key, text]]))
  }

  /** Forget the editor buffer and go back to what is on disk. */
  removeOverlay(file: string): void {
    const key = pathKey(file)
    if (!this.overlays.delete(key)) return
    if (!this.graph) return
    this.forgetListings(key)
    this.refresh(key)
  }

  /** Files changed on disk. Editor buffers take precedence over the disk. */
  refresh(...files: string[]): void {
    if (!this.graph) return
    const changes = new Map<string, string | null>()
    for (const key of files.map(file => pathKey(file))) {
      if (this.overlays.has(key) || !isSourceFile(key)) continue
      const text = readSource(key) ?? null
      if ((this.sources.get(key) ?? null) !== text) changes.set(key, text)
    }
    if (changes.size) this.apply(changes)
  }

  reset(): void {
    this.graph = undefined
    this.resolver = undefined
    this.sources.clear()
    this.components = undefined
  }

  private build(): DependencyGraph {
    if (this.graph) return this.graph
    this.sources.clear()
    this.components = undefined
    const scanned = this.root ? scan(this.root) : { files: [], truncated: false }
    this.truncated = scanned.truncated
    for (const file of scanned.files) {
      const text = readSource(file)
      if (text !== undefined) this.sources.set(file, text)
    }
    for (const [file, text] of this.overlays) this.sources.set(file, text)
    const resolver = createResolver()
    this.resolveAliases(resolver)
    this.resolveOverlays(resolver)
    this.resolver = resolver
    this.graph = buildDependencyGraph({
      files: Object.fromEntries(this.sources),
      entries: [...this.sources.keys()],
      resolver,
    })
    this.loadImported()
    return this.graph
  }

  /**
   * `paths` and `baseUrl` come from the project of the importing file. The resolver knows one project
   * at a time, so it is given the right one before each resolution. Its cache is per importing file.
   */
  private resolveAliases(resolver: ReturnType<typeof createResolver>): void {
    const target = resolver as unknown as Aliases & Pick<typeof resolver, 'resolve'> & { preferRootProject: boolean }
    target.preferRootProject = true
    const { tsconfig, compiledPaths, compiledRefProjects, rootProjectScope, ownerProjectCache } = target
    const none: Aliases = { tsconfig, compiledPaths, compiledRefProjects, rootProjectScope, ownerProjectCache }
    const projects = new Map<string, Aliases>()
    const aliasesOf = (project: string): Aliases => {
      let aliases = projects.get(project)
      if (!aliases) {
        try {
          aliases = createResolver({ tsconfig: project }) as unknown as Aliases
        } catch {
          aliases = none
        }
        projects.set(project, aliases)
      }
      return aliases
    }
    const files = new Map<string, Aliases>()
    const lookup = this.createProjectLookup()
    const resolveModule = target.resolve.bind(resolver)
    target.resolve = (from, specifier, mode) => {
      // Relative imports, the most frequent ones, do not depend on the project.
      if (!/^\.\.?(\/|$)/.test(specifier)) {
        let aliases = files.get(from)
        if (!aliases) {
          const project = lookup(resolve(from))
          files.set(from, (aliases = project === undefined ? none : aliasesOf(project)))
        }
        target.tsconfig = aliases.tsconfig
        target.compiledPaths = aliases.compiledPaths
        target.compiledRefProjects = aliases.compiledRefProjects
        target.rootProjectScope = aliases.rootProjectScope
        target.ownerProjectCache = aliases.ownerProjectCache
      }
      const result = resolveModule(from, specifier, mode)
      if (!result.path) return result
      const key = pathKey(result.path)
      return key === result.path ? result : { ...result, path: key }
    }
  }

  /**
   * The resolver looks at the disk only, so an import of a buffer that was never saved would not
   * resolve. Its existence checks are extended to the open documents.
   */
  private resolveOverlays(resolver: object): void {
    const probes = resolver as { fileExists(path: string): boolean; dirExists(path: string): boolean }
    const fileExists = probes.fileExists.bind(resolver)
    const dirExists = probes.dirExists.bind(resolver)
    probes.fileExists = (path) => this.overlays.has(pathKey(path)) || fileExists(path)
    probes.dirExists = (path) => {
      const prefix = pathKey(path) + '/'
      return dirExists(path) || [...this.overlays.keys()].some((file) => file.startsWith(prefix))
    }
  }

  /**
   * While a buffer is open, its overlay hides that the cached directory listings may predate the
   * file on disk. Without the overlay they have to be read again, up to the root: the save may also
   * have created directories. A file whose content did not change is not reported by `update()`.
   */
  private forgetListings(file: string): void {
    for (let dir = dirname(resolve(file)); ; dir = dirname(dir)) {
      this.resolver!.invalidateDir(dir)
      if (dir === dirname(dir)) break
    }
  }

  private apply(changes: Map<string, string | null>): void {
    const graph = this.graph!
    for (const [file, text] of changes) {
      if (text === null) this.sources.delete(file)
      else this.sources.set(file, text)
    }
    try {
      // update() only analyzes files that are already nodes or entries.
      graph.entries = [...changes.keys()]
      graph.update([...changes.keys()], { files: Object.fromEntries(changes), pruneOrphans: false })
      this.components = undefined
      this.loadImported()
    } catch (error) {
      this.reset()
      throw error
    }
  }

  /** Read imported files that the scan did not cover. */
  private loadImported(): void {
    const graph = this.graph!
    for (;;) {
      const found = new Map<string, string>()
      for (const [file, node] of graph.nodes) {
        if (node.analysis || this.sources.has(file) || !isSourceFile(file)) continue
        if (file.includes('/node_modules/') || this.sources.size + found.size >= MAX_FILES) continue
        const text = readSource(file)
        if (text !== undefined) found.set(file, text)
      }
      if (!found.size) return
      for (const [file, text] of found) this.sources.set(file, text)
      graph.entries = [...found.keys()]
      graph.update([...found.keys()], { files: Object.fromEntries(found), pruneOrphans: false })
    }
  }

  displayName(file: string): string {
    return this.root ? toPosix(relative(this.root, resolve(file))) : (file.split('/').at(-1) as string)
  }

  private node(file: string): ModuleNode | undefined {
    return this.build().nodes.get(pathKey(file))
  }

  /** One cycle for each runtime import of `file` that leads back to it. */
  cycles(file: string): Cycle[] {
    const key = pathKey(file)
    const node = this.node(key)
    if (!node?.analysis) return []
    if (!this.components) {
      this.components = new Map()
      for (const component of this.graph!.findCycles({ includeTypeOnly: false })) {
        const members = new Set(component)
        for (const member of component) this.components.set(member, members)
      }
    }
    const members = this.components.get(key)
    if (!members) return []
    const runtime = (edge: DependencyEdge) => !edge.isTypeOnly && !edge.isResolve && !!edge.to && members.has(edge.to)
    const { imports, reexports, dynamicImports, requires } = node.analysis
    const records = [...imports, ...reexports, ...dynamicImports, ...requires]
    const result: Cycle[] = []
    for (const edge of node.edges) {
      if (!runtime(edge)) continue
      const previous = new Map<string, string>()
      const queue = [edge.to!]
      for (let i = 0; i < queue.length && queue[i] !== key; i++) {
        for (const next of this.graph!.nodes.get(queue[i])?.edges ?? []) {
          if (!runtime(next) || next.to === edge.to || previous.has(next.to!)) continue
          previous.set(next.to!, queue[i])
          queue.push(next.to!)
        }
      }
      const path = [key]
      while (path[0] !== edge.to) {
        const before = previous.get(path[0])
        if (before === undefined) break
        path.unshift(before)
      }
      if (path[0] !== edge.to) continue
      const start = edge.start ?? 0
      const end = records.find((record) => record.start === start)?.end ?? start
      result.push({ start, end, files: edge.to === key ? [key, key] : [key, ...path] })
    }
    return result
  }

  unusedImports(file: string): UnusedName[] {
    const key = pathKey(file)
    if (!this.node(key)) return []
    const text = this.sources.get(key) ?? ''
    const { bindings, unusedImports } = this.graph!.getModuleSymbolUsage(key)
    return unusedImports.map((binding) => {
      const whole = bindings.every((other) => other.importStart !== binding.importStart || !other.used)
      const span = whole
        ? { start: binding.importStart, end: binding.importEnd }
        : bindingSpan(text, binding.importStart, binding.importEnd, binding.local)
      return { name: binding.local, ...span }
    })
  }

  /**
   * Exports that no module of the workspace imports. A module that nothing imports counts as an
   * entry point. Nothing is reported when the workspace is not completely known.
   */
  unusedExports(file: string): UnusedName[] {
    const key = pathKey(file)
    const node = this.node(key)
    if (!this.root || this.truncated || !node?.analysis || DECLARATION_FILE.test(key)) return []
    if (!this.graph!.getDependents(key).some((dependent) => dependent !== key)) return []
    // The per-file form of findUnusedExports({ checkSymbolUsage: true }).
    const usage = this.graph!.getExportUsage(key, { checkSymbolUsage: true })
    return node.analysis.exports
      .filter((item) => !usage.get(item.name)?.size)
      .map(({ name, start, end }) => ({ name, start, end }))
  }
}
