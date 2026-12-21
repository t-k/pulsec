import type ts from 'typescript'
export interface Edit {
  start: number
  end: number
  text: string
}
export interface Diagnostic {
  fileName: string
  ruleId: string
  message: string
  start: number
  end: number
  line: number
  column: number
  fix?: Edit
}
export interface TypeInfo {
  readonly raw: ts.Type
  isPromiseLike(): boolean
  containsPromise(): boolean
  isAssignableTo(target: string | ts.Type): boolean
  toString(): string
}
interface SyntaxContext {
  fileName: string
  sourceFile: ts.SourceFile
  report(diagnostic: { node: ts.Node; message: string; fix?: Edit | string }): void
}
export interface Context extends SyntaxContext {
  ts: { checker: ts.TypeChecker; getNode<N extends ts.Node>(n: N): N }
  typeOf(node: ts.Node): TypeInfo
  isFloatingPromise(node: ts.Expression): boolean
}
interface Nodes {
  SourceFile: ts.SourceFile
  CallExpression: ts.CallExpression
  ExpressionStatement: ts.ExpressionStatement
  VariableDeclaration: ts.VariableDeclaration
  PropertyAccessExpression: ts.PropertyAccessExpression
  BinaryExpression: ts.BinaryExpression
  Identifier: ts.Identifier
  FunctionDeclaration: ts.FunctionDeclaration
  ImportDeclaration: ts.ImportDeclaration
  DebuggerStatement: ts.DebuggerStatement
  ReturnStatement: ts.ReturnStatement
}
type Kind = keyof typeof ts.SyntaxKind
export type Visitors = { [K in Kind]?: (node: K extends keyof Nodes ? Nodes[K] : ts.Node) => void }
export type Pattern =
  | { node: Kind; expression?: never }
  | { node: 'ExpressionStatement'; expression: { type: { promiseLike: boolean } | { floating: true } } }
export type Rule = { name: string } & (
  | { typed?: true; create(ctx: Context): Visitors }
  | { typed: false; create(ctx: SyntaxContext): Visitors }
  | { match: Pattern; message: string; fix?: (node: ts.Node) => string | Edit | undefined }
)
export function defineRule(rule: { name: string; typed?: true; create(ctx: Context): Visitors }): Rule
export function defineRule(rule: { name: string; typed: false; create(ctx: SyntaxContext): Visitors }): Rule
export function defineRule(rule: Extract<Rule, { match: Pattern }>): Rule
export const noDebugger: Rule
export const noFloatingPromises: Rule
export const awaitThenable: Rule
export const noMisusedPromises: Rule
export const switchExhaustivenessCheck: Rule
export const noUnnecessaryCondition: Rule
export const recommended: readonly Rule[]
export const strict: readonly Rule[]
export const nativeAvailable: boolean
export interface Options {
  rules?: readonly Rule[]
  tsconfig?: string
  assumeValid?: boolean
}
export interface ProjectOptions extends Options {
  cacheKey?: string
  cacheDir?: string
}
export function lintText(
  text: string,
  options?: Options & { fileName?: string; program?: ts.Program },
): Diagnostic[]
export function lintFiles(
  files: readonly string[],
  options?: Options & { program?: ts.Program },
): Diagnostic[]
export function loadConfig(path: string): Promise<ProjectOptions>
export function applyFixes(text: string, diagnostics: readonly Pick<Diagnostic, 'fix'>[]): string
export class RuleTester {
  constructor(options?: Options & { fileName?: string })
  run(
    rule: Rule,
    suite: { valid?: string[]; invalid?: { code: string; errors: number; output?: string }[] },
  ): void
}
export function createProject(options?: ProjectOptions): {
  lint(files: readonly string[]): Diagnostic[]
  check(files?: readonly string[]): import('@pulsec/check').Diagnostic[]
  readonly stats: { hits: number; misses: number; programs: number; reusedFiles: number }
  watch(
    files: readonly string[],
    callback: (results: Diagnostic[] | undefined, error?: unknown) => void,
    options?: { interval?: number },
  ): { close(): void }
}
