#!/usr/bin/env node
import { parseArgs } from 'node:util';
import path from 'node:path';
import { buildDependencyGraph } from '../src/index.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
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

if (values.help || positionals.length === 0) {
  console.log(`Usage: pulsec-analyze [options] <entry...>

Options:
  --cycles            Detect circular dependencies (exit 1 if found)
  --unused            List unused exports across non-entry modules
  --affected <file>   List modules affected by changes to <file> (repeatable)
  --tsconfig <path>   Path to tsconfig.json for paths/baseUrl resolution
  --no-type-only      Ignore TypeScript type-only imports/re-exports
  --json              Output structured JSON
  -h, --help          Show this help
`);
  process.exit(values.help ? 0 : 1);
}

const graph = buildDependencyGraph({
  entries: positionals,
  tsconfig: values.tsconfig,
  includeTypeOnly: !values['no-type-only'],
});

const rel = p => path.relative(process.cwd(), p) || p;

if (values.cycles) {
  const cycles = graph.findCycles({ includeTypeOnly: !values['no-type-only'] });
  if (values.json) {
    console.log(JSON.stringify({ cycles }, null, 2));
  } else if (cycles.length === 0) {
    console.log('No circular dependencies found.');
  } else {
    console.error(`Found ${cycles.length} circular dependency group(s):`);
    for (const c of cycles) {
      console.error(`  ${c.map(rel).join(' -> ')} -> ${rel(c[0])}`);
    }
  }
  process.exit(cycles.length > 0 ? 1 : 0);
}

if (values.unused) {
  const unused = graph.findUnusedExports({ includeTypeExports: !values['no-type-only'] });
  if (values.json) {
    console.log(JSON.stringify({ unused }, null, 2));
  } else if (unused.length === 0) {
    console.log('No unused exports found.');
  } else {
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
  console.log(`Analyzed ${graph.nodes.size} modules, ${graph.edges.length} edges.`);
  for (const f of order) {
    const node = graph.nodes.get(f);
    console.log(`  ${rel(f)} [${node?.analysis?.moduleFormat ?? 'unknown'}] (${node?.edges.length ?? 0} deps)`);
  }
}
