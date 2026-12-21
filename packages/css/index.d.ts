export interface CssRule {
  type: 'rule' | 'at-rule' | 'declaration';
  name: string;
  prelude: string;
  selectors: string[];
  value: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  rules: CssRule[];
}

export interface CssDiagnostic {
  message: string;
  line: number;
  column: number;
  filename?: string;
}

export interface CssParseResult {
  rules: CssRule[];
  diagnostics: CssDiagnostic[];
}

export interface CssMinifyOptions {
  colors?: boolean;
  zeroUnits?: boolean;
  legalComments?: 'none' | 'inline' | boolean;
  keepLegalComments?: boolean;
}

export interface CssBundleOptions extends CssMinifyOptions {
  entries: readonly string[];
  cwd?: string;
  outdir?: string;
  minify?: boolean;
  vfiles?: Readonly<Record<string, string | Uint8Array>>;
}

export declare const FLAG: {
  readonly KEEP_LEGAL: 1;
  readonly COLORS: 2;
  readonly ZERO_UNITS: 4;
};

export declare function parseCss(source: string, options?: { filename?: string }): CssParseResult;
export declare function minifyCss(source: string, options?: CssMinifyOptions | number): string;
export declare function bundleCss(options: CssBundleOptions): { code: string };

declare const css: {
  parseCss: typeof parseCss;
  minifyCss: typeof minifyCss;
  bundleCss: typeof bundleCss;
  FLAG: typeof FLAG;
};
export default css;
