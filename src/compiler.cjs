'use strict';

// Loading and first execution of JavaScript dominate a cold compile, so the default TypeScript and
// JavaScript routes are one native call each. Every other option, input and outcome takes the
// complete router, which decides each case again from the start.
const unavailable = {};
// The release of this file. A platform package keeps its binaries under this name (src/compiler-addon.cjs).
const version = '0.10.1';
// The prebuilt platform package beside this package. Its addons that call V8 are per Node.js ABI.
const prebuilt = __dirname + '/../../@pulsec/' + process.platform + '-' + process.arch +
  (process.platform === 'linux' ? '-gnu/' : process.platform === 'win32' ? '-msvc/' : '/') + version + '/';
function nativeAddon(name) {
  const addon = { exports: {} };
  try {
    // A build from source is what the install chose, so it comes before any platform package.
    process.dlopen(addon, __dirname + '/../build/' + name);
    return addon.exports;
  } catch {
    // Installed without a build from source, which is the usual case.
  }
  try {
    process.dlopen(addon, prebuilt + (name === 'compiler.node' ? name : 'abi' + process.versions.modules + '/' + name));
    return addon.exports;
  } catch {
    // No platform package of this release beside this package, or none for this libc or ABI.
  }
  try {
    // The rarer layouts (musl, a hoisted platform package, or an ABI-independent N-API fallback)
    // are worth a second file only here.
    const loader = require('./compiler-addon.cjs');
    return name === 'compiler-module.node' ? loader.openModuleAddon() : loader.openAddon(name);
  } catch (error) {
    if (error && error.code === 'ERR_DLOPEN_FAILED' && error.addonPackaged) throw error;
    // The router reports a missing or incompatible addon.
    return unavailable;
  }
}

let pulse;
let v8;
let fastEmit;
let fastEmitTs;
let fastEmitTsx;
let fastEmitLoaded = false;

const tsx = 1;
const esm = 2;
const classic = 4;
const script = 8;
const explainEngine = 32;

// Returns the native flags for .ts, .mts, .tsx, .js and .mjs names, and -1 for declarations and
// other dialects. JavaScript names carry the script bit, and .mjs also the module bit.
function sourceKind(file) {
  const size = file.length;
  if (size < 3) return -1;
  const last = file.charCodeAt(size - 1) | 32;
  const middle = file.charCodeAt(size - 2) | 32;
  // Folding case would also map the control character 0x0e to a dot, so the dot is compared as is.
  const third = file.charCodeAt(size - 3);
  const first = third | 32;
  if (third === 46 && last === 115) {
    if (middle === 106) return script;
    if (middle !== 116) return -1;
    return size >= 5 && file.charCodeAt(size - 5) === 46 && (file.charCodeAt(size - 4) | 32) === 100 ? -1 : 0;
  }
  if (size < 4 || file.charCodeAt(size - 4) !== 46) return -1;
  if (first === 116 && middle === 115 && last === 120) return tsx;
  if (first === 109 && last === 115) {
    if (middle === 106) return script | esm;
    if (middle !== 116) return -1;
    return size >= 6 && file.charCodeAt(size - 6) === 46 && (file.charCodeAt(size - 5) | 32) === 100 ? -1 : esm;
  }
  return -1;
}

let routes;
let maps;
let utilTypes;
function isSharedBuffer(buffer) {
  if (buffer instanceof ArrayBuffer) return false;
  return (utilTypes ??= require('node:util').types).isSharedArrayBuffer(buffer);
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) {
    return isSharedBuffer(value.buffer) ? Buffer.from(value) : value;
  }
  if (typeof value === 'string') return Buffer.from(value);
  if (ArrayBuffer.isView(value)) {
    if (isSharedBuffer(value.buffer)) {
      return Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    }
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError('Expected a string or Uint8Array');
}

function verifyErasure(source, output) {
  const certify = (pulse ??= nativeAddon('compiler-module.node')).certifyErasure;
  if (typeof certify !== 'function') return 'unsupported';
  return certify(toBuffer(source), toBuffer(output));
}

function defaultEngineForBackend(backend) {
  if (backend === 'pulse') return 'native-pulse';
  if (backend === 'javascript') return 'native-javascript';
  return backend;
}

function compile(input, options) {
  if (options === undefined) return compileCore(input, undefined, null);
  const hasOpts = options !== null && typeof options === 'object';
  const strict = hasOpts && options.validation !== undefined;
  if (strict) {
    if (options.validation !== 'strict' || (options.certification !== undefined && options.certification !== 'required')) {
      const file = typeof options.file === 'string' ? options.file : 'input.ts';
      return { backend: 'input', code: null, sourceMap: null, diagnostics: [{
        file, code: 'INVALID_OPTION', severity: 'error', start: 0, end: 0,
        message: "Expected validation: 'strict' with certification omitted or 'required'",
      }] };
    }
  } else if (hasOpts && options.cacheDir !== undefined && !options.certify &&
      (options.certification === undefined || options.certification === 'none')) {
    return require('./compiler-cache.cjs').cachedCompile(input, options, compile);
  }
  if (hasOpts && !strict &&
      options.fallback === undefined &&
      options.certification === undefined &&
      options.certify === undefined &&
      options.details === undefined) {
    return compileCore(input, options, null);
  }
  let fallbackMode = 'auto';
  let certMode = 'none';
  let wantDetails = false;
  if (hasOpts) {
    if (options.fallback !== undefined) {
      if (options.fallback !== 'auto' && options.fallback !== 'none') {
        const file = typeof options.file === 'string' ? options.file : 'input.ts';
        return {
          backend: 'input',
          code: null,
          sourceMap: null,
          diagnostics: [{ file, code: 'INVALID_OPTION', severity: 'error', message: "Expected options.fallback to be 'auto' or 'none'", start: 0, end: 0 }],
        };
      }
      fallbackMode = options.fallback;
    }
    if (strict) {
      certMode = 'required';
    } else if (options.certification !== undefined) {
      if (options.certification !== 'none' && options.certification !== 'optional' && options.certification !== 'required') {
        const file = typeof options.file === 'string' ? options.file : 'input.ts';
        return {
          backend: 'input',
          code: null,
          sourceMap: null,
          diagnostics: [{ file, code: 'INVALID_OPTION', severity: 'error', message: "Expected options.certification to be 'none', 'optional', or 'required'", start: 0, end: 0 }],
        };
      }
      certMode = options.certification;
    } else if (options.certify === true) {
      certMode = 'optional';
    }
    if (options.details !== undefined) {
      if (typeof options.details !== 'boolean') {
        const file = typeof options.file === 'string' ? options.file : 'input.ts';
        return {
          backend: 'input',
          code: null,
          sourceMap: null,
          diagnostics: [{ file, code: 'INVALID_OPTION', severity: 'error', message: 'Expected options.details to be a boolean', start: 0, end: 0 }],
        };
      }
      wantDetails = options.details;
    }
  }

  const wantCertify = certMode !== 'none';
  // Snapshot SharedArrayBuffer-backed inputs once before compiling so both compilation
  // and F*/Pulse translation validation inspect the exact same immutable bytes (no TOCTOU).
  const sourceInput = wantCertify && ArrayBuffer.isView(input) && isSharedBuffer(input.buffer)
    ? Buffer.from(new Uint8Array(input.buffer, input.byteOffset, input.byteLength))
    : input;

  const meta = wantDetails ? { engine: null } : null;
  const stripCounter = wantDetails ? require('./strip-ts-types.cjs').getStripTypeScriptTypesCount : null;
  const stripBefore = stripCounter ? stripCounter() : 0;
  const result = compileCore(sourceInput, options, meta);
  const file = hasOpts && typeof options.file === 'string' ? options.file : 'input.ts';
  const usedFallback = result.backend !== 'pulse' && result.backend !== 'javascript' && result.backend !== 'input';

  if (fallbackMode === 'none' && usedFallback) {
    result.code = null;
    result.sourceMap = null;
    if (!result.diagnostics.some(d => d.code === 'FALLBACK_DISALLOWED')) {
      result.diagnostics = [
        ...result.diagnostics,
        {
          file,
          code: 'FALLBACK_DISALLOWED',
          severity: 'error',
          message: `Fallback backend '${result.backend}' is disallowed when fallback is 'none'`,
          start: 0,
          end: 0,
        },
      ];
    }
  }

  let ranValidator = false;
  if (wantCertify) {
    const lowerFile = file.toLowerCase();
    const srcBytesLen = typeof sourceInput === 'string'
      ? Buffer.byteLength(sourceInput)
      : (ArrayBuffer.isView(sourceInput) ? sourceInput.byteLength : 0);
    if (
      result.code === null ||
      result.backend !== 'pulse' ||
      srcBytesLen === 0 ||
      srcBytesLen > 1048576 ||
      lowerFile.endsWith('.cts') ||
      lowerFile.endsWith('.cjs') ||
      (options.module !== undefined && options.module !== 'preserve' && options.module !== 'esm') ||
      (options.target !== undefined && options.target !== 'esnext') ||
      options.experimentalDecorators === true ||
      options.useDefineForClassFields !== undefined
    ) {
      result.certification = 'unsupported';
    } else {
      ranValidator = true;
      result.certification = verifyErasure(sourceInput, result.code);
    }
    if (certMode === 'required' && result.certification !== 'certified') {
      result.code = null;
      result.sourceMap = null;
      result.diagnostics = [
        ...result.diagnostics,
        {
          file,
          code: 'CERTIFICATION_REQUIRED',
          severity: 'error',
          message: `Erasure certification required, got '${result.certification}'`,
          start: 0,
          end: 0,
        },
      ];
    }
  }

  if (wantDetails) {
    result.details = {
      engine: meta.engine ?? defaultEngineForBackend(result.backend),
      validator: ranValidator ? 'fstar-pulse' : 'none',
      fallback: usedFallback,
      stripTypeScriptTypes: stripCounter() > stripBefore,
    };
  }

  return result;
}

function compileCore(input, options, meta) {
  let file = 'input.ts';
  let flags = 0;
  let defaults = options === undefined;
  if (!defaults && options !== null && typeof options === 'object') {
    if ((options.mode === undefined || options.mode === 'transform') &&
        (options.target === undefined || options.target === 'esnext') &&
        (options.module === undefined || options.module === 'preserve') &&
        (options.sourceMap === undefined || options.sourceMap === false) &&
        options.experimentalDecorators === undefined && options.emitDecoratorMetadata === undefined &&
        options.useDefineForClassFields === undefined) {
      const name = options.file;
      const jsx = options.jsx;
      if ((name === undefined || typeof name === 'string') &&
          (jsx === undefined || jsx === 'automatic' || jsx === 'classic' ||
           (jsx === 'preserve' && !/\.[jt]sx$/i.test(name ?? file)))) {
        defaults = true;
        if (name !== undefined) file = name;
        if (jsx === 'classic') flags = classic;
      }
    } else {
      // Spelled-out options are rarer. Their handling lives in a file that a default compile never loads.
      const result = (maps ??= require('./compiler-maps.cjs')).compileExplicit(input, options, compileCore, sourceKind,
        () => pulse ??= nativeAddon('compiler-module.node'), () => v8 ??= nativeAddon('compiler-js.node'), meta);
      if (result === null) {
        return (routes ??= require('./compiler-routes.cjs').compile)(input, options, true, meta);
      }
      if (result !== undefined) {
        return options.mode !== 'strip' && typeof result.code === 'string' && result.code.charCodeAt(0) === 35 ?
          require('./compiler-routes.cjs').unixHashbang(result) : result;
      }
    }
  }
  if (defaults) {
    const kind = sourceKind(file);
    if (kind >= script) {
      if (Buffer.isBuffer(input)) {
        // Small inputs are fastest through the certified parser; larger modules try V8's linear-time
        // validator first to avoid quadratic export scanning in emitJavaScriptModule.
        let code;
        if (input.length > 2048) {
          const emit = (v8 ??= nativeAddon('compiler-js.node')).emitJavaScript;
          if (emit !== undefined) code = emit(input, kind >> 1 & 1);
          if (code === undefined) {
            const module = (pulse ??= nativeAddon('compiler-module.node')).emitJavaScriptModule;
            if (module !== undefined) code = module(input, kind !== script);
          }
        } else {
          const module = (pulse ??= nativeAddon('compiler-module.node')).emitJavaScriptModule;
          code = module === undefined ? undefined : module(input, kind !== script);
          if (code === undefined) {
            const emit = (v8 ??= nativeAddon('compiler-js.node')).emitJavaScript;
            if (emit !== undefined) code = emit(input, kind >> 1 & 1);
          }
        }
        if (code !== undefined) return { backend: 'javascript', code, sourceMap: null, diagnostics: [] };
      }
    } else if (kind >= 0) {
      if (kind === esm || kind === 0 || (kind === tsx && flags === 0)) {
        if (!fastEmitLoaded) {
          const js = v8 ??= nativeAddon('compiler-js.node');
          fastEmit = js.emitFastModule;
          fastEmitTs = js.emitFastTs;
          fastEmitTsx = js.emitFastTsx;
          fastEmitLoaded = true;
        }
        if (kind === esm) {
          if (fastEmit !== undefined) {
            const code = fastEmit(input);
            if (code !== undefined) {
              if (meta !== null) meta.engine = 'native-fast-strip';
              return { backend: 'pulse', code, sourceMap: null, diagnostics: [] };
            }
          }
        } else if (kind === tsx) {
          if (fastEmitTsx !== undefined) {
            const code = fastEmitTsx(input);
            if (code !== undefined) {
              if (meta !== null) meta.engine = 'native-fast-strip';
              return { backend: 'pulse', code, sourceMap: null, diagnostics: [] };
            }
          }
        } else if (fastEmitTs !== undefined) {
          const code = fastEmitTs(input);
          if (code !== undefined) {
            if (meta !== null) meta.engine = 'native-fast-strip';
            return { backend: 'pulse', code, sourceMap: null, diagnostics: [] };
          }
        }
      }
      const source = Buffer.isBuffer(input) || typeof input === 'string' ? input : null;
      const emit = source === null ? undefined : (pulse ??= nativeAddon('compiler-module.node')).emitTypeScript;
      if (emit !== undefined) {
        const code = emit(source, kind | flags | (meta === null ? 0 : explainEngine));
        if (typeof code === 'string') {
          const result = { backend: 'pulse', code, sourceMap: null, diagnostics: [] };
          // An interpreter line is rare; its line break is normalized where the other routes live.
          return code.charCodeAt(0) === 35 ? require('./compiler-routes.cjs').unixHashbang(result) : result;
        }
        // Retry only in the smaller size range excluded by the first fast-strip call.
        if (kind === 0 || (kind === tsx && flags === 0)) {
          const fallbackFn = kind === tsx ? fastEmitTsx : fastEmitTs;
          if (fallbackFn !== undefined) {
            const fastCode = fallbackFn(input, true);
            if (fastCode !== undefined) {
              if (meta !== null) meta.engine = 'native-fast-strip';
              return { backend: 'pulse', code: fastCode, sourceMap: null, diagnostics: [] };
            }
          }
        }
        if (code === null) {
          return (routes ??= require('./compiler-routes.cjs').compile)(input, options, true, meta);
        }
      }
    }
  }
  return (routes ??= require('./compiler-routes.cjs').compile)(input, options, false, meta);
}

function emitDeclaration(input, options) {
  return require('./compiler-dts.cjs').emitDeclaration(input, options);
}

let batchModule;
function compileBatch(entries, options) {
  return (batchModule ??= require('./compiler-batch.cjs')).compileBatch(entries, options, compile);
}

function disposeCompilePool() {
  return batchModule ? batchModule.disposeCompilePool() : Promise.resolve();
}

exports.compile = compile;
exports.compileBatch = compileBatch;
exports.disposeCompilePool = disposeCompilePool;
exports.emitDeclaration = emitDeclaration;
exports.verifyErasure = verifyErasure;

exports.createProject = async function createProject(options) {
  return require('./compiler-project.cjs').createProject(options);
};
