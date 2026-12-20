/// Ambient declarations for untyped workspace subpath export and optional peer dependency.
declare module '@pulsec/check/runtime' {
  import type TsTypes from 'typescript'

  export type TsModule = typeof TsTypes

  export interface TsError extends Error {
    code: string
    foundVersion?: string
    resolvedPath?: string
  }

  export interface CompilerInfo {
    ts: TsModule
    version: string
    path: string
  }

  export interface BomAwareCompilerHost extends TsTypes.CompilerHost {
    hasBom(path: string): boolean
  }

  export type DiagnosticCategory = 'error' | 'warning' | 'suggestion' | 'message'

  export interface Diagnostic {
    code: number
    category: DiagnosticCategory
    message: string
    fileName?: string
    line?: number
    column?: number
    start?: number
    length?: number
    related?: Diagnostic[]
  }

  export interface Stats {
    hits: number
    misses: number
    programs: number
    reusedFiles: number
  }

  export interface ProjectOptions {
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

  export interface ResolveNativeCheckCBinOptions {
    cwd?: string
    env?: NodeJS.ProcessEnv
    localBinPath?: string | null
    platform?: NodeJS.Platform | string
    arch?: string
    isMusl?: boolean | null
    resolvePackageJson?: ((specifier: string) => string | null | undefined) | null
  }

  export let ts: TsModule
  export function compilerInfo(): CompilerInfo
  export function compiler(): TsModule
  export function compilerHost(options: TsTypes.CompilerOptions): TsTypes.CompilerHost
  export function sourceOffset(source: TsTypes.SourceFile): number
  export function stripBom(host: TsTypes.CompilerHost): BomAwareCompilerHost
  export function resolveNativeCheckCBin(options?: string | ResolveNativeCheckCBinOptions): string | null
  export function parseProject(
    files: readonly string[],
    options?: ProjectOptions,
    system?: TsTypes.System,
  ): ParsedProject
  export function createSession(options?: ProjectOptions): Session
  export function checkSession(
    session: Session,
    files: readonly string[],
    options: ProjectOptions,
  ): Diagnostic[]
  export function checkOverlay(options: ProjectOptions, path: string, text: string): Diagnostic[]
  export function checkOnce(files: readonly string[], options: ProjectOptions): Diagnostic[]
}

declare module 'eslint' {
  export interface ESLintMessage {
    ruleId: string | null
    severity: 1 | 2
    message: string
    line?: number
    column?: number
    endLine?: number
    endColumn?: number
    fatal?: boolean
    fix?: { range: [number, number]; text: string }
  }

  export interface ESLintResult {
    messages: ESLintMessage[]
  }

  export interface ESLintConstructorOptions {
    cwd?: string
    overrideConfigFile?: boolean | string | null
    overrideConfig?: unknown
  }

  export class ESLint {
    constructor(options?: ESLintConstructorOptions)
    lintText(code: string, options?: { filePath?: string; warnIgnored?: boolean }): Promise<ESLintResult[]>
  }
}
