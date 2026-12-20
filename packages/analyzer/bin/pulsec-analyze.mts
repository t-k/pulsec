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
    },
  });
} catch (err: unknown) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
}

const { values, positionals } = parsed;

if (values.help || positionals.length === 0) {
  console.log(`Usage: pulsec-analyze [options] <entry...>

Options:
  --cycles            Detect circular dependencies (exit 1 if found, 0 if none)
  --unused            List unused exports across non-entry modules (informational; always exits 0)
  --affected <file>   List modules affected by changes to <file> (repeatable; exit 2 if unreadable)
  --tsconfig <path>   Path to tsconfig.json for paths/baseUrl resolution
  --no-type-only      Ignore TypeScript type-only imports/re-exports
  --json              Output structured JSON
  -h, --help          Show this help

Exit codes:
  0  Success (or no circular dependencies found with --cycles)
  1  Circular dependencies found with --cycles, or no entry arguments given
  2  Invalid CLI options, or an entry / --affected target does not exist or cannot be read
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

let graph: AnalyzerApi.DependencyGraph;
try {
  graph = buildDependencyGraph({
    entries: positionals,
    tsconfig: values.tsconfig,
    includeTypeOnly: !values['no-type-only'],
  });
} catch (err: unknown) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
}

const rel = (p: string): string => path.relative(process.cwd(), p) || p;
const analyzedCount = graph.nodes.size;

if (values.cycles) {
  const cycles = graph.findCycles({ includeTypeOnly: !values['no-type-only'] });
  if (values.json) {
    console.log(JSON.stringify({ analyzedModules: analyzedCount, cycles }, null, 2));
  } else if (cycles.length === 0) {
    console.log(`No circular dependencies found (analyzed ${analyzedCount} modules).`);
  } else {
    console.error(`Found ${cycles.length} circular dependency group(s) (analyzed ${analyzedCount} modules):`);
    for (const c of cycles) {
      console.error(`  [${c.map(rel).join(', ')}]`);
    }
  }
  process.exit(cycles.length > 0 ? 1 : 0);
}

if (values.unused) {
  const unused = graph.findUnusedExports({ includeTypeExports: !values['no-type-only'] });
  if (values.json) {
    console.log(JSON.stringify({ analyzedModules: analyzedCount, unused }, null, 2));
  } else if (unused.length === 0) {
    console.log(`No unused exports found (analyzed ${analyzedCount} modules).`);
  } else {
    console.log(`Found ${unused.length} unused export(s) (analyzed ${analyzedCount} modules):`);
    for (const u of unused) {
      console.log(`${rel(u.file)}: unused ${u.kind} export '${u.name}' (${u.declaration})`);
    }
  }
  process.exit(0);
}

if (values.affected && values.affected.length > 0) {
  const affected = graph.getAffectedModules(values.affected, { includeTypeOnly: !values['no-type-only'] });
  if (values.json) {
    console.log(JSON.stringify({ affected }, null, 2));
  } else {
    for (const f of affected) console.log(rel(f));
  }
  process.exit(0);
}

if (values.json) {
  console.log(JSON.stringify(graph.toJSON(), null, 2));
} else {
  const order = graph.topologicalOrder();
  console.log(`Analyzed ${analyzedCount} modules, ${graph.edges.length} edges.`);
  for (const f of order) {
    const node = graph.nodes.get(f);
    console.log(`  ${rel(f)} [${node?.analysis?.moduleFormat ?? 'unknown'}] (${node?.edges.length ?? 0} deps)`);
  }
}
