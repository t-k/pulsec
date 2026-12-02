import type {
  CompileDiagnostic,
  EmitDeclarationOptions,
  EmitDeclarationResult,
} from './index.d.cts';

export type { CompileDiagnostic, EmitDeclarationOptions, EmitDeclarationResult };

export interface BatchDeclarationEntry {
  file: string;
  source: string | Uint8Array;
}

export interface EmitDeclarationsOptions {
  concurrency?: number;
}

export interface BundleDeclarationsOptions {
  entry: string;
  files?: Record<string, string | Uint8Array>;
  concurrency?: number;
}

export interface BundleDeclarationsResult {
  code: string | null;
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
