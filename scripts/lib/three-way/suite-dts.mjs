/**
 * Declaration-bundle three-way check. Oracle: TypeScript type-checks a consumer against the unbundled
 * sources. Each engine bundles the declarations with both APIs (the root `pulsec/dts` and `@pulsec/dts`), and
 * the consumer is type-checked in an independent project that holds only the bundle and the consumer, so a
 * reference that the bundle failed to inline cannot resolve to the original sources.
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { CANDIDATE_ROOT } from './engines.mjs';
import { classify } from './judge.mjs';

let T;
const libCache = new Map();
function ts() {
  T ??= createRequire(path.join(CANDIDATE_ROOT, 'package.json'))('typescript');
  return T;
}

const ROOT = '/three-way';

/** Type-check `files` (relative names) and return diagnostics as "file TSnnnn message" strings. */
export function typeCheck(files, { libs = [] } = {}) {
  const t = ts();
  const options = {
    strict: true, noEmit: true, target: t.ScriptTarget.ES2022, module: t.ModuleKind.ESNext,
    moduleResolution: t.ModuleResolutionKind.Bundler, lib: ['lib.es2022.d.ts', ...libs.map((l) => `lib.${l}.d.ts`)], types: [],
    allowImportingTsExtensions: false, skipLibCheck: false, noUnusedLocals: false,
  };
  const abs = Object.fromEntries(Object.entries(files).map(([k, v]) => [path.posix.join(ROOT, k), v]));
  const host = t.createCompilerHost(options);
  const origGet = host.getSourceFile.bind(host);
  host.getSourceFile = (name, lang) => {
    if (name in abs) return t.createSourceFile(name, abs[name], lang);
    if (!name.startsWith(ROOT)) {
      const key = `${name}:${typeof lang === 'object' ? lang.languageVersion : lang}`;
      if (!libCache.has(key)) libCache.set(key, origGet(name, lang));
      return libCache.get(key);
    }
    return undefined;
  };
  const origExists = host.fileExists.bind(host);
  host.fileExists = (name) => (name.startsWith(ROOT) ? name in abs : origExists(name));
  const origRead = host.readFile.bind(host);
  host.readFile = (name) => (name.startsWith(ROOT) ? abs[name] : origRead(name));
  host.getCurrentDirectory = () => ROOT;
  host.directoryExists = (d) => (d.startsWith(ROOT) ? Object.keys(abs).some((f) => f.startsWith(d)) : t.sys.directoryExists(d));
  host.getDirectories = () => [];
  const program = t.createProgram([path.posix.join(ROOT, 'consumer.ts')], options, host);
  return t.getPreEmitDiagnostics(program).map((d) => `${d.file ? path.posix.relative(ROOT, d.file.fileName) + ' ' : ''}TS${d.code} ${t.flattenDiagnosticMessageText(d.messageText, ' ')}`);
}

export const DTS_APIS = ['root', 'pkg'];

/**
 * @param {{ name: string, files: Record<string,string>, entry: string, consumer: string, libs?: string[], ambient?: string[] }} tc
 *   `consumer` imports "__MOD__", which is replaced by the entry (oracle) or the bundle (engines).
 */
export function checkDtsCase3(tc, engines) {
  const entryMod = './' + tc.entry.replace(/\.tsx?$/, '');
  const oracleDiags = typeCheck({ ...tc.files, 'consumer.ts': tc.consumer.replaceAll('__MOD__', entryMod) }, { libs: tc.libs });
  const oracleValid = oracleDiags.length === 0;
  const variants = [];
  for (const api of DTS_APIS) {
    const v = { label: api };
    for (const [label, engine] of [['base', engines.base], ['cand', engines.cand]]) {
      if (!engine) continue;
      if (!oracleValid) { v[label] = { outcome: 'match' }; continue; }
      let r;
      try {
        r = engine.dts[api]({ entry: path.posix.join('/v', tc.entry), files: Object.fromEntries(Object.entries(tc.files).map(([k, s]) => [path.posix.join('/v', k), s])) });
      } catch (err) {
        v[label] = { outcome: 'mismatch', diff: `bundler threw: ${String(err?.message ?? err).split('\n')[0]}` };
        continue;
      }
      if (r.code == null) {
        v[label] = { outcome: 'mismatch', diff: `build failed: ${(r.diagnostics ?? []).map((d) => `${d.code}: ${d.message}`).join(' | ')}` };
        continue;
      }
      // Ambient declarations of external modules (`*.d.ts` of the case that no module imports) go with the bundle.
      const ambient = Object.fromEntries(Object.entries(tc.files).filter(([f]) => tc.ambient?.includes(f)));
      const diags = typeCheck({ ...ambient, 'bundle.d.ts': r.code, 'consumer.ts': tc.consumer.replaceAll('__MOD__', './bundle') }, { libs: tc.libs });
      v[label] = diags.length
        ? { outcome: 'mismatch', diff: diags.join(' | '), output: r.code }
        : { outcome: 'match' };
    }
    v.verdict = classify({ oracleValid, base: v.base ? v.base.outcome : null, cand: v.cand.outcome });
    variants.push(v);
  }
  return { name: tc.name, oracleValid, oracle: oracleDiags, variants };
}
