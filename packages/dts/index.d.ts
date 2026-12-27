import type {
  BatchDeclarationEntry,
  CompileDiagnostic,
  EmitDeclarationOptions,
  EmitDeclarationResult,
  EmitDeclarationsOptions,
} from 'pulsec/dts';

export type {
  BatchDeclarationEntry,
  CompileDiagnostic,
  EmitDeclarationOptions,
  EmitDeclarationResult,
  EmitDeclarationsOptions,
};

export type ExternalOption =
  | string
  | RegExp
  | Array<string | RegExp>
  | ((specifier: string) => boolean);

export interface ResolvedTsconfig {
  configPath: string;
  configDir: string;
  compilerOptions: Record<string, unknown>;
  baseUrl: string | null;
  pathsBaseDir: string;
  rootDir: string | null;
  outDir: string | null;
  include: string[] | null;
  exclude: string[] | null;
}

export interface DtsCache {
  readonly stats: { hits: number; misses: number };
  invalidate(filePath: string): void;
  clear(): void;
}

export interface BundleDeclarationsOptions {
  entry: string;
  files?: Record<string, string | Uint8Array>;
  tsconfig?: string | ResolvedTsconfig;
  external?: ExternalOption;
  concurrency?: number;
  cache?: DtsCache;
  banner?: string;
  footer?: string;
}

export interface BundleDeclarationsResult {
  code: string | null;
  files: string[];
  diagnostics: CompileDiagnostic[];
}

export interface BundleEntriesOptions {
  entries: string[] | Record<string, string>;
  files?: Record<string, string | Uint8Array>;
  tsconfig?: string | ResolvedTsconfig;
  external?: ExternalOption;
  concurrency?: number;
  cache?: DtsCache;
  banner?: string;
  footer?: string;
}

export interface BundleEntriesResult {
  entries: Record<string, BundleDeclarationsResult>;
  files: string[];
  diagnostics: CompileDiagnostic[];
  cacheHits: number;
  cacheMisses: number;
}

export interface EmitProjectOptions {
  files?: Record<string, string | Uint8Array>;
  inputs?: string | string[];
  outDir?: string;
  rootDir?: string;
  tsconfig?: string | ResolvedTsconfig;
  concurrency?: number;
  cache?: DtsCache;
  banner?: string;
  footer?: string;
  skipUnchanged?: boolean;
}

export interface EmitProjectResult {
  written: string[];
  skipped: string[];
  diagnostics: CompileDiagnostic[];
  cacheHits?: number;
  cacheMisses?: number;
}

export interface BuildDeclarationsOptions {
  bundle?: boolean;
  entry?: string;
  entries?: string[] | Record<string, string>;
  inputs?: string | string[];
  files?: Record<string, string | Uint8Array>;
  out?: string;
  outDir?: string;
  rootDir?: string;
  tsconfig?: string | ResolvedTsconfig;
  external?: ExternalOption;
  concurrency?: number;
  cache?: DtsCache;
  banner?: string;
  footer?: string;
  skipUnchanged?: boolean;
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

export function bundleEntries(
  options: BundleEntriesOptions,
): Promise<BundleEntriesResult>;

export function emitProject(
  options: EmitProjectOptions,
): Promise<EmitProjectResult>;

export function buildDeclarations(
  options: BuildDeclarationsOptions,
): Promise<(BundleEntriesResult & { written: string[] }) | EmitProjectResult>;

export function createDtsCache(): DtsCache;

export function loadTsconfig(configPath: string): ResolvedTsconfig;
export function stripJsonc(input: string): string;
export function parseJsonc(text: string, filePath?: string): Record<string, unknown>;
export function extractModuleSpecifiers(sourceText: string): string[];

export interface FastModuleResolverOptions {
  fileMap?: Record<string, string | Uint8Array> | null;
  tsconfig?: ResolvedTsconfig | null;
  external?: ExternalOption;
}

export declare class FastModuleResolver {
  constructor(options?: FastModuleResolverOptions);
  resolve(fromFile: string, spec: string): { path: string | null; external: boolean };
}

declare const pulsecDtsDefault: {
  emitDeclaration: typeof emitDeclaration;
  emitDeclarations: typeof emitDeclarations;
  emitDeclarationsSync: typeof emitDeclarationsSync;
  bundleDeclarations: typeof bundleDeclarations;
  bundleDeclarationsSync: typeof bundleDeclarationsSync;
  bundleEntries: typeof bundleEntries;
  emitProject: typeof emitProject;
  buildDeclarations: typeof buildDeclarations;
  createDtsCache: typeof createDtsCache;
  loadTsconfig: typeof loadTsconfig;
  parseJsonc: typeof parseJsonc;
  stripJsonc: typeof stripJsonc;
  FastModuleResolver: typeof FastModuleResolver;
  extractModuleSpecifiers: typeof extractModuleSpecifiers;
};

export default pulsecDtsDefault;
