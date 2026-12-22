import type { ProjectOptions as LintProjectOptions } from '@pulsec/lint' with { 'resolution-mode': 'import' }

export interface Position {
  line: number
  /** UTF-16 code units. */
  character: number
}

export interface Range {
  start: Position
  end: Position
}

export interface ContentChange {
  range?: Range
  text: string
}

export class TextDocument {
  constructor(uri: string, version: number, text: string)
  readonly uri: string
  version: number
  readonly text: string
  positionAt(offset: number): Position
  offsetAt(position: Position): number
  rangeAt(start: number, end: number): Range
  update(changes: readonly ContentChange[], version: number): void
}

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
  start: number
  end: number
  newText: string
}

export interface SourceResult {
  diagnostics: LspDiagnostic[]
  fixes: LintFix[]
}

export interface EngineOptions {
  check?: boolean
  lint?: boolean
  analyzer?: boolean
  tsconfig?: string
  lintOptions?: LintProjectOptions
  /** Workspace directories. */
  roots?: readonly string[]
  log?: (message: string) => void
}

export interface DiagnosticsEngine {
  setOverlay(file: string, text: string): void
  removeOverlay(file: string): void
  fileChanged(file: string): void
  filesChanged(files: readonly string[]): void
  reset(): void
  source(document: TextDocument): SourceResult
  modules(document: TextDocument): LspDiagnostic[]
}

export function createDiagnosticsEngine(options?: EngineOptions): DiagnosticsEngine
export function diagnoseDocument(uri: string, text: string, options?: EngineOptions): LspDiagnostic[]
export function uriToPath(uri: string): string | undefined

export interface ServerOptions {
  input: NodeJS.ReadableStream
  output: NodeJS.WritableStream
  check?: boolean
  lint?: boolean
  analyzer?: boolean
  tsconfig?: string
  lintOptions?: LintProjectOptions
  debounceMs?: number
  onExit?: (code: number) => void
}

export interface LanguageServer {
  dispose(): void
  readonly closed: Promise<number>
}

export function startServer(options: ServerOptions): LanguageServer

export interface ReaderHandlers {
  onMessage(message: unknown): void
  onError(reason: string, fatal: boolean): void
}

export function encodeMessage(message: unknown): Buffer
export function createMessageReader(handlers: ReaderHandlers): { push(chunk: Buffer | string): void }

export const ErrorCodes: {
  readonly ParseError: -32700
  readonly InvalidRequest: -32600
  readonly MethodNotFound: -32601
  readonly InternalError: -32603
  readonly ServerNotInitialized: -32002
}
