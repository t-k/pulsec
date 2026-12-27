// LSP 3.17 lifecycle, document synchronization, diagnostics, and code actions.
import { readFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import type { ProjectOptions as LintProjectOptions } from '@pulsec/lint'
import {
  createDiagnosticsEngine,
  dependsOnOverlay,
  uriToPath,
  type Backend,
  type DiagnosticsEngine,
  type LspDiagnostic,
  type SourceResult,
} from './diagnostics.mjs'
import { TextDocument, type ContentChange, type Range, type Position } from './document.mjs'
import { isExcludedPath } from './graph.mjs'
import { isAlive, isProcessId, watchProcess } from './parent.mjs'
import { createMessageReader, encodeMessage, ErrorCodes } from './protocol.mjs'

export interface ServerOptions {
  input: NodeJS.ReadableStream
  output: NodeJS.WritableStream
  check?: boolean
  lint?: boolean
  analyzer?: boolean
  tsconfig?: string
  lintOptions?: LintProjectOptions
  /** Ask `pulsec-check-c` about documents without unsaved changes. Defaults to true. */
  native?: boolean
  debounceMs?: number
  /** The server stops when this process ends, as it does for the `processId` of `initialize`. */
  clientProcessId?: number
  /** Called whenever the type and lint diagnostics of a document have been computed. */
  onSource?: (event: SourceEvent) => void
  /** Called once, after `exit` or when the input ends. */
  onExit?: (code: number) => void
}

export interface SourceEvent {
  uri: string
  version: number
  backend: Backend
}

export interface LanguageServer {
  dispose(): void
  /** Resolves with the exit code the protocol prescribes. */
  readonly closed: Promise<number>
}

interface State {
  document: TextDocument
  path: string | undefined
  /** What has to be computed again. */
  dirty: 'all' | 'modules' | undefined
  /** The native run that may make `source` current. Whatever outdates `source` ends it. */
  run: NativeRun | undefined
  /** The native checker had its chance since `source` was outdated. */
  asked: boolean
  source: SourceResult
  diagnostics: LspDiagnostic[]
  published: string | undefined
  /** When the client last opened or changed it. The latest URI of a path is its active buffer. */
  touched: number
  /**
   * A change was lost, so `document` is not the text the client has. Until the client sends the whole
   * text, nothing is reported: positions would be wrong, and applying a fix would damage the source.
   */
  outOfSync: boolean
}

interface NativeRun {
  abort(): void
  /** Resolves when the run is over, for whatever reason. Never rejects. */
  readonly over: Promise<void>
}

interface Params {
  processId?: number | null
  rootUri?: string | null
  rootPath?: string | null
  workspaceFolders?: { uri: string }[] | null
  capabilities?: {
    textDocument?: { diagnostic?: unknown }
    workspace?: {
      workspaceEdit?: { documentChanges?: boolean }
      didChangeWatchedFiles?: { dynamicRegistration?: boolean }
      diagnostics?: { refreshSupport?: boolean }
    }
  }
  textDocument?: { uri?: string; version?: number; text?: string }
  contentChanges?: ContentChange[]
  text?: string
  changes?: { uri: string }[]
  settings?: unknown
  range?: Range
  context?: { only?: string[] }
}

const FIX_ALL = 'source.fixAll.pulsec'

const version = (): string =>
  (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version

const failure = (method: string, error: unknown): string =>
  `${method}: ${error instanceof Error ? error.message : String(error)}`

const before = (a: Position, b: Position): boolean =>
  a.line < b.line || (a.line === b.line && a.character < b.character)

const overlaps = (a: Range, b: Range): boolean => !before(a.end, b.start) && !before(b.end, a.start)

export function startServer(options: ServerOptions): LanguageServer {
  const { input, output } = options
  const settings = {
    check: options.check !== false,
    lint: options.lint !== false,
    analyzer: options.analyzer !== false,
    native: options.native !== false,
    debounceMs: options.debounceMs ?? 0,
  }
  const documents = new Map<string, State>()
  let roots: string[] = []
  let engine: DiagnosticsEngine | undefined
  let client: NonNullable<Params['capabilities']> = {}
  let initialized = false
  let shuttingDown = false
  let done = false
  let timer: NodeJS.Timeout | undefined
  let requestId = 0
  let touches = 0
  let resolveClosed: (code: number) => void
  const closed = new Promise<number>((resolve) => (resolveClosed = resolve))

  // Messages wait here while the output is full.
  const inbox: (() => void)[] = []
  let blocked = false
  let inputEnded = false
  /** The requests that wait for a native run. */
  const waiting = new Set<{ id: unknown }>()

  const send = (message: object): void => {
    if (done || output.write(encodeMessage({ jsonrpc: '2.0', ...message })) || blocked) return
    blocked = true
    input.pause()
    output.once('drain', onDrain)
  }

  function pump(): void {
    while (!done && !blocked && inbox.length) inbox.shift()!()
    if (inputEnded && !inbox.length && !waiting.size) finish(shuttingDown ? 0 : 1)
  }

  function onDrain(): void {
    blocked = false
    pump()
    if (done || blocked) return
    input.resume()
    schedule()
  }
  const fail = (id: unknown, code: number, message: string): void => send({ id, error: { code, message } })
  let toldAboutTypeScript = false
  function log(message: string): void {
    send({ method: 'window/logMessage', params: { type: 2, message } })
    // Without a usable compiler there are no type or lint diagnostics, which looks like clean code.
    if (!toldAboutTypeScript && /TypeScript \S+ is required/.test(message)) {
      toldAboutTypeScript = true
      send({ method: 'window/showMessage', params: { type: 1, message } })
    }
  }
  const request = (method: string, params?: unknown): void =>
    send({ id: `pulsec-${++requestId}`, method, params })

  const createEngine = (): DiagnosticsEngine => {
    const next = createDiagnosticsEngine({
      ...settings,
      tsconfig: options.tsconfig,
      lintOptions: options.lintOptions,
      roots,
      log,
    })
    // In the order of the last change, so that the active URI of a path wins.
    for (const state of [...documents.values()].sort((a, b) => a.touched - b.touched)) {
      if (state.path) next.setOverlay(state.path, state.document.text)
    }
    return next
  }

  function setSource(state: State, source: SourceResult): void {
    state.source = source
    state.dirty = 'modules'
    const { uri, version } = state.document
    options.onSource?.({ uri, version, backend: source.backend ?? 'ts' })
  }

  /** Forget the native run and its answer, because the document or the disk has changed. */
  function stopRun(state: State): void {
    state.run?.abort()
    state.run = undefined
    state.asked = false
  }

  let flushQueued = false

  function scheduleFlushAgain(): void {
    if (flushQueued || done || shuttingDown || blocked || timer !== undefined || pulls()) return
    flushQueued = true
    queueMicrotask(() => {
      flushQueued = false
      flushAgain()
    })
  }

  /**
   * The native run to wait for before `compute(state)`. Undefined when there is nothing to wait for:
   * `source` is current, or only a TypeScript program can make it so.
   */
  function nativeRun(state: State): Promise<void> | undefined {
    if (state.dirty !== 'all' || state.outOfSync || !engine) return undefined
    if (state.run) return state.run.over
    if (state.asked) return undefined
    state.asked = true
    const controller = new AbortController()
    let result: ReturnType<DiagnosticsEngine['nativeSource']>
    try {
      result = engine.nativeSource(state.document, controller.signal)
    } catch (error) {
      log(failure('native checker', error))
    }
    if (!result) return undefined
    const settle = (source?: SourceResult): void => {
      // An outdated run may neither store its answer nor end the run that replaced it.
      if (state.run !== run) return
      state.run = undefined
      if (source) setSource(state, source)
      scheduleFlushAgain()
    }
    const run: NativeRun = {
      abort: () => controller.abort(),
      over: result.then(settle, () => settle()),
    }
    state.run = run
    return run.over
  }

  function compute(state: State): void {
    if (!state.dirty || !engine) return
    if (state.outOfSync) {
      state.dirty = undefined
      return
    }
    if (state.dirty === 'all') setSource(state, engine.source(state.document))
    state.diagnostics = [...state.source.diagnostics, ...engine.modules(state.document)]
    state.dirty = undefined
  }

  /** Answer once nothing about the document is being computed. It may be closed or replaced by then. */
  function whenSettled(uri: string, answer: (state: State | undefined) => object): object | Promise<object> {
    const state = documents.get(uri)
    const over = state && nativeRun(state)
    if (!over) return answer(state)
    // After `shutdown` the request has been answered already, so nothing is computed for it.
    return over.then(() => (done || shuttingDown ? {} : whenSettled(uri, answer)))
  }

  /** Answers through the inbox, so that a full output holds the answer back like any other message. */
  function answerLater(id: unknown, method: string, result: Promise<object>): void {
    const waiter = { id }
    waiting.add(waiter)
    const respond = (answer: () => void): void => {
      inbox.push(() => {
        if (waiting.delete(waiter)) answer()
      })
      pump()
    }
    result.then(
      (value) => respond(() => send({ id, result: value })),
      (error) => respond(() => fail(id, ErrorCodes.InternalError, failure(method, error))),
    )
  }

  function flush(): void {
    timer = undefined
    // All runs start in the same turn, so that documents of one project share a process.
    if (!blocked) {
      for (const state of documents.values()) {
        if (state.path) void nativeRun(state)
      }
    }
    for (const [uri, state] of documents) {
      // `onDrain` schedules the rest.
      if (blocked) return
      // `flushAgain` publishes it.
      if (!state.path || state.run) continue
      compute(state)
      // The version of a document that is out of sync is not the one the client has.
      const version = state.outOfSync ? undefined : state.document.version
      const key = JSON.stringify([version, state.diagnostics])
      if (key === state.published) continue
      state.published = key
      send({ method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics: state.diagnostics } })
    }
  }

  /**
   * Whether the client pulls, in which case pushed diagnostics would be shown a second time. Without
   * refresh support it would not learn that another document or a save changed its diagnostics.
   */
  const pulls = (): boolean => !!client.textDocument?.diagnostic && !!client.workspace?.diagnostics?.refreshSupport

  /** After a native run. A pending timer or a drained output flushes anyway. */
  function flushAgain(): void {
    if (!done && !shuttingDown && !blocked && timer === undefined && !pulls()) flush()
  }

  function schedule(): void {
    // Nothing may follow the response to `shutdown`.
    if (shuttingDown || pulls()) return
    clearTimeout(timer)
    timer = setTimeout(flush, settings.debounceMs)
  }

  /** Recompute source diagnostics whose related ranges depend on the changed overlay. */
  function invalidate(changed?: State): void {
    for (const state of documents.values()) {
      if (!changed || state === changed || (changed.path && dependsOnOverlay(state.source, changed.path))) {
        stopRun(state)
        state.dirty = 'all'
      } else state.dirty ??= 'modules'
    }
    schedule()
  }

  // Pulling clients learn only this way that documents they did not touch have changed.
  function refresh(): void {
    if (pulls()) request('workspace/diagnostic/refresh')
  }

  function finish(code: number): void {
    if (done) return
    done = true
    clearTimeout(timer)
    for (const stop of watches) stop()
    for (const state of documents.values()) stopRun(state)
    waiting.clear()
    inbox.length = 0
    input.removeListener('data', onData)
    input.removeListener('end', onEnd)
    input.removeListener('close', onClose)
    output.removeListener('drain', onDrain)
    input.pause()
    resolveClosed(code)
    options.onExit?.(code)
  }

  const watches: (() => void)[] = []
  const stopWith = (pid: number): void => {
    watches.push(watchProcess(pid, () => finish(shuttingDown ? 0 : 1)))
  }

  function initialize(params: Params): object {
    client = params.capabilities ?? {}
    // An editor outside the container of the server sends an id that means nothing here.
    if (isProcessId(params.processId) && isAlive(params.processId)) stopWith(params.processId)
    const uris = params.workspaceFolders?.map((folder) => folder.uri) ?? (params.rootUri ? [params.rootUri] : [])
    roots = uris.map(uriToPath).filter((path): path is string => !!path)
    if (!roots.length && !uris.length && params.rootPath) roots = [params.rootPath]
    engine = createEngine()
    return {
      capabilities: {
        positionEncoding: 'utf-16',
        textDocumentSync: { openClose: true, change: 2, save: { includeText: true } },
        codeActionProvider: { codeActionKinds: ['quickfix', 'source.fixAll', FIX_ALL] },
        ...(pulls() ? { diagnosticProvider: { interFileDependencies: true, workspaceDiagnostics: false } } : {}),
      },
      serverInfo: { name: 'pulsec-lsp', version: version() },
    }
  }

  const activeState = (path: string): State | undefined =>
    [...documents.values()].filter((open) => open.path === path).sort((a, b) => b.touched - a.touched)[0]

  function didOpen({ textDocument }: Params): void {
    const { uri, version, text } = textDocument ?? {}
    if (typeof uri !== 'string' || typeof text !== 'string') return
    const state: State = {
      document: new TextDocument(uri, version ?? 0, text),
      path: uriToPath(uri),
      dirty: 'all',
      run: undefined,
      asked: false,
      source: { diagnostics: [], fixes: [] },
      diagnostics: [],
      published: undefined,
      touched: ++touches,
      outOfSync: false,
    }
    const replaced = documents.get(uri)
    if (replaced) stopRun(replaced)
    state.published = replaced?.published
    documents.set(uri, state)
    if (state.path) engine!.setOverlay(state.path, text)
    invalidate(state)
    if (documents.size > 1 || replaced) refresh()
  }

  function loseSync(state: State, reason: string): void {
    if (state.outOfSync) return
    state.outOfSync = true
    stopRun(state)
    state.source = { diagnostics: [], fixes: [] }
    state.diagnostics = []
    log(`${state.document.uri} is out of sync until its whole text is sent or it is opened again: ${reason}`)
    schedule()
    refresh()
  }

  function didChange({ textDocument, contentChanges }: Params): void {
    const state = documents.get(textDocument?.uri ?? '')
    if (!state) return
    const next = textDocument?.version
    if (!Array.isArray(contentChanges)) return loseSync(state, 'Malformed content changes')
    if (typeof next !== 'number' || next <= state.document.version) {
      // Without a change, nothing is lost.
      if (contentChanges.length) loseSync(state, `Version ${next} does not follow ${state.document.version}`)
      return
    }
    // Ranges only make sense in a text that both sides have.
    if (state.outOfSync && !contentChanges.some((change) => change && change.range === undefined)) return
    try {
      state.document.update(contentChanges, next)
    } catch (error) {
      return loseSync(state, (error as Error).message)
    }
    state.outOfSync = false
    // Only the version moved: publish it, there is nothing to compute.
    if (!contentChanges.length) return schedule()
    state.touched = ++touches
    if (state.path) engine!.setOverlay(state.path, state.document.text)
    invalidate(state)
    refresh()
  }

  function didSave({ textDocument, text }: Params): void {
    const state = documents.get(textDocument?.uri ?? '')
    if (!state) return
    if (typeof text === 'string' && text !== state.document.text && !state.outOfSync) {
      state.document.update([{ text }], state.document.version)
      // Saving does not change which URI of the file is active.
      if (state.path && activeState(state.path) === state) engine!.setOverlay(state.path, text)
    }
    // Type diagnostics of the other documents read the saved file from disk.
    invalidate()
    refresh()
  }

  function didClose({ textDocument }: Params): void {
    const uri = textDocument?.uri ?? ''
    const state = documents.get(uri)
    if (!state) return
    documents.delete(uri)
    stopRun(state)
    if (state.path) {
      // Another URI of the same file may still be open.
      const other = activeState(state.path)
      if (other) engine!.setOverlay(state.path, other.document.text)
      else engine!.removeOverlay(state.path)
    }
    if (state.published !== undefined) {
      send({ method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: [] } })
    }
    invalidate(state)
    refresh()
  }

  function watchedFilesChanged({ changes }: Params): void {
    const paths: string[] = []
    for (const { uri } of changes ?? []) {
      const path = uriToPath(uri)
      if (!path) continue
      // The innermost workspace folder that holds the file decides what is excluded.
      const root = roots
        .filter((folder) => path.startsWith(join(folder, sep)))
        .sort((a, b) => b.length - a.length)[0]
      if (!isExcludedPath(path, root) || engine!.isConfigInput(path)) paths.push(path)
    }
    if (!paths.length) return
    if (paths.some((path) => /[\\/](package|[jt]sconfig[^\\/]*)\.json$/.test(path))) engine!.reset()
    else engine!.filesChanged(paths)
    invalidate()
    refresh()
  }

  function configurationChanged(params: Params): void {
    const root = params.settings as { pulsec?: unknown } | null | undefined
    const next = (root?.pulsec ?? root) as Record<string, unknown> | null | undefined
    // Paths are not accepted here: a lint configuration is executable code.
    for (const key of ['check', 'lint', 'analyzer', 'native'] as const) {
      if (typeof next?.[key] === 'boolean') settings[key] = next[key] as boolean
    }
    const debounce = next?.debounceMs
    if (typeof debounce === 'number' && debounce >= 0 && debounce <= 60_000) settings.debounceMs = debounce
    engine = createEngine()
    invalidate()
    refresh()
  }

  function pullDiagnostics({ textDocument }: Params): object | Promise<object> {
    return whenSettled(textDocument?.uri ?? '', (state) => {
      if (state) compute(state)
      return { kind: 'full', items: state?.diagnostics ?? [] }
    })
  }

  function codeActions(params: Params): object | Promise<object> {
    if (!params.range) return []
    return whenSettled(params.textDocument?.uri ?? '', (state) => (state ? actionsFor(state, params) : []))
  }

  function actionsFor(state: State, { range, context }: Params): object[] {
    if (!range || state.outOfSync) return []
    const { uri } = state.document
    // Fix offsets are only valid for the text they were computed from.
    if (state.dirty === 'all') {
      compute(state)
      schedule()
    }
    const wants = (kind: string): boolean =>
      !context?.only || context.only.some((only) => kind === only || kind.startsWith(only + '.'))
    const { document, source } = state
    const workspaceEdit = (fixes: SourceResult['fixes']): object => {
      const edits = fixes.map((fix) => ({ range: document.rangeAt(fix.start, fix.end), newText: fix.newText }))
      return client.workspace?.workspaceEdit?.documentChanges
        ? { documentChanges: [{ textDocument: { uri, version: document.version }, edits }] }
        : { changes: { [uri]: edits } }
    }
    const actions: object[] = []
    if (wants('quickfix')) {
      for (const fix of source.fixes) {
        if (!overlaps(fix.diagnostic.range, range)) continue
        actions.push({
          title: `Fix ${fix.diagnostic.code}`,
          kind: 'quickfix',
          diagnostics: [fix.diagnostic],
          edit: workspaceEdit([fix]),
        })
      }
    }
    if (wants(FIX_ALL)) {
      const applied: SourceResult['fixes'] = []
      let end = -1
      let start = -1
      for (const fix of [...source.fixes].sort((a, b) => a.start - b.start || a.end - b.end)) {
        if (fix.start < end || fix.start === start) continue
        applied.push(fix)
        start = fix.start
        end = fix.end
      }
      if (applied.length) {
        actions.push({ title: 'Fix all Pulsec lint problems', kind: FIX_ALL, edit: workspaceEdit(applied.reverse()) })
      }
    }
    return actions
  }

  const requests: Record<string, (params: Params) => unknown> = {
    'textDocument/diagnostic': pullDiagnostics,
    'textDocument/codeAction': codeActions,
  }
  const notifications: Record<string, (params: Params) => void> = {
    initialized() {
      if (client.workspace?.didChangeWatchedFiles?.dynamicRegistration) {
        request('client/registerCapability', {
          registrations: [
            {
              id: 'pulsec-watched-files',
              method: 'workspace/didChangeWatchedFiles',
              registerOptions: { watchers: [{ globPattern: '**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,json}' }] },
            },
          ],
        })
      }
    },
    'textDocument/didOpen': didOpen,
    'textDocument/didChange': didChange,
    'textDocument/didSave': didSave,
    'textDocument/didClose': didClose,
    'workspace/didChangeWatchedFiles': watchedFilesChanged,
    'workspace/didChangeConfiguration': configurationChanged,
  }

  function handle(message: unknown): void {
    if (done) return
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      return fail(null, ErrorCodes.InvalidRequest, 'Invalid request')
    }
    const { jsonrpc, id, method, params } = message as {
      jsonrpc?: unknown
      id?: unknown
      method?: unknown
      params?: unknown
    }
    const validId = id === undefined || id === null || typeof id === 'string' || Number.isFinite(id)
    if (jsonrpc !== '2.0' || !validId) {
      return fail(validId ? (id ?? null) : null, ErrorCodes.InvalidRequest, 'Invalid request')
    }
    if (typeof method !== 'string') {
      // A response to one of our requests needs no action.
      if (method === undefined && ('result' in message || 'error' in message)) return
      return fail(id ?? null, ErrorCodes.InvalidRequest, 'Invalid request')
    }
    // Structured or absent. `null` counts as absent because clients send it for `shutdown` and `exit`.
    if (params !== undefined && typeof params !== 'object') {
      return fail(id ?? null, ErrorCodes.InvalidRequest, 'Invalid request')
    }
    const args = (params ?? {}) as Params
    const isRequest = id !== undefined
    try {
      if (method === 'exit') {
        if (isRequest) return fail(id, ErrorCodes.InvalidRequest, 'exit is a notification')
        return finish(shuttingDown ? 0 : 1)
      }
      if (shuttingDown) {
        if (isRequest) fail(id, ErrorCodes.InvalidRequest, 'Server is shutting down')
        return
      }
      if (method === 'initialize' && isRequest) {
        if (initialized) return fail(id, ErrorCodes.InvalidRequest, 'Already initialized')
        const result = initialize(args)
        initialized = true
        return send({ id, result })
      }
      if (!initialized) {
        if (isRequest) fail(id, ErrorCodes.ServerNotInitialized, 'Server not initialized')
        return
      }
      if (method === 'shutdown' && isRequest) {
        shuttingDown = true
        clearTimeout(timer)
        for (const waiter of waiting) fail(waiter.id, ErrorCodes.InvalidRequest, 'Server is shutting down')
        waiting.clear()
        for (const state of documents.values()) stopRun(state)
        return send({ id, result: null })
      }
      const table = isRequest ? requests : notifications
      if (!Object.hasOwn(table, method)) {
        if (isRequest) fail(id, ErrorCodes.MethodNotFound, `Method not found: ${method}`)
        return
      }
      const result = table[method](args)
      if (!isRequest) return
      if (result instanceof Promise) answerLater(id, method, result)
      else send({ id, result })
    } catch (error) {
      const text = failure(method, error)
      if (isRequest) fail(id, ErrorCodes.InternalError, text)
      else log(text)
    }
  }

  const reader = createMessageReader({
    onMessage: (message) => inbox.push(() => handle(message)),
    onError(reason, fatal) {
      inbox.push(() => {
        fail(null, ErrorCodes.ParseError, `Parse error: ${reason}`)
        if (fatal) finish(1)
      })
    },
  })
  const onData = (chunk: Buffer | string): void => {
    reader.push(chunk)
    pump()
  }
  // Messages that arrived before the end are still answered.
  const onEnd = (): void => {
    inputEnded = true
    pump()
  }
  // A destroyed stream closes without ending.
  const onClose = (): void => {
    if (!inputEnded) finish(shuttingDown ? 0 : 1)
  }
  input.on('data', onData)
  input.on('end', onEnd)
  input.on('close', onClose)
  // These stay attached: a later `error` event without a listener would crash the process.
  input.on('error', () => finish(1))
  // The client may go away while a response is being written.
  output.on('error', () => finish(1))
  output.on('close', () => finish(shuttingDown ? 0 : 1))
  if (options.clientProcessId !== undefined) stopWith(options.clientProcessId)

  return { dispose: () => finish(shuttingDown ? 0 : 1), closed }
}
