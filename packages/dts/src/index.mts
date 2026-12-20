import { createRequire } from 'node:module';
import type {
  BatchDeclarationEntry,
  BuildDeclarationsOptions,
  BundleDeclarationsOptions,
  BundleDeclarationsResult,
  BundleEntriesOptions,
  BundleEntriesResult,
  DtsCacheInternal,
  EmitDeclarationResult,
  EmitProjectOptions,
  EmitProjectResult,
} from './bundler.cjs';
import type { FastModuleResolverInstance, FastModuleResolverOptions } from './resolver.cjs';
import type { ResolvedTsconfig } from './tsconfig.cjs';

interface DtsModule {
  emitDeclaration(input: string | Uint8Array, options?: Record<string, unknown>): EmitDeclarationResult;
  emitDeclarations(entries: BatchDeclarationEntry[], options?: { concurrency?: number }): Promise<EmitDeclarationResult[]>;
  emitDeclarationsSync(entries: BatchDeclarationEntry[], options?: { concurrency?: number }): EmitDeclarationResult[];
  bundleDeclarations(options: BundleDeclarationsOptions): Promise<BundleDeclarationsResult>;
  bundleDeclarationsSync(options: BundleDeclarationsOptions): BundleDeclarationsResult;
  bundleEntries(options: BundleEntriesOptions): Promise<BundleEntriesResult>;
  emitProject(options: EmitProjectOptions): Promise<EmitProjectResult>;
  buildDeclarations(options: BuildDeclarationsOptions): Promise<(BundleEntriesResult & { written: string[] }) | EmitProjectResult>;
  createDtsCache(): DtsCacheInternal;
  loadTsconfig(configPath: string): ResolvedTsconfig;
  parseJsonc(text: string, filePath?: string): Record<string, unknown>;
  stripJsonc(input: string): string;
  FastModuleResolver: new (options?: FastModuleResolverOptions) => FastModuleResolverInstance;
  extractModuleSpecifiers(sourceText: string): string[];
}

const require = createRequire(import.meta.url);
const dts = require('./index.cjs') as DtsModule;

export const {
  emitDeclaration,
  emitDeclarations,
  emitDeclarationsSync,
  bundleDeclarations,
  bundleDeclarationsSync,
  bundleEntries,
  emitProject,
  buildDeclarations,
  createDtsCache,
  loadTsconfig,
  parseJsonc,
  stripJsonc,
  FastModuleResolver,
  extractModuleSpecifiers,
} = dts;

export default dts;
