export type ModuleFormat = 'esm' | 'cjs' | 'mixed' | 'script';
export type SideEffectStatus = 'pure' | 'effectful' | 'unknown';

export interface AnalyzeOptions {
  file?: string;
  tsx?: boolean;
  jsx?: boolean;
  cjs?: boolean;
}

export interface ImportBinding {
  kind: 'default' | 'named' | 'namespace';
  imported: string;
  local: string;
  isType: boolean;
}

export interface ImportRecord {
  specifier: string;
  kind: 'value' | 'type';
  isSideEffectOnly: boolean;
  isDeferred: boolean;
  isSourcePhase: boolean;
  bindings: ImportBinding[];
  attributes: string | null;
  start: number;
  end: number;
  specifierStart: number;
  specifierEnd: number;
}

export interface ExportRecord {
  name: string;
  local: string | null;
  kind: 'value' | 'type' | 'default';
  isType: boolean;
  declaration: string;
  start: number;
  end: number;
}

export interface ReexportBinding {
  imported: string;
  exported: string;
  isType: boolean;
}

export interface ReexportRecord {
  specifier: string;
  kind: 'value' | 'type';
  isStar: boolean;
  namespaceAlias: string | null;
  bindings: ReexportBinding[];
  attributes: string | null;
  start: number;
  end: number;
  specifierStart: number;
  specifierEnd: number;
}

export interface DynamicImportRecord {
  specifier: string | null;
  isDynamic: boolean;
  start: number;
  end: number;
  specifierStart: number;
  specifierEnd: number;
}

export interface RequireRecord {
  specifier: string | null;
  isDynamic: boolean;
  isResolve: boolean;
  isTsImportEquals: boolean;
  start: number;
  end: number;
  specifierStart: number;
  specifierEnd: number;
}

export interface CjsExportRecord {
  name: string;
  isModuleExports: boolean;
  start: number;
  end: number;
}

export interface ImportMetaInfo {
  hasImportMeta: boolean;
  usesUrl: boolean;
  usesResolve: boolean;
  usesDirname: boolean;
  usesFilename: boolean;
  usesHot: boolean;
  hmrAccept?: { selfAccept: boolean; acceptedSpecifiers: string[] };
  entries: Array<{ property: string | null; start: number; end: number }>;
}

export interface ModuleAnalysis {
  imports: ImportRecord[];
  exports: ExportRecord[];
  reexports: ReexportRecord[];
  dynamicImports: DynamicImportRecord[];
  requires: RequireRecord[];
  cjsExports: CjsExportRecord[];
  importMeta: ImportMetaInfo;
  moduleFormat: ModuleFormat;
  hasModuleSyntax: boolean;
  facade: boolean;
  sideEffectStatus: SideEffectStatus;
  sideEffectFreeHint: boolean;
}

export interface SpecifierEntry {
  specifier: string;
  kind: 'import' | 'type-import' | 'reexport' | 'type-reexport' | 'dynamic-import' | 'require';
}

export interface BatchInputItem {
  file?: string;
  source: string | Uint8Array;
}

export interface BatchOptions extends AnalyzeOptions {
  concurrency?: number;
}

export interface FileAnalysisResult {
  file: string;
  analysis: ModuleAnalysis | null;
  error: string | null;
}

export interface DirectoryAnalyzeOptions extends BatchOptions {
  extensions?: string[];
  ignoreDirs?: string[];
}

export interface TsconfigInfo {
  baseUrl: string | null;
  paths: Record<string, Array<string | { pattern: string; baseDir: string }>> | null;
  configDir?: string;
}

export interface ResolveResult {
  path: string | null;
  external: boolean;
  builtin: boolean;
}

export type ExternalMatcher = string | RegExp | Array<string | RegExp> | ((specifier: string) => boolean);

export interface ResolverOptions {
  fileMap?: Record<string, string | Uint8Array> | null;
  tsconfig?: string | TsconfigInfo | null;
  external?: ExternalMatcher;
  extensions?: string[];
  conditions?: string[];
  resolveNodeModules?: boolean;
  runtimeOnly?: boolean;
}

export declare class FastModuleResolver {
  constructor(options?: ResolverOptions);
  resolve(fromFile: string, specifier: string, mode?: 'import' | 'require'): ResolveResult;
  resolveSideEffects(filePath: string): boolean;
  invalidateDir(dirPath: string): void;
  clearCache(): void;
}

export interface AnalyzerCache {
  stats: { hits: number; misses: number };
  getDisk(filePath: string, mtimeMs: number, size: number, optsKey?: number): ModuleAnalysis | null;
  setDisk(filePath: string, mtimeMs: number, size: number, analysis: ModuleAnalysis, optsKey?: number): void;
  getMem(filePath: string, source: string | Uint8Array, optsKey?: number): ModuleAnalysis | null;
  setMem(filePath: string, source: string | Uint8Array, analysis: ModuleAnalysis, optsKey?: number): void;
  invalidate(filePath: string): void;
  clear(): void;
}

export interface DependencyEdge {
  from: string;
  to: string | null;
  specifier: string;
  kind: 'import' | 'type-import' | 'reexport' | 'type-reexport' | 'dynamic-import' | 'require';
  isTypeOnly: boolean;
  isResolve?: boolean;
  external: boolean;
  builtin: boolean;
  resolved: boolean;
  isStar?: boolean;
  namespaceAlias?: string | null;
  bindings?: ImportBinding[] | ReexportBinding[];
  start?: number;
}

export interface HmrAcceptInfo {
  selfAccept: boolean;
  acceptedDeps: string[];
}

export interface OpaqueDynamicDependency {
  file: string;
  kind: 'dynamic-import' | 'require';
  specifier: null;
  start: number;
  end: number;
}

export interface SymbolReference {
  start: number;
  end: number;
  kind: 'call' | 'member' | 'reexport' | 'value' | 'type';
}

export interface SymbolBindingUsage {
  id: string;
  file: string;
  local: string;
  imported: string;
  specifier: string;
  kind: 'default' | 'named' | 'namespace';
  isType: boolean;
  importStart: number;
  importEnd: number;
  used: boolean;
  references: SymbolReference[];
}

export interface ModuleSymbolUsage {
  file: string;
  bindings: SymbolBindingUsage[];
  unusedImports: SymbolBindingUsage[];
}

export interface SymbolGraphNode {
  id: string;
  file: string;
  name: string;
  kind: 'value' | 'type' | 'default';
  isType: boolean;
  declaration: string;
}

export interface SymbolGraphEdge {
  fromFile: string;
  fromBindingId: string;
  fromLocal: string;
  toFile: string;
  toExport: string;
  kind: 'default' | 'named' | 'namespace' | 'reexport';
  isType: boolean;
  used: boolean;
  references: SymbolReference[];
}

export interface SymbolGraph {
  nodes: SymbolGraphNode[];
  edges: SymbolGraphEdge[];
}

export interface ModuleNode {
  file: string;
  analysis: ModuleAnalysis | null;
  edges: DependencyEdge[];
  opaqueDynamicDependencies: OpaqueDynamicDependency[];
  hasOpaqueDynamicDependencies: boolean;
  error: string | null;
  sideEffects?: boolean;
  hmr?: HmrAcceptInfo;
}

export interface ChunkRootInfo {
  file: string;
  isEntry: boolean;
}

export interface ChunkGroupInfo {
  mask: bigint;
  modules: string[];
  roots: string[];
}

export interface ChunkGroupsResult {
  roots: ChunkRootInfo[];
  groups: ChunkGroupInfo[];
  moduleMasks: Map<string, bigint>;
}

export interface HmrBoundaryInfo {
  file: string;
  acceptedTargets: string[];
}

export interface HmrUpdatePlan {
  type: 'update' | 'full-reload';
  boundaries: HmrBoundaryInfo[];
  affectedModules: string[];
  /** Instances to evict before evaluating the acceptance boundaries. */
  invalidatedModules?: string[];
  unacceptedPaths: string[][];
}

export interface UnusedExportInfo {
  file: string;
  name: string;
  kind: 'value' | 'type' | 'default';
  declaration: string;
  start: number;
  end: number;
}

export interface DependencyGraphOptions extends ResolverOptions, BatchOptions {
  entry?: string;
  entries?: string[];
  files?: Record<string, string | Uint8Array>;
  resolver?: FastModuleResolver;
  cache?: AnalyzerCache;
  includeTypeOnly?: boolean;
  includeDynamicImports?: boolean;
  includeRequires?: boolean;
}

export declare class DependencyGraph {
  entries: string[];
  nodes: Map<string, ModuleNode>;
  readonly edges: DependencyEdge[];
  getDependencies(file: string, opts?: { includeTypeOnly?: boolean }): string[];
  getDependents(file: string, opts?: { includeTypeOnly?: boolean }): string[];
  topologicalOrder(opts?: { includeTypeOnly?: boolean }): string[];
  findCycles(opts?: { includeTypeOnly?: boolean }): string[][];
  getAffectedModules(
    changedFiles: string | string[],
    opts?: { includeTypeOnly?: boolean; includeSelf?: boolean; maxDepth?: number }
  ): string[];
  getReachableModules(
    entries?: string | string[],
    opts?: { includeTypeOnly?: boolean }
  ): Set<string>;
  getOpaqueDynamicDependencies(file?: string): OpaqueDynamicDependency[];
  getOpaqueDynamicModules(): string[];
  hasOpaqueDynamicDependencies(file?: string): boolean;
  getModuleSymbolUsage(file: string): ModuleSymbolUsage;
  findUnusedImports(opts?: { includeTypeImports?: boolean }): SymbolBindingUsage[];
  getSymbolGraph(): SymbolGraph;
  getExportUsage(file: string, opts?: { checkSymbolUsage?: boolean }): Map<string, Set<string>>;
  findUnusedExports(opts?: { ignoreEntries?: boolean; includeTypeExports?: boolean; checkSymbolUsage?: boolean }): UnusedExportInfo[];
  update(
    changedFiles: string | string[],
    opts?: { files?: Record<string, string | Uint8Array | null>; pruneOrphans?: boolean }
  ): this;
  computeChunkGroups(entries?: string | string[]): ChunkGroupsResult;
  computeHmrUpdate(
    changedFiles: string | string[],
    opts?: { acceptMap?: Record<string, HmrAcceptInfo> }
  ): HmrUpdatePlan;
  toJSON(): { entries: string[]; opaqueDynamicModules: string[]; nodes: Record<string, unknown> };
}

export declare function analyzeModule(source: string | Uint8Array, options?: AnalyzeOptions): ModuleAnalysis;
export declare function analyzeModuleRaw(source: string | Uint8Array, options?: AnalyzeOptions | number): Uint32Array;
export declare function extractSpecifiers(source: string | Uint8Array, options?: AnalyzeOptions): SpecifierEntry[];
export declare function analyzeBatch(
  inputs: Array<string | Uint8Array | BatchInputItem>,
  options?: BatchOptions
): Array<ModuleAnalysis | null>;
export declare function analyzeFiles(filePaths: string[], options?: BatchOptions): FileAnalysisResult[];
export declare function analyzeDirectory(dirPath: string, options?: DirectoryAnalyzeOptions): FileAnalysisResult[];
export declare function buildDependencyGraph(options?: DependencyGraphOptions): DependencyGraph;
export declare function createResolver(options?: ResolverOptions): FastModuleResolver;
export declare function createAnalyzerCache(): AnalyzerCache;
export declare function loadTsconfig(tsconfigPath: string): TsconfigInfo;
export declare function decodeRawAnalysis(raw: Uint32Array, source: string | Uint8Array): ModuleAnalysis;
export declare function analyzeModuleSymbolUsage(file: string, source: string | Uint8Array, analysis: ModuleAnalysis): ModuleSymbolUsage;

export declare const RAW_CONSTANTS: {
  readonly OPT_TSX: number;
  readonly OPT_UTF16_OFFS: number;
  readonly OPT_CJS: number;
  readonly REC_WORDS: number;
  readonly HEADER_WORDS: number;
  readonly NONE: number;
  readonly REC_KIND: Record<string, number>;
  readonly REC_FLAG: Record<string, number>;
  readonly DECL_KIND: readonly string[];
  readonly MOD_FLAG: Record<string, number>;
};

declare const _default: {
  analyzeModule: typeof analyzeModule;
  analyzeModuleRaw: typeof analyzeModuleRaw;
  extractSpecifiers: typeof extractSpecifiers;
  analyzeBatch: typeof analyzeBatch;
  analyzeFiles: typeof analyzeFiles;
  analyzeDirectory: typeof analyzeDirectory;
  buildDependencyGraph: typeof buildDependencyGraph;
  createResolver: typeof createResolver;
  createAnalyzerCache: typeof createAnalyzerCache;
  loadTsconfig: typeof loadTsconfig;
  decodeRawAnalysis: typeof decodeRawAnalysis;
  analyzeModuleSymbolUsage: typeof analyzeModuleSymbolUsage;
  RAW_CONSTANTS: typeof RAW_CONSTANTS;
};
export default _default;
