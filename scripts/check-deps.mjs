import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { analyzeModule } from '../packages/analyzer/dist/index.mjs';

const rootDir = resolve(import.meta.dirname, '..');
const scanRoots = [
  resolve(rootDir, 'src'),
  resolve(rootDir, 'scripts'),
  ...readdirSync(resolve(rootDir, 'packages'))
    .map(name => resolve(rootDir, 'packages', name, 'src'))
    .filter(existsSync),
];

const files = [];
function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (/\.(mjs|cjs|js|mts|cts|ts)$/.test(entry.name) && !/\.d\.[mc]?ts$/.test(entry.name)) {
      files.push(full);
    }
  }
}
for (const dir of scanRoots) walk(dir);
files.sort();

const unresolved = [];
const graph = new Map();

function resolveCandidates(base) {
  const candidates = [base];
  if (base.endsWith('.mjs')) candidates.push(`${base.slice(0, -4)}.mts`);
  else if (base.endsWith('.cjs')) candidates.push(`${base.slice(0, -4)}.cts`);
  else if (base.endsWith('.js')) {
    candidates.push(`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.d.ts`);
  }
  candidates.push(
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.js`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}.ts`,
    resolve(base, 'index.mjs'),
    resolve(base, 'index.cjs'),
    resolve(base, 'index.mts'),
    resolve(base, 'index.cts'),
    resolve(base, 'index.ts'),
  );
  return candidates;
}

for (const file of files) {
  const source = readFileSync(file, 'utf8');
  const analysis = analyzeModule(source, { file });
  const deps = [];
  for (const imp of analysis.imports || []) {
    const spec = imp.specifier;
    if (!spec || (!spec.startsWith('./') && !spec.startsWith('../'))) continue;
    const base = resolve(dirname(file), spec);
    const hit = resolveCandidates(base).find(existsSync);
    if (!hit) {
      unresolved.push(`${relative(rootDir, file)} -> ${spec}`);
    } else if (imp.kind !== 'type') {
      deps.push(hit);
    }
  }
  graph.set(file, deps);
}

const state = new Map();
const cycles = [];
function dfs(node, stack) {
  state.set(node, 1);
  stack.push(node);
  for (const next of graph.get(node) || []) {
    if (state.get(next) === 1) {
      const cycle = [...stack.slice(stack.indexOf(next)), next].map(p => relative(rootDir, p));
      cycles.push(cycle.join(' -> '));
    } else if (!state.get(next)) {
      dfs(next, stack);
    }
  }
  stack.pop();
  state.set(node, 2);
}
for (const file of files) {
  if (!state.get(file)) dfs(file, []);
}

if (unresolved.length || cycles.length) {
  for (const item of unresolved) console.error(`[check-deps] unresolved relative import: ${item}`);
  for (const item of cycles) console.error(`[check-deps] circular dependency: ${item}`);
  process.exit(1);
}

console.log(`[check-deps] OK: analyzed ${files.length} files via @pulsec/analyzer (0 unresolved, 0 cycles)`);
