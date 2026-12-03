export interface MinifyOptions {
  whitespace?: boolean;
  syntax?: boolean;
  identifiers?: boolean;
  legalComments?: 'none' | 'inline';
  keepLegalComments?: boolean;
  module?: boolean;
  keepNames?: boolean;
  define?: Record<string, string>;
}

export interface MinifyResult {
  code: string;
}

export declare function minify(source: string | Uint8Array, options?: MinifyOptions): MinifyResult;
export declare function minifyCode(source: string | Uint8Array, options?: MinifyOptions): string;
export declare const FLAG: {
  readonly WHITESPACE: number;
  readonly SYNTAX: number;
  readonly IDENTIFIERS: number;
  readonly KEEP_LEGAL: number;
  readonly MODULE: number;
  readonly KEEP_NAMES: number;
};

declare const _default: {
  minify: typeof minify;
  minifyCode: typeof minifyCode;
  FLAG: typeof FLAG;
};
export default _default;
