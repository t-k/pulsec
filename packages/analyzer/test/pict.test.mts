import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeModule,
  analyzeBatch,
  analyzeFiles,
  buildDependencyGraph,
} from '../dist/index.mjs';

const pictPath = fileURLToPath(new URL('../verification/pict/analyzer.tsv', import.meta.url));
const seedPath = fileURLToPath(new URL('../verification/pict/analyzer.seed.tsv', import.meta.url));

function loadTsv(filePath) {
  const lines = fs.readFileSync(filePath, 'utf8').trim().split(/\r?\n/);
  const headers = lines[0].split('\t');
  return lines.slice(1).map(line => {
    const cols = line.split('\t');
    const row = {};
    for (let i = 0; i < headers.length; i++) row[headers[i]] = cols[i];
    return row;
  });
}

function makeHazardPrefix(hazard, dialect) {
  switch (hazard) {
    case 'none':
      return '';
    case 'comments_strings':
      return `// import 'fake-line'\n/* export const fakeBlock = 1; */\nconst s = "import 'fake-str'";\n`;
    case 'nested_template':
      return `const tpl = \`a \${\`b \${1 + 2}\`} c\`;\n`;
    case 'regex_vs_div':
      return `const r = /import ['"]fake['"]\\/g; const d = 10 / 2 / 5;\n`;
    case 'unicode_multibyte':
      return `// 日本語コメント 🚀 😀\nconst emoji = "こんにちは 🎉";\n`;
    case 'jsx_text_quotes':
      return dialect === 'tsx'
        ? `function Comp() { return <p>don't break // comment</p>; }\n`
        : '';
    default:
      return '';
  }
}

function makeSyntaxBody(syntaxKind, targetSpec) {
  switch (syntaxKind) {
    case 'esm_import':
      return `import { depVal } from '${targetSpec}';\nexport const out = depVal;\n`;
    case 'esm_export':
      return `import { depVal } from '${targetSpec}';\nexport const { x } = { x: depVal };\nexport function fn() { return x; }\n`;
    case 'reexport':
      return `export { depVal } from '${targetSpec}';\n`;
    case 'dynamic_import':
      return `export async function load() { return import('${targetSpec}'); }\n`;
    case 'cjs_require':
      return `const dep = require('${targetSpec}');\nmodule.exports = dep;\n`;
    case 'import_meta':
      return `import { depVal } from '${targetSpec}';\nexport const u = import.meta.url + depVal;\n`;
    case 'mixed_ts_types':
      return `import type { DepType } from '${targetSpec}';\nimport { depVal } from '${targetSpec}';\nexport type OutType = DepType;\nexport const out = depVal;\n`;
    default:
      return `export const out = 1;\n`;
  }
}

test('PICT seed rows are all present in analyzer.tsv', () => {
  const rows = loadTsv(pictPath);
  const seeds = loadTsv(seedPath);
  const rowKeys = new Set(rows.map(r => Object.values(r).join('\t')));
  for (const seed of seeds) {
    const key = Object.values(seed).join('\t');
    assert.ok(rowKeys.has(key), `Missing seed row in analyzer.tsv: ${key}`);
  }
});

test('PICT combinatorial matrix (49 cases)', () => {
  const rows = loadTsv(pictPath);
  assert.ok(rows.length >= 40);

  for (let idx = 0; idx < rows.length; idx++) {
    const { SyntaxKind, Dialect, LexicalHazard, GraphTopology, ExecutionMode } = rows[idx];
    const ext = `.${Dialect}`;
    const prefix = makeHazardPrefix(LexicalHazard, Dialect);
    const entryFile = `entry${ext}`;
    const depA = `depA${ext}`;
    const depB = `depB${ext}`;

    const entrySrc = prefix + makeSyntaxBody(SyntaxKind, `./depA${ext}`);
    let depASrc = `export const depVal = 1;\nexport type DepType = number;\n`;
    let depBSrc = `export const bVal = 2;\n`;

    if (GraphTopology === 'diamond') {
      depASrc = `import { bVal } from './depB${ext}';\nexport const depVal = bVal;\nexport type DepType = number;\n`;
    } else if (GraphTopology === 'cycle') {
      depASrc = `import { bVal } from './depB${ext}';\nexport const depVal = bVal;\nexport type DepType = number;\n`;
      depBSrc = `import { depVal } from './depA${ext}';\nexport const bVal = depVal;\n`;
    } else if (GraphTopology === 'barrel_star') {
      depASrc = `export * from './depB${ext}';\nexport const depVal = 1;\nexport type DepType = number;\n`;
    } else if (GraphTopology === 'type_only_edge') {
      depASrc = `import type { BType } from './depB${ext}';\nexport const depVal = 1;\nexport type DepType = BType;\n`;
      depBSrc = `export type BType = string;\n`;
    } else if (GraphTopology === 'external_and_unresolved') {
      depASrc = `import 'node:path';\nimport './missing-file.js';\nexport const depVal = 1;\nexport type DepType = number;\n`;
    }

    // 1. Check module analysis consistency across ExecutionMode
    const single = analyzeModule(entrySrc, { file: entryFile });
    if (SyntaxKind === 'esm_import' || SyntaxKind === 'esm_export' || SyntaxKind === 'import_meta' || SyntaxKind === 'mixed_ts_types') {
      assert.ok(single.imports.length >= 1, `case ${idx}: expected import`);
      assert.equal(single.imports[0].specifier, `./depA${ext}`);
    } else if (SyntaxKind === 'reexport') {
      assert.equal(single.reexports.length, 1, `case ${idx}: expected reexport`);
      assert.equal(single.reexports[0].specifier, `./depA${ext}`);
    } else if (SyntaxKind === 'dynamic_import') {
      assert.equal(single.dynamicImports.length, 1, `case ${idx}: expected dynamic import`);
      assert.equal(single.dynamicImports[0].specifier, `./depA${ext}`);
    } else if (SyntaxKind === 'cjs_require') {
      assert.equal(single.requires.length, 1, `case ${idx}: expected require`);
      assert.equal(single.requires[0].specifier, `./depA${ext}`);
    }
    if (SyntaxKind === 'import_meta') {
      assert.equal(single.importMeta.usesUrl, true);
    }

    if (ExecutionMode === 'batch_mem') {
      const [b] = analyzeBatch([{ file: entryFile, source: entrySrc }], { concurrency: 2 });
      assert.deepEqual(b, single);
    } else if (ExecutionMode === 'batch_disk') {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-an-pict-'));
      try {
        const p = path.join(tmp, entryFile);
        fs.writeFileSync(p, entrySrc);
        const [r] = analyzeFiles([p], { concurrency: 2 });
        assert.equal(r.error, null);
        assert.equal(r.analysis.moduleFormat, single.moduleFormat);
        assert.equal(r.analysis.imports.length, single.imports.length);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }

    // 2. Check graph topology invariants
    const files = {
      [entryFile]: entrySrc,
      [depA]: depASrc,
      [depB]: depBSrc,
    };
    const graph = buildDependencyGraph({ entry: entryFile, files });
    assert.ok(graph.nodes.has(entryFile));
    assert.ok(graph.nodes.has(depA));

    if (GraphTopology === 'cycle') {
      assert.ok(graph.findCycles().length >= 1, `case ${idx}: expected cycle`);
    } else if (GraphTopology === 'type_only_edge') {
      const withTypes = graph.getAffectedModules(depB, { includeTypeOnly: true });
      const withoutTypes = graph.getAffectedModules(depB, { includeTypeOnly: false });
      assert.ok(withTypes.includes(depA));
      assert.ok(!withoutTypes.includes(depA));
    }

    if (ExecutionMode === 'incremental_update') {
      graph.update(depA, {
        files: {
          [depA]: `export const depVal = 999;\nexport type DepType = number;\n`,
        },
      });
      assert.deepEqual(graph.findCycles(), []);
    }
  }
});
