'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

function loadAnalyzer() {
  if (!__dirname.includes(`${path.sep}node_modules${path.sep}`)) {
    try {
      return require('../../analyzer/src/index.cjs');
    } catch {
      // fall through
    }
  }
  return require('@pulsec/analyzer');
}

function loadPulsec() {
  if (!__dirname.includes(`${path.sep}node_modules${path.sep}`)) {
    try {
      return require('../../../src/compiler.cjs');
    } catch {
      // fall through
    }
  }
  return require('pulsec');
}

const analyzer = loadAnalyzer();
const pulsec = loadPulsec();

function toPosix(p) {
  return p.replace(/\\/g, '/');
}

function normalizeId(file, isVirtual) {
  if (isVirtual) {
    const norm = path.posix.normalize(toPosix(file));
    return norm.startsWith('./') ? norm.slice(2) : norm;
  }
  return toPosix(path.resolve(file));
}

function compileModuleForHmr(file, source) {
  const text = typeof source === 'string' ? source : Buffer.from(source).toString('utf8');
  if (file.endsWith('.json')) {
    return `module.exports = ${text};`;
  }
  const isTs = /\.[cm]?tsx?$/i.test(file);
  if (!isTs) return text;
  const res = pulsec.compile(text, { file, module: 'esm' });
  return res && typeof res.code === 'string' ? res.code : text;
}

/**
 * Create an in-memory HMR client runtime (usable in both browser and Node.js tests).
 * Enforces strict `baseEpoch` continuity, `dispose`/`data` handoff, and automatic
 * `full-reload` fallback on missing/out-of-order patches or runtime errors.
 */
function createHmrRuntime(initialEpoch = 1) {
  let clientEpoch = initialEpoch;
  const factories = new Map();     // stableId -> (exports, require, hot) => void
  const instances = new Map();     // stableId -> { exports, hot, disposeCbs, acceptSelfCb, acceptDepCbs, data }

  function createHotContext(id, prevData) {
    const inst = {
      exports: {},
      data: prevData || {},
      disposeCbs: [],
      acceptSelfCb: null,
      acceptDepCbs: new Map(),
      hot: null,
    };
    inst.hot = {
      data: inst.data,
      accept(depOrCb, maybeCb) {
        if (typeof depOrCb === 'function' || depOrCb === undefined) {
          inst.acceptSelfCb = depOrCb || (() => {});
        } else if (typeof depOrCb === 'string') {
          inst.acceptDepCbs.set(depOrCb, maybeCb || (() => {}));
        } else if (Array.isArray(depOrCb)) {
          for (const d of depOrCb) inst.acceptDepCbs.set(d, maybeCb || (() => {}));
        }
      },
      dispose(cb) {
        if (typeof cb === 'function') inst.disposeCbs.push(cb);
      },
      invalidate() {
        throw new Error('HMR_INVALIDATE');
      },
    };
    return inst;
  }

  function register(id, factory) {
    factories.set(id, factory);
  }

  function execModule(id) {
    if (instances.has(id)) return instances.get(id).exports;
    const factory = factories.get(id);
    if (!factory) throw new Error(`HMR module not registered: ${id}`);
    const inst = createHotContext(id, {});
    instances.set(id, inst);
    factory(inst.exports, execModule, inst.hot);
    return inst.exports;
  }

  function applyPatch(patch) {
    if (!patch || typeof patch !== 'object') {
      return { applied: false, action: 'full-reload', reason: 'invalid-patch', epoch: clientEpoch };
    }
    if (patch.type === 'full-reload') {
      return { applied: false, action: 'full-reload', reason: patch.reason || 'unaccepted', epoch: clientEpoch };
    }
    /* Strict baseEpoch check: reject missing/out-of-order/stale patches (Astra Must Fix #8) */
    if (patch.baseEpoch !== clientEpoch) {
      return {
        applied: false,
        action: 'full-reload',
        reason: `epoch-mismatch (expected baseEpoch=${clientEpoch}, got ${patch.baseEpoch})`,
        epoch: clientEpoch,
      };
    }

    /* Snapshot previous factories & instances for atomic rollback on runtime error */
    const prevFactories = new Map(factories);
    const prevInstances = new Map(instances);

    try {
      for (const upd of patch.updates || []) {
        if (typeof upd.factory === 'function') {
          factories.set(upd.id, upd.factory);
        }
      }

      const reEvaluated = [];
      for (const b of patch.boundaries || []) {
        const boundaryId = b.file;
        const targets = b.acceptedTargets || [boundaryId];
        for (const tid of targets) {
          const oldInst = instances.get(tid);
          const nextData = {};
          if (oldInst) {
            for (const cb of oldInst.disposeCbs) cb(nextData);
          }
          const factory = factories.get(tid);
          if (!factory) throw new Error(`Missing updated factory for ${tid}`);
          const nextInst = createHotContext(tid, nextData);
          instances.set(tid, nextInst);
          factory(nextInst.exports, execModule, nextInst.hot);
          reEvaluated.push(tid);

          if (boundaryId === tid && oldInst && oldInst.acceptSelfCb) {
            oldInst.acceptSelfCb(nextInst.exports);
          } else if (boundaryId !== tid) {
            const bInst = instances.get(boundaryId);
            if (bInst && bInst.acceptDepCbs.has(tid)) {
              bInst.acceptDepCbs.get(tid)(nextInst.exports);
            }
          }
        }
      }

      clientEpoch = patch.epoch;
      return { applied: true, action: 'updated', epoch: clientEpoch, reEvaluated };
    } catch (err) {
      /* Atomic rollback on error or hot.invalidate() */
      factories.clear();
      for (const [k, v] of prevFactories) factories.set(k, v);
      instances.clear();
      for (const [k, v] of prevInstances) instances.set(k, v);
      return {
        applied: false,
        action: 'full-reload',
        reason: err instanceof Error ? err.message : String(err),
        epoch: clientEpoch,
      };
    }
  }

  return {
    get epoch() { return clientEpoch; },
    register,
    require: execModule,
    applyPatch,
    getExports(id) {
      const inst = instances.get(id);
      return inst ? inst.exports : undefined;
    },
  };
}

/**
 * Create a persistent incremental bundler context with HMR patch generation.
 */
function createBundler(options = {}, bundleFn) {
  const isVirtual = Boolean(options.files && typeof options.files === 'object');
  const fileMap = isVirtual ? { ...options.files } : null;
  const cache = analyzer.createAnalyzerCache();
  const entries = Array.isArray(options.entries)
    ? options.entries
    : (options.entry ? [options.entry] : []);
  if (entries.length === 0) {
    throw new Error('createBundler() requires `entry` or non-empty `entries`');
  }

  let epoch = 0;
  let graph = analyzer.buildDependencyGraph({
    entries,
    files: fileMap || undefined,
    tsconfig: options.tsconfig,
    external: options.external,
    resolveNodeModules: options.resolveNodeModules !== false,
    runtimeOnly: true,
    cache,
  });

  let lastResult = null;

  function build() {
    lastResult = bundleFn({
      ...options,
      entries,
      files: fileMap || undefined,
    });
    epoch++;
    return { ...lastResult, epoch };
  }

  function update(changedFiles, updateOpts = {}) {
    const list = Array.isArray(changedFiles) ? changedFiles : [changedFiles];
    const baseEpoch = epoch;
    const nextEpoch = epoch + 1;

    /* Compute pre-update deletion impact before removing deleted nodes from graph */
    const deletedNodes = [];
    if (isVirtual && updateOpts.files) {
      for (const [k, v] of Object.entries(updateOpts.files)) {
        const nk = normalizeId(k, true);
        if (v === null || v === undefined) {
          if (graph.nodes.has(nk)) deletedNodes.push(nk);
          delete fileMap[k];
          delete fileMap[nk];
        } else {
          fileMap[nk] = v;
        }
      }
    }

    const prePlan = deletedNodes.length > 0 ? graph.computeHmrUpdate(deletedNodes) : null;

    /* Incrementally update dependency graph */
    graph.update(list, { files: updateOpts.files, pruneOrphans: true });

    const normChanged = list.map(f => normalizeId(f, isVirtual));
    const plan = graph.computeHmrUpdate(normChanged);
    epoch = nextEpoch;

    if ((prePlan && prePlan.type === 'full-reload') || plan.type === 'full-reload') {
      return {
        type: 'full-reload',
        baseEpoch,
        epoch: nextEpoch,
        boundaries: [],
        affectedModules: plan.affectedModules,
        unacceptedPaths: plan.unacceptedPaths,
        updates: [],
      };
    }

    /* Compile ONLY changed/affected modules (sub-millisecond incremental HMR!) */
    const updates = [];
    for (const id of normChanged) {
      const src = isVirtual
        ? fileMap[id]
        : (fs.existsSync(id) ? fs.readFileSync(id, 'utf8') : null);
      if (src !== null && src !== undefined) {
        updates.push({
          id,
          code: compileModuleForHmr(id, src),
        });
      }
    }

    return {
      type: 'update',
      baseEpoch,
      epoch: nextEpoch,
      boundaries: plan.boundaries,
      affectedModules: plan.affectedModules,
      unacceptedPaths: [],
      updates,
    };
  }

  function rebuild(changedFiles, updateOpts = {}) {
    if (changedFiles && (Array.isArray(changedFiles) ? changedFiles.length > 0 : true)) {
      update(changedFiles, updateOpts);
    }
    lastResult = bundleFn({
      ...options,
      entries,
      files: fileMap || undefined,
    });
    return { ...lastResult, epoch };
  }

  function dispose() {
    cache.clear();
    lastResult = null;
  }

  return {
    get epoch() { return epoch; },
    get graph() { return graph; },
    build,
    update,
    rebuild,
    dispose,
  };
}

/* Minimal RFC 6455 WebSocket text frame encoder (zero external deps). */
function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.byteLength;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Create a lightweight zero-dependency HTTP + WebSocket HMR dev server.
 */
function createDevServer(options = {}, bundleFn) {
  const bundler = createBundler(options, bundleFn);
  const initial = bundler.build();
  const sockets = new Set();
  const host = options.host || '127.0.0.1';
  const port = typeof options.port === 'number' ? options.port : 0;

  let latestCode = initial.code;

  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/' || urlPath === '/bundle.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(latestCode);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });

  function broadcast(payload) {
    const frame = encodeWsTextFrame(JSON.stringify(payload));
    for (const sock of sockets) {
      try { sock.write(frame); } catch { sockets.delete(sock); }
    }
  }

  function notifyChange(changedFiles, updateOpts = {}) {
    const patch = bundler.update(changedFiles, updateOpts);
    if (patch.type === 'full-reload') {
      const rebuilt = bundler.rebuild();
      latestCode = rebuilt.code;
    }
    broadcast(patch);
    return patch;
  }

  return {
    bundler,
    server,
    notifyChange,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          const addr = server.address();
          resolve({ host, port: typeof addr === 'object' && addr ? addr.port : port });
        });
      });
    },
    close() {
      for (const sock of sockets) {
        try { sock.destroy(); } catch { /* ignore */ }
      }
      sockets.clear();
      bundler.dispose();
      return new Promise(resolve => server.close(() => resolve()));
    },
  };
}

module.exports = {
  createBundler,
  createHmrRuntime,
  createDevServer,
};
