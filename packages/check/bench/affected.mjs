// Run in a directory with prepared project checkouts and the native binaries.
// Edits are made only in a temporary copy of each checkout.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const projects = [
  ['hono', 'tsconfig.build.json', 'middleware/powered-by/index.ts', "serverName ?? 'Hono'", "serverName ?? 'Example'"],
  ['ts-pattern', 'tsconfig.json', 'errors.ts', '<unserializable>', '<unknown>'],
  ['jose', 'tsconfig.json', 'jwks/remote.ts', 'Expected 200 OK', 'Expected HTTP 200 OK'],
]
// Include partial compiler use in the regression budget for the pinned fixtures.
const semanticBudget = { hono: 83, 'ts-pattern': 1, jose: 20 }
const shared = {
  hono: ['utils/url.ts', 'export const splitPath =', 'const splitPath ='],
  'ts-pattern': ['types/helpers.ts', 'export type ValueOf<', 'type ValueOf<'],
  jose: ['util/errors.ts', 'export class JOSEError extends', 'class JOSEError extends'],
}
// Change a premise of each independent check. Each edit must produce an
// error, including when the conflicting declaration is in the standard library.
const diagnostics = {
  hono: [
    ['middleware/etag/digest.ts', 'buffer1.byteLength', 'buffer1.missing'],
    ['middleware/etag/digest.ts', 'chunk = value.slice(offset)', "chunk = value.slice('bad')"],
    ['middleware/etag/digest.ts', 'await digest(chunk)', 'await digest(chunkLength)'],
    ['middleware/etag/digest.ts', 'const merged = new Uint8Array<ArrayBuffer>(', 'const merged: Uint8Array = new Uint8Array<ArrayBuffer>('],
    ['jsx/dom/context.ts', 'values.push(value)', 'values.push(1)'],
    ['jsx/dom/context.ts', 'values.pop()', 'values.pop(1)'],
    ['jsx/dom/context.ts', 'children.flat()', 'children.missing()'],
    ['jsx/dom/context.ts', '[DOM_ERROR_HANDLER]', '[absent]'],
    ['jsx/dom/context.ts', 'context.Provider = context', 'context.absent = context'],
    ['jsx/dom/context.ts', 'context.values = values', 'context.values = defaultValue'],
    ['jsx/dom/context.ts', 'throw err', 'throw missing'],
    ['jsx/dom/context.ts', 'createContextProviderFunction(values)', 'createContextProviderFunction(42)'],
    ['middleware/logger/index.ts', 'LogPrefix.Incoming', 'LogPrefix.Unknown'],
    ['middleware/logger/index.ts', 'v.replace(', 'v.missing('],
    ['middleware/logger/index.ts', 'Math.round(', 'Math.absent('],
    ['middleware/logger/index.ts', 'time(start)', 'time(path)'],
    ['middleware/logger/index.ts', 'colorStatus(c.res.status,', 'colorStatus(path,'],
    ['middleware/logger/index.ts', 'getColorEnabled(c.env)', 'getColorEnabled(1)'],
    ['middleware/logger/index.ts', 'await next()', 'await next(true)'],
    ['middleware/logger/index.ts', 'PrintFunc = console.log', 'PrintFunc = console.unknown'],
    ['middleware/body-limit/index.ts', 'if (done)', 'if (!done)'],
    ['middleware/body-limit/index.ts', 'buffer.set(value, offset)', 'buffer.set(done, offset)'],
    ['middleware/body-limit/index.ts', 'buffer = grown', 'buffer = 42'],
    ['middleware/body-limit/index.ts', 'body: buffer.subarray(0, size)', 'body: 42'],
    ['middleware/body-limit/index.ts', 'new HTTPException(413', 'new HTTPException(1234'],
    ['middleware/body-limit/index.ts', 'onError(c)', 'onError(0)'],
    ['middleware/body-limit/index.ts', 'return next()', 'return next(false)'],
    ['middleware/body-limit/index.ts', 'value.length', 'value.size'],
    ['jsx/dom/components.ts', 'fallback?: Child', 'fallback?: Child<number>'],
    ['jsx/dom/components.ts', 'Fragment({ children })', 'Fragment(false)'],
    ['jsx/dom/components.ts', '[DOM_ERROR_HANDLER]', '[missingKey]'],
    ['jsx/dom/components.ts', 'onError?.(err)', 'onError?.(missingError)'],
    ['jsx/dom/components.ts', 'err.finally(retry)', 'err.finally(1)'],
    ['jsx/dom/components.ts', 'retry: () => void', 'retry: number'],
    ['jsx/dom/components.ts', 'jsx(Fragment,', 'jsx(1,'],
    ['jsx/dom/components.ts', 'return res', 'return unknownResult'],
    ['middleware/context-storage/index.ts', 'new AsyncLocalStorage<Context>', 'new AsyncLocalStorage<number>'],
    ['middleware/context-storage/index.ts', 'asyncLocalStorage.run(c, next)', 'asyncLocalStorage.run(c, 42)'],
    ['middleware/context-storage/index.ts', 'asyncLocalStorage.getStore()', 'asyncLocalStorage.getStore(1)'],
    ['middleware/context-storage/index.ts', 'const context = tryGetContext<E>()', 'const context = tryGetContext<number>()'],
    ['middleware/context-storage/index.ts', 'if (!context)', 'if (context)'],
    ['middleware/context-storage/index.ts', 'return context\n', 'return 42\n'],
    ['utils/concurrent.ts', 'concurrency ||= DEFAULT_CONCURRENCY', "concurrency ||= 'no'"],
    ['utils/concurrent.ts', 'pool.size', 'pool.length'],
    ['utils/concurrent.ts', 'resolve(result)', 'resolve(42)'],
    ['utils/concurrent.ts', 'run(fn, promise, resolve)', 'run(promise, fn, resolve)'],
    ['utils/concurrent.ts', 'new Promise<T>', 'new Promise<number>'],
    ['utils/concurrent.ts', 'await fn()', 'await fn(1)'],
    ['utils/concurrent.ts', 'return promise as Promise<T>', 'return promise'],
    ['utils/concurrent.ts', 'pool.add(marker)', 'pool.add(null)'],
    ['middleware/request-id/request-id.ts', 'limitLength = 255', "limitLength = '255'"],
    ['middleware/request-id/request-id.ts', 'generator(c)', 'generator(1)'],
    ['middleware/request-id/request-id.ts', 'c.req.header(headerName)', 'c.req.header(limitLength)'],
    ['middleware/request-id/request-id.ts', 'reqId.length > limitLength', 'reqId.unknown > limitLength'],
    ['middleware/request-id/request-id.ts', 'c.header(headerName, reqId)', 'c.header(headerName, limitLength)'],
    ['middleware/request-id/request-id.ts', 'crypto.randomUUID(),', 'crypto.missing(),'],
    ['middleware/request-id/request-id.ts', 'await next()', 'await next(true)'],
    ['middleware/request-id/request-id.ts', 'let reqId =', 'const reqId ='],
    ['middleware/trailing-slash/index.ts', 'c.redirect(url.toString(), 301)', 'c.redirect(url.toString(), 201)'],
    ['middleware/trailing-slash/index.ts', 'new URL(c.req.url)', 'new URL(c.req.missing)'],
    ['middleware/trailing-slash/index.ts', 'c.req.path.at(-1)', "c.req.path.at('x')"],
    ['middleware/trailing-slash/index.ts', 'options.skip?.(c.req.path)', 'options.skip?.(1)'],
    ['middleware/trailing-slash/index.ts', 'c.res.status === 404', "c.res.status === '404'"],
    ['middleware/trailing-slash/index.ts', 'url.pathname.substring(0', 'url.pathname.substring(true'],
    ['middleware/trailing-slash/index.ts', 'url.pathname +=', 'url.unknown +='],
    ['middleware/trailing-slash/index.ts', 'c.res = c.redirect', 'c.req = c.redirect'],
    ['middleware/timeout/index.ts', 'new HTTPException(504', 'new HTTPException(204'],
    ['middleware/timeout/index.ts', "message: 'Gateway Timeout'", 'message: 504'],
    ['middleware/timeout/index.ts', 'exception(context)', 'exception(1)'],
    ['middleware/timeout/index.ts', 'Promise.race([next()', 'Promise.race([next(1)'],
    ['middleware/timeout/index.ts', 'timer: number', 'timer: string'],
    ['middleware/timeout/index.ts', 'clearTimeout(timer)', 'clearTimeout(false)'],
    ['middleware/timeout/index.ts', '(_, reject)', '(_, duration)'],
    ['middleware/timeout/index.ts', 'timer !== undefined', 'timer !== missing'],
    ['jsx/dom/jsx-dev-runtime.ts', 'typeof tag', 'typeof missingTag'],
    ['jsx/dom/jsx-dev-runtime.ts', 'tag = intrinsicElementTags', 'key = intrinsicElementTags'],
    ['jsx/dom/jsx-dev-runtime.ts', 'ref: props.ref', 'ref: missingProps.ref'],
    ['jsx/dom/jsx-dev-runtime.ts', 'as JSXNode', 'as MissingNode'],
    ['jsx/dom/jsx-dev-runtime.ts', 'props, undefined)', 'props, true)'],
    ['jsx/dom/jsx-dev-runtime.ts', "jsxDEV('', props", 'jsxDEV(42, props'],
    ['jsx/dom/jsx-dev-runtime.ts', 'type: tag', 'type: missingTag'],
    ['jsx/dom/jsx-dev-runtime.ts', 'key?: string', 'key: number'],
    ['jsx/jsx-dev-runtime.ts', 'node.key = key', 'node.key = 1'],
    ['jsx/jsx-dev-runtime.ts', 'node = jsxFn(tag, props, [])', 'jsxFn(tag, props, [])'],
    ['jsx/jsx-dev-runtime.ts', 'Array.isArray', 'Array.missing'],
    ['jsx/jsx-dev-runtime.ts', 'string | HtmlEscapedString', 'string | MissingBrand'],
    ['jsx/jsx-dev-runtime.ts', 'return node', 'return 42'],
    ['jsx/jsx-dev-runtime.ts', 'jsxFn(tag, props, children)', 'jsxFn(key, props, children)'],
    ['jsx/jsx-dev-runtime.ts', 'let node: JSXNode', 'let node: number'],
    ['jsx/jsx-dev-runtime.ts', 'props.children as', 'props.toString as'],
    ['validator/utils.ts', 'import type { FormValue', 'import type { Env, FormValue'],
    ['validator/utils.ts', 'Target extends keyof ValidationTargets,\n  T extends FormValue =', 'Target extends string,\n  T extends FormValue ='],
    ['validator/utils.ts', 'T extends FormValue = ParsedFormValue', 'T extends ParsedFormValue = FormValue'],
    ['validator/utils.ts', 'InferInputInner<Output, Target, T>', 'InferInputInner<Output, Target, number>'],
    ['validator/utils.ts', 'UnionToIntersection<Exclude<T, undefined>>', 'UnionToIntersection<Exclude<T, undefined>, T>'],
    ['router/reg-exp-router/matcher.ts', 'matcher[2][path]', 'matcher[3][path]'],
    ['router/reg-exp-router/matcher.ts', "Router<T>['match']", "Router<T>['absent']"],
    ['router/reg-exp-router/matcher.ts', 'return match(method, path)', 'return match(method, 42)'],
    ['router/reg-exp-router/matcher.ts', 'const index =', 'const unused = 1; const index ='],
    ['router/reg-exp-router/matcher.ts', 'export type StaticMap<T>', 'export type Unused<T> = string; export type StaticMap<T>'],
    ['router/reg-exp-router/matcher.ts', 'export type HandlerData', 'export type any<T> = T; export type HandlerData'],
    ['utils/mime.ts', 'if (!match)', 'if (match)'],
    ['utils/mime.ts', 'match[1].toLowerCase()', 'match[1].toLowerCase(1)'],
    ['utils/mime.ts', "stored.split(';', 1)", "stored.split(';', '1')"],
    ['utils/mime.ts', 'return ext', 'return 42'],
    ['utils/mime.ts', 'keyof typeof _baseMimes', 'keyof typeof missing'],
    ['utils/mime.ts', "aac: 'audio/aac'", 'aac: 123'],
    ['utils/types.ts', 'Expect<T extends true> = T', 'Expect<T extends true> = true'],
    ['utils/types.ts', 'JSONObject | JSONArray)[]', 'JSONObject | JSONArray)'],
    ['utils/types.ts', 'toJSON(): infer J', 'toJSON(): infer Missing'],
    ['utils/types.ts', 'InvalidToNull<T[number]>', "InvalidToNull<T['absent']>"],
    ['utils/types.ts', 'TError = bigint | ReadonlyArray<bigint>', 'TError = bigint | ReadonlyArray<Missing>'],
    ['utils/types.ts', 'Record<never, never>', 'Record<object, never>'],
    ['http-exception.ts', 'ContentfulStatusCode = 500', 'ContentfulStatusCode = 204'],
    ['http-exception.ts', 'options?.message', 'options.message'],
    ['http-exception.ts', 'headers: this.res.headers', 'headers: this.status'],
    ['http-exception.ts', 'new Response(this.res.body', 'new Response(this.res'],
    ['http-exception.ts', 'status: this.status', 'status: this.message'],
    ['router/trie-router/router.ts', 'this.#node.insert(method, result, handler)', 'this.#node.insert(method, result, method)'],
    ['router/trie-router/router.ts', '#node: Node<T>', '#node: Node<number>'],
    ['router/trie-router/router.ts', 'new UnsupportedPathError(path)', 'new UnsupportedPathError(handler)'],
    ['router/trie-router/router.ts', 'this.#node.search(method, path)', 'this.#node.search(method, 42)'],
    ['router/trie-router/node.ts', '[[T, Params][]]', '[[number, Params][]]'],
    ['helper/streaming/utils.ts', '@ts-expect-error', 'no suppression'],
    ['helper/streaming/utils.ts', 'export let', 'export const'],
    ['helper/streaming/utils.ts', "version.startsWith('1.1')", 'version.startsWith(1)'],
    ['helper/streaming/utils.ts', '= () => result', '= () => version'],
    ['jsx/intrinsic-elements.ts', 'onScroll?: (event: Event)', 'onScroll?: (event: MissingEvent)'],
    ['jsx/intrinsic-elements.ts', 'placeholder?: string | undefined', 'placeholder?: number | undefined'],
    ['jsx/intrinsic-elements.ts', 'OptionalPrefixToken<AutoFillContactKind>', 'OptionalPrefixToken<number>'],
    ['jsx/intrinsic-elements.ts', 'section-${string}', 'section-${CSSProperties}'],
    ['jsx/intrinsic-elements.ts', 'extends JSXAttributes, EventAttributes', 'extends MissingAttributes, EventAttributes'],
    ['jsx/intrinsic-elements.ts', 'extends JSX.IntrinsicElements', 'extends JSX.MissingElements'],
    ['helper/streaming/text.ts', 'stream(c, cb, onError)', 'stream(c, onError, cb)'],
    ['helper/streaming/index.ts', 'export { stream }', 'export type { stream }'],
    ['helper/streaming/text.ts', 'cb: (stream: StreamingApi)', 'cb: (stream: number)'],
    ['helper/streaming/text.ts', "'Content-Type', TEXT_PLAIN", "'Content-Type', 42"],
    ['helper/streaming/text.ts', 'c.header(', 'c.unknownHeader('],
    ['jsx/types.ts', 'JSX.CSSProperties', 'JSX.MissingProperties'],
    ['jsx/types.ts', 'globalThis.MouseEvent', 'globalThis.MissingEvent'],
    ['jsx/types.ts', 'ReactElement<P = any', 'ReactElement<P'],
    ['jsx/types.ts', 'export type { RefObject }', 'export type { MissingRef }'],
    ['jsx/types.ts', 'props: P', 'props: MissingProps'],
    ['utils/color.ts', "env && 'NO_COLOR' in env", "'NO_COLOR' in env"],
    ['utils/color.ts', 'process?.env', 'unavailableProcess?.env'],
    ['utils/color.ts', 'globalThis as any', 'globalThis as unknown'],
    ['utils/color.ts', 'return !isNoColor', 'return 1'],
    ['utils/jwt/types.ts', 'Array.isArray(expected)', 'Array.isArray(aud)'],
    ['utils/jwt/types.ts', "allowedAlgorithms.join(', ')", 'allowedAlgorithms.join(1)'],
    ['utils/jwt/types.ts', "this.name = 'JwtAlgorithmRequired'", 'this.name = 1'],
    ['utils/jwt/types.ts', '[key: string]: unknown', '[key: boolean]: unknown'],
    ['utils/jwt/types.ts', 'export type { HonoJsonWebKey }', 'export type { MissingKey }'],
    ['utils/buffer.ts', 'va.getUint8(i)', 'va.getUint8(a)'],
    ['utils/buffer.ts', 'hashFunction(a)', 'hashFunction(1)'],
    ['utils/buffer.ts', 'const [sa, sb]', 'const [sa, sb, extra]'],
    ['utils/buffer.ts', 'return response.formData()', 'return response.text()'],
    ['utils/crypto.ts', 'createHash(data, algorithm)', 'createHash(data, 1)'],
    ['utils/crypto.ts', 'name: algorithm.name', 'name: algorithm.missing'],
    ['utils/crypto.ts', 'sourceBuffer = data', 'void data'],
    ['utils/crypto.ts', '.slice(-2)', ".slice('x')"],
    ['utils/basic-auth.ts', 'if (!userPass)', 'if (userPass)'],
    ['utils/basic-auth.ts', 'decodeBase64(match[1])', 'decodeBase64(123)'],
    ['utils/basic-auth.ts', 'username: userPass[1]', 'username: userPass[false]'],
    ['utils/basic-auth.ts', 'password: userPass[2]', 'other: userPass[2]'],
    ['utils/encode.ts', 'binary.charCodeAt(j)', 'binary.charCodeAt(binary)'],
    ['utils/encode.ts', 'fromCharCode(bytes[i])', 'fromCharCode(bytes)'],
    ['utils/encode.ts', 'new ArrayBuffer(binary.length)', 'new ArrayBuffer(binary)'],
    ['middleware/pretty-json/index.ts', 'query(targetQuery)', 'query(123)'],
    ['middleware/pretty-json/index.ts', 'contentType && jsonContentTypeRegex', 'jsonContentTypeRegex'],
    ['middleware/pretty-json/index.ts', 'body?.cancel()', 'body.cancel()'],
    ['middleware/pretty-json/index.ts', 'options?.space ?? 2', 'options?.space ?? false'],
    ['middleware/powered-by/index.ts', "options?.serverName ?? 'Hono'", 'options?.serverName ?? 1'],
    ['middleware/powered-by/index.ts', 'await next()', 'await next(42)'],
    ['middleware/powered-by/index.ts', 'c.res.headers.set', 'c.res.headers.delete'],
    ['types.ts', 'export type Next = ()', 'export type Next = (value: string)'],
    ['jsx/children.ts', 'child: Child, index: number', 'child: Child, index: string'],
    ['jsx/children.ts', 'return children[0]', "return children['x']"],
    ['jsx/children.ts', '.forEach(fn)', '.forEach(42)'],
    ['jsx/base.ts', '  | Child[]\n', '  | bigint\n'],
    ['router/utils.ts', 'segment.slice(0, -1)', "segment.slice(0, 'x')"],
    ['router/utils.ts', 'a.indexOf(v)', 'a.indexOf(i)'],
    ['router/utils.ts', 'new UnsupportedPathError(path)', 'new UnsupportedPathError(1)'],
    ['router/utils.ts', 'string[] | null', 'string[]'],
    ['middleware/serve-static/path.ts', "p !== ''", 'p !== 1'],
    ['middleware/serve-static/path.ts', 'resolved.push(segment)', 'resolved.push(1)'],
    ['utils/filepath.ts', 'root: options.root', 'root: 123'],
    ['utils/filepath.ts', 'options.defaultDocument', 'options.missing'],
    ['jsx/intrinsic-element/common.ts', "script: ['src']", 'script: [123]'],
    ['jsx/intrinsic-element/common.ts', "tagName === 'link'", "tagName === 'link' && tagName === 'meta'"],
    ['helper/handler/define-middleware.ts', 'P extends string = string', 'P extends string = number'],
    ['jsx/index.ts', 'StrictMode: Fragment,', 'StrictMode: MissingFragment,'],
    ['router.ts', 'Result<T> = [[T, ParamIndexMap]', 'Result<T> = [[T, MissingMap]'],
    ['utils/jwt/utf8.ts', 'new TextEncoder()', 'new TextDecoder()'],
    ['utils/compress.ts', '$)/i', '$)/ii'],
    ['hono.ts', 'options.router ??', 'options.missing ??'],
    ['preset/tiny.ts', 'new PatternRouter()', 'new PatternRouter(42)'],
    ['preset/quick.ts', 'routers: [', 'invalid: ['],
    ['router/trie-router/router.ts', 'match(method: string, path: string): Result<T>', 'match(method: string, path: string): boolean'],
    ['middleware/request-id/index.ts', 'extends RequestIdVariables', 'extends MissingVariables'],
    ['jsx/constants.ts', 's?: (onChange', 's: (onChange'],
    ['helper/conninfo/types.ts', '=> ConnInfo', '=> MissingInfo'],
  ],
  'ts-pattern': [
    ['internals/helpers.ts', 'value is Object', 'missing is Object'],
    ['internals/helpers.ts', 'const matcher = pattern[symbols.matcher]()', 'const matcher = pattern[symbols.isVariadic]()'],
    ['internals/helpers.ts', 'if (matched && selections)', 'if (matched)'],
    ['internals/helpers.ts', 'matchPattern(subPattern, startValues[i], select)', 'matchPattern(subPattern, startValues[i])'],
    ['internals/helpers.ts', 'value.slice(0, startPatterns.length)', "value.slice('bad', startPatterns.length)"],
    ['internals/helpers.ts', 'getSelectionKeys?.()', 'getSelectionKeys()'],
    ['internals/helpers.ts', 'acc.concat(f(x))', 'acc.concat(x)'],
    ['match.ts', 'this.state.matched', 'this.state.unknown'],
    ['match.ts', 'this.exhaustive()', 'this.otherwise()'],
    ['match.ts', 'handler(selections, this.input)', 'handler(selections, selections)'],
    ['match.ts', 'Match<input, output>', 'Match<input>'],
    ['match.ts', 'selected[key] = value', 'selected[false] = value'],
    ['match.ts', 'matched: true as const', 'matched: true'],
    ['match.ts', 'new NonExhaustiveError(input)', 'new NonExhaustiveError()'],
    ['is-matching.ts', 'P.narrow<T, P>', 'P.narrow<T>'],
    ['is-matching.ts', 'matchPattern(pattern, value, () => {})', 'matchPattern(pattern, value)'],
    ['is-matching.ts', 'const [pattern, value] = args', 'const [pattern, value, more] = args'],
    ['is-matching.ts', 'args.length === 2', 'args.length === 3'],
    ['types/Pattern.ts', "matcherType extends MatcherType = 'default'", "matcherType extends MatcherType = 'missing'"],
    ['types/Pattern.ts', 'selections extends SelectionType = None', 'selections extends SelectionType = string'],
    ['types/Pattern.ts', '[symbols.override]: a', '[symbols.absent]: a'],
    ['types/Pattern.ts', '[matcher](): MatcherProtocol', '[missing](): MatcherProtocol'],
    ['types/Match.ts', '...patterns: ps,', '...patterns: boolean,'],
    ['types/Match.ts', 'typeof invalidPattern', 'typeof missingPattern'],
    ['types/Match.ts', 'Match<i, output, handledCases>', 'Match<i, output, number>'],
    ['types/InvertPattern.ts', 'Extract<optKeys, keyof p>', 'Exclude<optKeys, keyof p>'],
    ['types/InvertPattern.ts', 'infer narrowedOrFn extends Fn', 'infer narrowedOrFn extends unknown'],
    ['types/FindSelected.ts', 'custom: never;', 'missing: never;'],
    ['types/FindSelected.ts', 'symbols.anonymousSelectKey extends', 'symbols.missingKey extends'],
    ['types/helpers.ts', "it['length'];", "it['missing'];"],
    ['types/helpers.ts', 'Take<tail, Prev<it>', 'Take<tail, string'],
    ['types/BuildMany.ts', 'Iterator<head>', 'Iterator<string>'],
    ['types/KnownPattern.ts', 'AnyPattern<a[k]>', 'AnyPattern<a[unknown]>'],
    ['types/IsMatching.ts', 'Length<a>', 'Length<number>'],
    ['types/ExtractPreciseValue.ts', 'Omit<b, keyof a>', 'Omit<b, unknown>'],
    ['types/DistributeUnions.ts', 'Length<path>', 'Length<boolean>'],
    ['types/PrimitivePattern.ts', 'Matcher<input, unknown, any, any>', 'Matcher<input, unknown, unknown, any>'],
  ],
  jose: [
    ['lib/deflate.ts', 'if (done) break', 'if (!done) break'],
    ['lib/deflate.ts', 'chunks.push(value)', 'chunks.push(done)'],
    ['lib/deflate.ts', 'value.byteLength', 'value.size'],
    ['lib/deflate.ts', 'writer.close()', 'writer.close(1)'],
    ['lib/deflate.ts', 'reader.cancel()', 'reader.releaseLock()'],
    ['lib/deflate.ts', 'concat(...chunks)', 'concat(chunks)'],
    ['lib/deflate.ts', "new CompressionStream('deflate-raw')", "new CompressionStream('bad')"],
    ['lib/deflate.ts', 'protectedHeader?.zip', 'protectedHeader.zip'],
    ['jwt/encrypt.ts', '[undefined!]', '[undefined]'],
    ['jwt/encrypt.ts', 'this.#replicateIssuerAsHeader = true', 'this.#replicateIssuerAsHeader = 1'],
    ['jwt/encrypt.ts', 'header.iss =', 'header.alg ='],
    ['jwt/encrypt.ts', "jwtClaim(this, 'sub')", "jwtClaim(this, 'other')"],
    ['jwt/encrypt.ts', 'input[1] = header', 'input[0] = header'],
    ['jwt/encrypt.ts', 'jwtClaimsSetBytes(this)', 'jwtClaimsSetBytes(undefined)'],
    ['jwt/encrypt.ts', 'this.#input[5] = cek', 'this.#input[9] = cek'],
    ['jwt/encrypt.ts', '...input[1]', '...input[11]'],
    ['jwt/sign.ts', 'payload?: types.JWTPayload', 'payload?: number'],
    ['jwt/sign.ts', 'types.ProduceJWT', 'types.MissingInterface'],
    ['jwt/sign.ts', 'extends SignJWT_base', 'extends MissingBase'],
    ['jwt/sign.ts', 'jwtClaimsSetBytes(this)', 'jwtClaimsSetBytes(1)'],
    ['jwt/sign.ts', 'new JWTInvalid(', 'new JWTInvalid(1, '],
    ['jwt/sign.ts', 'options?.crit', 'options?.missing'],
    ['jwt/sign.ts', 'this.#protectedHeader = protectedHeader', 'this.#protectedHeader = 1'],
    ['jwt/sign.ts', 'async sign(', 'async setIssuer('],
    ['lib/jwe_algorithms.ts', 'asymmetricKeyType }) =>', 'asymmetricKeyType })\n=>'],
    ['lib/jws_algorithms.ts', 'secret: true, subtle', 'readonly secret: true, subtle'],
    ['lib/jwe_algorithms.ts', "mode: 'key-wrapping',", "mode: 'absent',"],
    ['lib/jwe_algorithms.ts', "KeyDescriptor['subtle']", "KeyDescriptor['missing']"],
    ['lib/jwe_algorithms.ts', 'namedCurve: crv!', 'namedCurve: 42'],
    ['lib/jwe_algorithms.ts', "crv === 'X25519'", 'crv === 1'],
    ['lib/jwe_algorithms.ts', 'table<JWEConventionalAlgorithm>', 'table<JWEIntegratedEncryptionAlgorithm>'],
    ['lib/jwe_algorithms.ts', 'aeskw(128, true)', 'aeskw(128, 1)'],
    ['lib/jwe_algorithms.ts', 'types.CryptoKey', 'types.MissingInput'],
    ['lib/jwe_algorithms.ts', "algorithm.mode === 'key-agreement-with-key-wrapping'", "algorithm.mode === 'absent'"],
    ['lib/jwe_algorithms.ts', 'ENC[enc]', 'JWE[enc]'],
    ['lib/jwe_algorithms.ts', 'ivBits: cbc ? 128 : 96', 'ivBits: cbc ? true : 96'],
    ['lib/jws_algorithms.ts', "['verify']", "['unsupported']"],
    ['lib/jws_algorithms.ts', 'mldsa(44)', 'mldsa(45)'],
    ['lib/jws_algorithms.ts', 'rsa(256, 32)', 'rsa(256, 33)'],
    ['lib/jws_algorithms.ts', 'signing: subtle, usages: sig', 'usages: sig'],
    ['lib/jws_algorithms.ts', 'saltLength?: number', 'saltLength?: string'],
    ['lib/jws_algorithms.ts', "['raw-public', 'raw-seed']", "['raw-public', 'raw']"],
    ['lib/jws_algorithms.ts', 'if (!entry)', 'if (entry)'],
    ['lib/jws_algorithms.ts', 'return entry', 'return alg'],
    ['lib/key_descriptor.ts', 'minRsaBits?: number', 'minRsaBits?: string'],
    ['util/errors.ts', 'this.name = this.constructor.name', 'this.name = 1'],
    ['util/errors.ts', 'this.payload = payload', 'this.payload = 42'],
    ['util/errors.ts', 'static override code', 'static code'],
    ['util/errors.ts', 'AsyncIterableIterator<types.CryptoKey>', 'AsyncIterableIterator<types.Missing>'],
    ['util/errors.ts', 'captureStackTrace?.', 'missing?.'],
    ['util/errors.ts', 'this.claim = claim', 'this.claim = payload'],
    ['types.d.ts', '  alg: string', '  alg: number'],
    ['types.d.ts', 'protectedHeader: IProtectedHeader, token: IToken', 'protectedHeader?: IProtectedHeader, token: IToken'],
    ['types.d.ts', "Pick<FlattenedJWE, 'encrypted_key'", "Pick<FlattenedJWE, 'missing'"],
    ['types.d.ts', 'KeyType extends CryptoKey | Uint8Array = CryptoKey | Uint8Array', 'KeyType extends CryptoKey | Uint8Array = number'],
    ['types.d.ts', 'Extract<R, { type: string }>', 'Extract<Missing, { type: string }>'],
    ['types.d.ts', 'setAudience(audience: string | string[]): this', 'setAudience(audience: string | string[]): Missing'],
    ['util/decode_jwt.ts', 'unknown extends PayloadType', 'unknown extends MissingType'],
    ['util/decode_jwt.ts', 'b64u(encodedPayload)', 'b64u(length)'],
    ['util/decode_jwt.ts', "throw new JWTInvalid('Failed to base64url", "new JWTInvalid('Failed to base64url"],
    ['util/decode_jwt.ts', 'isObject<types.JWTPayload>', 'isObject<types.Missing>'],
    ['util/decode_jwt.ts', 'strictDecoder.decode(claimsSetBytes)', 'strictDecoder.decode(jwt)'],
    ['util/decode_protected_header.ts', 'token.protected', 'token.missing'],
    ['util/decode_protected_header.ts', "typeof encodedProtectedHeader !== 'string'", "typeof encodedProtectedHeader === 'string'"],
    ['util/decode_protected_header.ts', 'parseJoseHeader<ProtectedHeaderParameters>', 'parseJoseHeader<unknown>'],
    ['util/decode_protected_header.ts', 'encodedProtectedHeader, TypeError, invalid', 'encodedProtectedHeader, invalid, TypeError'],
    ['util/decode_protected_header.ts', "token.split('.')", 'token.split(0)'],
    ['lib/buffer_utils.ts', 'acc + length', 'acc + missing'],
    ['lib/buffer_utils.ts', 'buf.set(buffer, i)', 'buf.set(buffers, i)'],
    ['lib/buffer_utils.ts', 'writeUInt32BE(buf, high, 0)', 'writeUInt32BE(buf, high, buf)'],
    ['lib/buffer_utils.ts', 'subtle.digest(algorithm,', 'subtle.digest(42,'],
    ['lib/buffer_utils.ts', '// @ts-ignore', '// directive removed'],
    ['lib/buffer_utils.ts', 'binary.charCodeAt(i)', 'binary.charCodeAt(binary)'],
    ['util/base64url.ts', 'decoder.decode(input)', 'decoder.decode(1)'],
    ['util/base64url.ts', 'encoder.encode(input)', 'encoder.encode(false)'],
    ['util/base64url.ts', 'input, true)', 'input, 0)'],
    ['jwe/compact/decrypt.ts', 'prepareDecrypt(options)', 'prepareDecrypt(1)'],
    ['jwe/compact/decrypt.ts', 'types.ResolvedKey<KeyType>', 'types.ResolvedKey<number>'],
    ['jws/compact/verify.ts', 'const [result]', 'const [,,result]'],
    ['jws/compact/verify.ts', 'key as types.KeyInput | VerifyGetKey', 'key as number'],
    ['jwe/flattened/decrypt.ts', '{ ...shared, ...recipient }', '{ ...recipient }'],
    ['jwe/flattened/decrypt.ts', 'checkRecipient(snapshot)', 'checkRecipient(false)'],
    ['jws/flattened/verify.ts', 'snapshotJws(jws)', 'snapshotJws(0)'],
    ['jws/flattened/verify.ts', '    encodeJsonUnencodedPayload,', '    42,'],
    ['jwe/compact/encrypt.ts', 'this.#input[5] = cek', 'this.#input[55] = cek'],
    ['jwe/compact/encrypt.ts', 'compactJWE(await createJWE', 'compactJWE(createJWE'],
    ['jwe/flattened/encrypt.ts', 'this.#input = [plaintext]', 'this.#input = []'],
    ['jwe/flattened/encrypt.ts', 'return createJWE(', 'return missing('],
    ['jws/compact/sign.ts', '#protectedHeader!:', '#protectedHeader:'],
    ['jws/flattened/sign.ts', 'options?.crit', 'options?.missing'],
    ['lib/jwe_encrypt.ts', 'cek?: Uint8Array,', 'cek?: string,'],
    ['lib/jws_sign.ts', 'payload: Uint8Array,', 'payload: number,'],
    ['lib/key_algorithm.ts', 'JWS[alg]', 'JWS[source]'],
    ['lib/key_algorithm.ts', 'unsupportedAlg(source)', 'unsupportedAlg(42)'],
    ['lib/key_algorithm.ts', 'import { JWE }', 'import type { JWE }'],
    ['lib/key_algorithm.ts', ' : undefined)', ' : false)'],
    ['lib/jws_algorithms.ts', 'JWSAlgorithm extends KeyDescriptor', 'JWSAlgorithm'],
    ['lib/key_descriptor.ts', 'publicKey: KeyUsage[]', 'publicKey: Missing[]'],
    ['lib/key_descriptor.ts', 'entries[alg]', 'entries[missing]'],
    ['lib/key_descriptor.ts', 'return out', 'return entries'],
    ['lib/key_descriptor.ts', 'asymmetricKeyType?: string', 'asymmetricKeyType?: Missing'],
    ['key/generate_key_pair.ts', 'getModulusLengthOption(options)', 'getModulusLengthOption(42)'],
    ['key/generate_key_pair.ts', 'entry.resolve({ crv })', 'entry.resolve(42)'],
    ['key/generate_key_pair.ts', 'options?.modulusLength', 'options?.missing'],
    ['lib/validate.ts', '!(parameter in recognized)', '!(true in recognized)'],
    ['lib/validate.ts', 'protectedHeader.crit.length === 0', "protectedHeader.crit.length === '0'"],
    ['lib/validate.ts', 'algorithms.some((s) => typeof s !== \'string\')', 'algorithms.some(42)'],
    ['key/generate_secret.ts', 'keyLengthBits = +alg.slice(-3)', "keyLengthBits = 'bad'"],
    ['key/generate_secret.ts', 'options?.extractable', 'options?.missing'],
    ['key/generate_secret.ts', 'unsupportedAlg(algArgument)', 'unsupportedAlg(42)'],
    ['key/export.ts', 'return exportPublic(key)', 'return exportPublic(42)'],
    ['key/export.ts', "return key.export({ format: 'jwk' })", "return key.export({ format: 'bad' })"],
    ['key/export.ts', 'return jwk', 'return 42'],
    ['jwk/embedded.ts', 'return key', 'return 42'],
    ['jwk/embedded.ts', 'jwk.use !== undefined', 'jwk.missing !== undefined'],
    ['jwk/embedded.ts', 'jwkToKey(entry, jwk, true)', 'jwkToKey(entry, 42, true)'],
    ['jwk/embedded.ts', "key.type !== 'public'", 'key.type !== 42'],
    ['index.ts', 'export const cryptoRuntime', "document.createElement('button').addEventListener('click', event => event.missing)\nexport const cryptoRuntime"],
    ['index.ts', 'export { errors }', 'export { missing }'],
    ['index.ts', 'export const cryptoRuntime', 'declare global { interface String { at: number } }\nexport const cryptoRuntime'],
  ],
}
const work = mkdtempSync(join(tmpdir(), 'pulsec-affected-'))
try {
  for (const [project, config, file, from, to] of projects) {
    const cwd = join(work, project)
    cpSync(project, cwd, { recursive: true, filter: path => !path.endsWith('/.git') })
    const path = join(cwd, 'src', file)
    const original = readFileSync(path, 'utf8')
    assert.ok(original.includes(from))
    const edited = original.replace(from, to)
    const [sharedFile, before, after] = shared[project]
    const common = join(cwd, 'src', sharedFile)
    const publicSource = readFileSync(common, 'utf8')
    assert.ok(publicSource.includes(before))
    for (const mode of ['check', 'lint']) {
      function run(binary, reference, cache = true) {
        const args = [mode, '--json', '-p', config]
        if (reference) args.push('--reference')
        else if (cache) args.push('--cache-dir', join(work, project + '-' + mode + '-' + binary))
        const start = performance.now()
        const { stdout, stderr, status } = spawnSync(resolve(binary), args, {
          cwd, encoding: 'utf8', env: { ...process.env, PULSEC_NATIVE_STATS: '1' },
        })
        const ms = Math.round(performance.now() - start)
        assert.ok(status === 0 || status === 1, stderr)
        return { status, reports: JSON.parse(stdout), stats: stderr === '' && mode === 'lint' && cache && !reference ? { replay: true } : JSON.parse(stderr), ms }
      }
      for (const [step, source] of [
        ['cold', original],
        ['body', edited],
        ['error', edited + "\nexport const pulsecInvalid: number = 'bad';\nPromise.resolve();\n"],
        ['fixed', edited],
        ['shared', edited],
      ]) {
        writeFileSync(path, source)
        if (step === 'shared') writeFileSync(common, publicSource.replace(before, after))
        const ref = run('pulsec-native', true)
        if (mode === 'check') assert.equal(ref.status, Number(step === 'error' || step === 'shared'), JSON.stringify(ref.reports).slice(0, 500))
        for (const binary of ['baseline', 'pulsec-native']) {
          if (!existsSync(binary)) continue
          const result = run(binary, false)
          assert.equal(result.status, ref.status)
          assert.deepEqual(result.reports, ref.reports)
          if (binary === 'pulsec-native' && mode === 'check') {
            assert.equal(result.stats.FullFallback, 0, project + ' ' + step)
          }
          if (binary === 'pulsec-native' && mode === 'check' && step === 'cold') {
            const { Reused, Independent, Forwarded, Semantic, Shared, FullFallback } = result.stats
            assert.equal(Reused, 0)
            assert.equal(Independent + Forwarded + Semantic, ref.stats.Semantic)
            assert.equal(Shared + FullFallback, Semantic)
            assert.ok(Semantic <= semanticBudget[project], JSON.stringify(result.stats))
          }
          console.log(project, mode, step, binary, result.reports.length, JSON.stringify(result.stats), result.ms)
        }
      }
      writeFileSync(path, original)
      writeFileSync(common, publicSource)
      if (mode === 'check') {
        for (const [relative, match, replacement] of diagnostics[project]) {
          const target = join(cwd, 'src', relative)
          const text = readFileSync(target, 'utf8')
          assert.ok(text.includes(match), relative)
          writeFileSync(target, text.replace(match, replacement))
          const ref = run('pulsec-native', true)
          const result = run('pulsec-native', false, false)
          assert.equal(ref.status, 1, [relative, match, replacement].join(' → '))
          assert.equal(result.status, ref.status, relative)
          assert.deepEqual(result.reports, ref.reports, relative)
          assert.equal(result.stats.Reused, 0)
          if (project === 'jose') assert.equal(result.stats.Ambient, replacement.includes('declare global') ? 0 : 50)
          console.log(project, 'diagnostics', relative, result.reports.length)
          writeFileSync(target, text)
        }
      }
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
