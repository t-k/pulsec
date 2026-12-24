// Which tsconfig a file belongs to. The nearest `tsconfig.json` may only point to the projects that
// include the files (`"files": []` with `references`), as in the templates of Vite.
import { statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type TsTypes from 'typescript'
import { compiler, parseProject } from '@pulsec/check/runtime'
import { pathKey } from './program.mjs'

interface Listing {
  files: string[]
  directories: string[]
}

type MatchFiles = (
  path: string,
  extensions: readonly string[] | undefined,
  excludes: readonly string[] | undefined,
  includes: readonly string[] | undefined,
  useCaseSensitiveFileNames: boolean,
  currentDirectory: string,
  depth: number | undefined,
  getFileSystemEntries: (path: string) => Listing,
  realpath: (path: string) => string,
) => string[]

const isFile = (path: string): boolean => !!statSync(path, { throwIfNoEntry: false })?.isFile()

export function findUp(from: string, name: string, stopAt: string | undefined): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, name)
    if (isFile(candidate)) return candidate
    if (dir === stopAt || dir === dirname(dir)) return undefined
  }
}

/** The entries of `directory` when `file` is the only file there is. */
function entriesLeadingTo(file: string, directory: string): Listing {
  const path = relative(directory, file)
  const [first, ...rest] = path.split(sep)
  // It is absolute between two drives on Windows.
  if (!first || first === '..' || isAbsolute(path)) return { files: [], directories: [] }
  return rest.length ? { files: [], directories: [first] } : { files: [first], directories: [] }
}

/**
 * Finds the tsconfig of files. What it reads is kept, so use a new one after a configuration may have
 * changed. Whether a file belongs to a project follows from its path: the file need not be saved yet,
 * and no directory is listed.
 */
export class ProjectLocator {
  private readonly texts = new Map<string, string | undefined>()
  private readonly solutions = new Map<string, boolean>()
  private readonly nearest = new Map<string, string | undefined>()

  /** The search for the nearest `tsconfig.json` ends at `stopAt`. */
  tsconfigFor(file: string, stopAt: string | undefined): string | undefined {
    const directory = dirname(file)
    const key = JSON.stringify([directory, stopAt])
    if (!this.nearest.has(key)) this.nearest.set(key, findUp(directory, 'tsconfig.json', stopAt))
    const nearest = this.nearest.get(key)
    if (nearest === undefined) return undefined
    try {
      return this.hasReferences(nearest) ? (this.including(nearest, file, new Set()) ?? nearest) : nearest
    } catch {
      // Whoever uses the project reports what is wrong with it, or that there is no compiler.
      return nearest
    }
  }

  private readonly readFile = (path: string): string | undefined => {
    if (!this.texts.has(path)) this.texts.set(path, compiler().sys.readFile(path))
    return this.texts.get(path)
  }

  /** `references` are not inherited through `extends`, so one file tells. */
  private hasReferences(tsconfig: string): boolean {
    let found = this.solutions.get(tsconfig)
    if (found === undefined) {
      const { config } = compiler().readConfigFile(tsconfig, this.readFile) as { config?: { references?: unknown } }
      found = Array.isArray(config?.references) && config.references.length > 0
      this.solutions.set(tsconfig, found)
    }
    return found
  }

  /** `tsconfig` or the first project it refers to, depth first, that includes `file`. */
  private including(tsconfig: string, file: string, visited: Set<string>): string | undefined {
    const key = pathKey(tsconfig)
    if (visited.has(key)) return undefined
    visited.add(key)
    let project: ReturnType<typeof parseProject>
    try {
      project = this.parse(tsconfig, file)
    } catch {
      // One broken or missing reference does not hide the others.
      return undefined
    }
    if (project.rootNames.some((name) => pathKey(resolve(name)) === pathKey(file))) return tsconfig
    for (const reference of project.projectReferences ?? []) {
      const found = this.including(resolve(compiler().resolveProjectReferencePath(reference)), file, visited)
      if (found) return found
    }
    return undefined
  }

  private parse(tsconfig: string, file: string): ReturnType<typeof parseProject> {
    const ts = compiler()
    const { matchFiles } = ts as unknown as { matchFiles: MatchFiles }
    const system: TsTypes.System = {
      ...ts.sys,
      readFile: this.readFile,
      readDirectory: (path, extensions, excludes, includes, depth) =>
        matchFiles(
          path,
          extensions,
          excludes,
          includes,
          ts.sys.useCaseSensitiveFileNames,
          process.cwd(),
          depth,
          (directory) => entriesLeadingTo(file, resolve(directory)),
          (target) => target,
        ),
    }
    return parseProject([], { tsconfig }, system)
  }
}
