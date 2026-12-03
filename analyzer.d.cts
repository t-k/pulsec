export declare const OPT_TSX: number;
export declare const OPT_UTF16_OFFS: number;
export declare const OPT_CJS: number;
export declare const REC_WORDS: number;
export declare const HEADER_WORDS: number;
export declare const NONE: number;

export declare const REC_KIND: {
  readonly IMPORT: number;
  readonly IMPORT_BINDING: number;
  readonly EXPORT: number;
  readonly REEXPORT: number;
  readonly REEXPORT_BINDING: number;
  readonly DYNAMIC_IMPORT: number;
  readonly REQUIRE: number;
  readonly CJS_EXPORT: number;
  readonly IMPORT_META: number;
};

export declare const REC_FLAG: {
  readonly TYPE_ONLY: number;
  readonly SIDE_EFFECT: number;
  readonly DEFAULT: number;
  readonly NAMED: number;
  readonly NAMESPACE: number;
  readonly STAR: number;
  readonly DYNAMIC: number;
  readonly REQUIRE_RESOLVE: number;
  readonly TS_IMPORT_EQ: number;
  readonly MODULE_EXPORTS: number;
  readonly EXPORTS_PROP: number;
  readonly DEFER: number;
  readonly SOURCE: number;
  readonly META_URL: number;
  readonly META_RESOLVE: number;
  readonly META_DIRNAME: number;
  readonly META_FILENAME: number;
  readonly HAS_ATTRS: number;
  readonly STRING_NAME: number;
  readonly META_HOT: number;
};

export declare const DECL_KIND: readonly string[];

export declare const MOD_FLAG: {
  readonly HAS_ESM: number;
  readonly HAS_CJS: number;
  readonly FACADE: number;
  readonly SIDE_EFFECT_FREE: number;
  readonly NON_ASCII: number;
  readonly HAS_IMPORT_META: number;
  readonly META_URL: number;
  readonly META_RESOLVE: number;
  readonly META_DIRNAME: number;
  readonly META_FILENAME: number;
  readonly HAS_TOP_LEVEL_IMPORT: number;
  readonly SIDE_EFFECT_UNKNOWN: number;
  readonly META_HOT: number;
};

export declare function analyzeModuleRaw(source: string | Uint8Array, opts?: number): Uint32Array;
export declare function analyzeBatchRaw(
  sources: ReadonlyArray<string | Uint8Array>,
  optsArray: Uint32Array | readonly number[],
  concurrency?: number,
): Uint32Array[];
export declare function analyzeFilesRaw(
  paths: readonly string[],
  optsArray: Uint32Array | readonly number[],
  concurrency?: number,
  keepSource?: boolean,
): Array<{ raw: Uint32Array | null; source?: Uint8Array | null; error?: string | null }>;
