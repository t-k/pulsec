// Deeply nested JSX runs on worker threads. A stack overflow kills the process, so every build runs in a child.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const INDEX = fileURLToPath(new URL('../dist/index.cjs', import.meta.url));

const SHAPES = {
  children: (n: number) => `${'<a>'.repeat(n)}x${'</a>'.repeat(n)}`,
  attributes: (n: number) => `${'<a b={'.repeat(n - 1)}<a/>${'}/>'.repeat(n - 1)}`,
  'attribute elements': (n: number) => `${'<a b='.repeat(n - 1)}<a/>${'/>'.repeat(n - 1)}`,
  'expression children': (n: number) => `${'<a>{'.repeat(n - 1)}<a/>${'}</a>'.repeat(n - 1)}`,
  'keys and refs': (n: number) => `${'<a key="k" ref={r} {...p} b={'.repeat(n - 1)}<a/>${'}/>'.repeat(n - 1)}`,
  fragments: (n: number) => `${'<>'.repeat(n)}x${'</>'.repeat(n)}`,
};

/** Bundles eight files with the same nesting on eight threads. */
function build(source: string, options: Record<string, unknown>) {
  const files: Record<string, string> = { 'main.mjs': Array.from({ length: 8 }, (_, i) => `import x${i} from './f${i}.jsx';\nconsole.log(x${i});\n`).join('') };
  for (let i = 0; i < 8; i++) files[`f${i}.jsx`] = `const r = {}, p = {};\nexport default ${source};\n`;
  const script = `const { bundle } = require(${JSON.stringify(INDEX)});
let input = ''; process.stdin.on('data', (d) => { input += d; }).on('end', () => {
  try { const { code } = bundle(JSON.parse(input)); process.stdout.write('built ' + (code.match(/"a"/g) ?? []).length); }
  catch (err) { process.stdout.write('error ' + err.message); }
});`;
  const res = spawnSync(process.execPath, ['-e', script], {
    input: JSON.stringify({ entry: 'main.mjs', files, format: 'esm', external: ['react', 'solid-js'], concurrency: 8, ...options }), encoding: 'utf8',
  });
  assert.equal(res.signal, null, 'the process must survive');
  assert.equal(res.status, 0, res.stderr);
  return res.stdout;
}

test('eight files with JSX nested 40 levels deep build', () => {
  for (const [shape, make] of Object.entries(SHAPES)) {
    const elements = shape === 'fragments' ? 0 : 40 * 8;
    for (const jsx of ['automatic', 'classic']) assert.equal(build(make(40), { jsx }), `built ${elements}`, `${shape} ${jsx}`);
  }
  assert.match(build(SHAPES.children(40), { jsx: 'solid' }), /^built /);
});

test('nesting beyond the limit fails the build and not the process', () => {
  for (const [shape, make] of Object.entries(SHAPES)) {
    for (const depth of [500, 20000]) assert.match(build(make(depth), {}), /^error .*Unsupported TSX\/JSX syntax/, `${shape} ${depth}`);
  }
});
