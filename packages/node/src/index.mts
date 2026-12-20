import { createRequire } from 'node:module';
import type {
  LoaderFsCacheType,
  LoaderRegistration,
  LoadHookSync,
  NodeLoaderOptions,
  ResolveHookSync,
  TransformFileOptions,
  TransformFileResult,
} from './loader.cjs';

interface LoaderModule {
  register(options?: NodeLoaderOptions): LoaderRegistration;
  unregister(): void;
  createHooks(options?: NodeLoaderOptions): {
    resolve: ResolveHookSync;
    load: LoadHookSync;
    cache: LoaderFsCacheType | null;
  };
  transformFile(
    filePath: string,
    options?: TransformFileOptions,
    cache?: LoaderFsCacheType | null,
  ): TransformFileResult | null;
  LoaderFsCache: new (options?: { maxCacheSize?: number }) => LoaderFsCacheType;
}

const require = createRequire(import.meta.url);
const loader = require('./loader.cjs') as LoaderModule;

export const {
  register,
  unregister,
  createHooks,
  transformFile,
  LoaderFsCache,
} = loader;

export default loader;
