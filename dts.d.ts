import type {
  CompileDiagnostic,
  EmitDeclarationOptions,
  EmitDeclarationResult,
} from './index.d.ts';

export type { CompileDiagnostic, EmitDeclarationOptions, EmitDeclarationResult };

export interface BatchDeclarationEntry {
  /** Virtual or filesystem path used for dialect detection and diagnostics. */
  file: string;
  /** TypeScript source text or UTF-8 bytes. */
  source: string | Uint8Array;
}

export interface EmitDeclarationsOptions {
  /** Maximum number of native OS worker threads (1..32). Defaults to available CPU parallelism. */
  concurrency?: number;
}

export interface BundleDeclarationsOptions {
  /** Entry TypeScript module path (virtual path if `files` is provided, otherwise filesystem path). */
  entry: string;
  /** Optional in-memory virtual file map (`path -> source`). When omitted, files are read from disk. */
  files?: Record<string, string | Uint8Array>;
  /** Maximum number of native OS worker threads (1..32). */
  concurrency?: number;
}

export interface BundleDeclarationsResult {
  /** Bundled single-file `.d.ts` output, or `null` when diagnostics occurred. */
  code: string | null;
  /** Ordered list of modules included in the bundle (dependencies before dependents). */
  files: string[];
  diagnostics: CompileDiagnostic[];
}

export function emitDeclaration(
  input: string | Uint8Array,
  options?: EmitDeclarationOptions,
): EmitDeclarationResult;

export function emitDeclarations(
  entries: BatchDeclarationEntry[],
  options?: EmitDeclarationsOptions,
): Promise<EmitDeclarationResult[]>;

export function emitDeclarationsSync(
  entries: BatchDeclarationEntry[],
  options?: EmitDeclarationsOptions,
): EmitDeclarationResult[];

export function bundleDeclarations(
  options: BundleDeclarationsOptions,
): Promise<BundleDeclarationsResult>;

export function bundleDeclarationsSync(
  options: BundleDeclarationsOptions,
): BundleDeclarationsResult;
