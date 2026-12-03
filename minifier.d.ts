export declare const FLAG: {
  readonly WHITESPACE: number;
  readonly SYNTAX: number;
  readonly IDENTIFIERS: number;
  readonly KEEP_LEGAL: number;
  readonly MODULE: number;
  readonly KEEP_NAMES: number;
};

export declare function minifyJs(
  source: string | Uint8Array,
  flags?: number,
  defineKeys?: readonly string[],
  defineVals?: readonly string[],
): string;
