export interface StripOptions { tsx?: boolean }
export interface DtsOptions extends StripOptions {}
export interface AnalyzeOptions extends StripOptions { cjs?: boolean }
export interface MinifyOptions extends StripOptions { typescript?: boolean; identifiers?: boolean }
export interface StripResult { code: string }
export interface DtsResult { code: string }
export interface MinifyResult { code: string }
export interface AnalyzeResult { imports: string[]; exports: string[] }
export interface PulsecWasm {
  strip(code: string, options?: StripOptions): StripResult
  dts(code: string, options?: DtsOptions): DtsResult
  analyze(code: string, options?: AnalyzeOptions): AnalyzeResult
  minify(code: string, options?: MinifyOptions): MinifyResult
}
export function init(source?: BufferSource | WebAssembly.Module | Response | URL): Promise<PulsecWasm>
