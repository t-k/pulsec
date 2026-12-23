#!/usr/bin/env node
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import path from 'node:path';
import { createRequire } from 'node:module';
import type * as AnalyzerApi from '../index.js';

const require = createRequire(import.meta.url);
const { buildDependencyGraph } = require('../index.cjs') as typeof AnalyzerApi;

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    strict: true,
    options: {
      cycles: { type: 'boolean', default: false },
      unused: { type: 'boolean', default: false },
      affected: { type: 'string', multiple: true },
      tsconfig: { type: 'string' },
      json: { type: 'boolean', default: false },
      'no-type-only': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'V', default: false },
    },
  });
} catch (err: unknown) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
}

const { values, positionals } = parsed;

if (values.version) {
  const { name, version } = require('../../package.json') as { name: string; version: string };
  console.log(`${name} ${version}`);
  process.exit(0);
}

if (values.help || positionals.length === 0) {
  console.log(`Usage: pulsec-analyze [options] <file-or-directory...>

A directory stands for the TypeScript and JavaScript files below it, without declaration files, node_modules and .git.
--cycles, --unused and --affected can be combined.

Options:
  --cycles            Detect circular dependencies (exit 1 if found, 0 if none)
  --unused            List unused exports across non-entry modules (informational; does not change the exit code).
                      In a directory, the files that no other module imports are the entries
  --affected <file>   List modules affected by changes to <file> (repeatable; exit 2 if unreadable, a warning if
                      <file> is not in the module graph)
  --tsconfig <path>   Path to tsconfig.json for paths/baseUrl resolution
  --no-type-only      Ignore TypeScript type-only imports/re-exports
  --json              Output structured JSON
  -V, --version       Show the version
  -h, --help          Show this help

Exit codes:
  0  Success (or no circular dependencies found with --cycles)
  1  Circular dependencies found with --cycles, or no entry arguments given
  2  Invalid CLI options, an entry / --affected target that does not exist or cannot be read, or a directory without
     source files
`);
  process.exit(values.help ? 0 : 1);
}

if (values.affected && values.affected.length > 0) {
  for (const target of values.affected) {
    const absTarget = path.resolve(target);
    let stat: fs.Stats;
    try {
      fs.accessSync(absTarget, fs.constants.R_OK);
      stat = fs.statSync(absTarget);
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`Affected target file not found or unreadable: ${target} (${reason})`);
      process.exit(2);
    }
    if (!stat.isFile()) {
      console.error(`Affected target is not a file: ${target}`);
      process.exit(2);
    }
  }
}

const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const DECLARATION_FILE = /\.d\.[cm]?ts$/i;

function collectSourceFiles(dir: string, out: string[]): void {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== '.git') collectSourceFiles(full, out);
    } else if (entry.isFile() && SOURCE_FILE.test(entry.name) && !DECLARATION_FILE.test(entry.name)) {
      out.push(full);
    }
  }
}

const namedFiles: string[] = [];
const foundFiles: string[] = [];
let graph: AnalyzerApi.DependencyGraph;
try {
  for (const input of positionals) {
    if (!fs.statSync(input, { throwIfNoEntry: false })?.isDirectory()) {
      namedFiles.push(input);
      continue;
    }
    const before = foundFiles.length;
    collectSourceFiles(path.resolve(input), foundFiles);
    if (foundFiles.length === before) throw new Error(`No source files found in directory: ${input}`);
  }
  graph = buildDependencyGraph({
    entries: [...namedFiles, ...new Set(foundFiles)],
    tsconfig: values.tsconfig,
    includeTypeOnly: !values['no-type-only'],
  });
} catch (err: unknown) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
}

const rel = (p: string): string => path.relative(process.cwd(), p) || p;
const analyzedCount = graph.nodes.size;
const includeTypeOnly = !values['no-type-only'];
const affectedTargets = values.affected ?? [];
const report: {
  analyzedModules?: number;
  cycles?: string[][];
  unused?: AnalyzerApi.UnusedExportInfo[];
  affected?: string[];
} = {};

if (values.cycles) {
  const cycles = graph.findCycles({ includeTypeOnly });
  report.analyzedModules = analyzedCount;
  report.cycles = cycles;
  if (cycles.length > 0) process.exitCode = 1;
  if (!values.json) {
    if (cycles.length === 0) {
      console.log(`No circular dependencies found (analyzed ${analyzedCount} modules).`);
    } else {
      console.error(`Found ${cycles.length} circular dependency group(s) (analyzed ${analyzedCount} modules):`);
      for (const c of cycles) console.error(`  [${c.map(rel).join(', ')}]`);
    }
  }
}

if (values.unused) {
  if (foundFiles.length > 0) {
    // Every file of a directory is an entry of the graph, and the exports of an entry are never reported. Only the
    // files that nothing imports are entries of the program.
    const named = new Set(namedFiles.map((file) => path.resolve(file).replaceAll(path.sep, '/')));
    graph.entries = graph.entries.filter((file) => named.has(file) || graph.getDependents(file).every((from) => from === file));
  }
  const unused = graph.findUnusedExports({ includeTypeExports: includeTypeOnly });
  report.analyzedModules = analyzedCount;
  report.unused = unused;
  if (!values.json) {
    if (unused.length === 0) {
      console.log(`No unused exports found (analyzed ${analyzedCount} modules).`);
    } else {
      console.log(`Found ${unused.length} unused export(s) (analyzed ${analyzedCount} modules):`);
      for (const u of unused) {
        console.log(`${rel(u.file)}: unused ${u.kind} export '${u.name}' (${u.declaration})`);
      }
    }
  }
}

if (affectedTargets.length > 0) {
  for (const target of affectedTargets) {
    if (graph.getAffectedModules(target, { maxDepth: 0 }).length === 0) {
      console.error(`Warning: --affected target is not in the analyzed module graph: ${target}`);
    }
  }
  const affected = graph.getAffectedModules(affectedTargets, { includeTypeOnly });
  report.affected = affected;
  if (!values.json) {
    if (values.cycles || values.unused) console.log(`Found ${affected.length} affected module(s):`);
    for (const f of affected) console.log(rel(f));
  }
}

if (values.cycles || values.unused || affectedTargets.length > 0) {
  if (values.json) console.log(JSON.stringify(report, null, 2));
} else if (values.json) {
  console.log(JSON.stringify(graph.toJSON(), null, 2));
} else {
  const order = graph.topologicalOrder();
  console.log(`Analyzed ${analyzedCount} modules, ${graph.edges.length} edges.`);
  for (const f of order) {
    const node = graph.nodes.get(f);
    console.log(`  ${rel(f)} [${node?.analysis?.moduleFormat ?? 'unknown'}] (${node?.edges.length ?? 0} deps)`);
  }
}
