import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bundle } from '../dist/index.mjs';

test('TSX supports literal & in JSX attribute strings (Tailwind arbitrary variants) and HTML entities', () => {
  const r1 = bundle({
    entry: '/v/a.tsx',
    files: {
      '/v/a.tsx': 'export const S = () => <b class="[&>svg]:size-4 [&:hover]:opacity-80"/>;',
    },
    format: 'esm',
    external: ['*'],
    resolveNodeModules: false,
  });
  assert.match(r1.code, /\[&>svg\]:size-4 \[&:hover\]:opacity-80/);

  const r2 = bundle({
    entry: '/v/a.tsx',
    files: {
      '/v/a.tsx': 'export const S = () => (<b title="x &amp; y &quot;z&quot;">a &amp; b &lt;c&gt; &#65; &#x42; &#X43;</b>);',
    },
    format: 'esm',
    external: ['*'],
    resolveNodeModules: false,
  });
  assert.match(r2.code, /x & y \\"z\\"/);
  assert.match(r2.code, /a & b <c> A B &#X43;/);

  // Multiline JSX attribute string exercises the fallback lowerer
  const r3 = bundle({
    entry: '/v/a.tsx',
    files: {
      '/v/a.tsx': 'export const S = () => <b class="a\n[&>svg]:x"/>;',
    },
    format: 'esm',
    external: ['*'],
    resolveNodeModules: false,
  });
  assert.match(r3.code, /\[&>svg\]:x/);
});

test('TSX parse failure diagnostic includes offending file path and line:col position', () => {
  assert.throws(
    () => bundle({
      entry: '/v/entry.tsx',
      files: {
        '/v/entry.tsx': 'import { S } from "./broken.tsx";\nexport const App = () => <S/>;',
        '/v/broken.tsx': 'export const ok = 1;\nexport const S = () => <div></span>;',
      },
      format: 'esm',
      external: ['*'],
      resolveNodeModules: false,
    }),
    (err) => {
      assert.match(err.message, /\/v\/broken\.tsx:2:\d+:/);
      return true;
    },
  );
});

test('empty, comment-only, type-only, and non-module .tsx files bundle cleanly', () => {
  const cases = [
    ['empty', ''],
    ['comment-only', '// nothing here\n/* block */\n'],
    ['const-only', 'const a = 1;'],
    ['interface-only', 'interface A { a: 1 }'],
    ['import-type-only', 'import type { A } from "x";'],
    ['arrow-only', 'const q = () => (T);'],
  ];

  for (const [label, src] of cases) {
    const res = bundle({
      entry: '/v/a.tsx',
      files: { '/v/a.tsx': src },
      format: 'esm',
      external: ['*'],
      resolveNodeModules: false,
    });
    assert.equal(typeof res.code, 'string', `${label} should produce string code`);
  }
});

test('bundler honors jsxImportSource from BundleOptions and nearest tsconfig.json', () => {
  const rOpt = bundle({
    entry: '/v/a.tsx',
    files: { '/v/a.tsx': 'export const S = () => <div/>;' },
    jsxImportSource: 'preact',
    format: 'esm',
    external: ['*'],
    resolveNodeModules: false,
  });
  assert.match(rOpt.code, /from\s*["']preact\/jsx-runtime["']/);
  assert.doesNotMatch(rOpt.code, /["']react\/jsx-runtime["']/);

  // Fallback path (multiline attribute) also honors jsxImportSource
  const rFallback = bundle({
    entry: '/v/a.tsx',
    files: { '/v/a.tsx': 'export const S = () => <div class="a\nb"/>;' },
    jsxImportSource: 'preact',
    format: 'esm',
    external: ['*'],
    resolveNodeModules: false,
  });
  assert.match(rFallback.code, /from\s*["']preact\/jsx-runtime["']/);
  assert.doesNotMatch(rFallback.code, /["']react\/jsx-runtime["']/);

  // Virtual tsconfig.json with JSONC comments and trailing comma
  const rTc = bundle({
    entry: '/v/src/a.tsx',
    files: {
      '/v/tsconfig.json': '{\n  // comment\n  "compilerOptions": { "jsx": "react-jsx", "jsxImportSource": "@emotion/react", }\n}',
      '/v/src/a.tsx': 'export const S = () => <div/>;',
    },
    format: 'esm',
    external: ['*'],
    resolveNodeModules: false,
  });
  assert.match(rTc.code, /from\s*["']@emotion\/react\/jsx-runtime["']/);

  // Classic JSX mode emits React.createElement without jsx-runtime import
  const rClassic = bundle({
    entry: '/v/a.tsx',
    files: { '/v/a.tsx': 'export const S = () => <div/>;' },
    jsx: 'classic',
    format: 'esm',
    external: ['*'],
    resolveNodeModules: false,
  });
  assert.match(rClassic.code, /React\.createElement/);
  assert.doesNotMatch(rClassic.code, /jsx-runtime/);
});

test('bundler rejects unsupported jsx modes and runtimes (preserve, solid-js) instead of emitting react/jsx-runtime', () => {
  // Explicit BundleOptions
  assert.throws(
    () => bundle({
      entry: '/v/a.tsx',
      files: { '/v/a.tsx': 'export const S = () => <div/>;' },
      jsx: 'preserve',
      format: 'esm',
      external: ['*'],
      resolveNodeModules: false,
    }),
    /Unsupported jsx mode "preserve"/,
  );

  assert.throws(
    () => bundle({
      entry: '/v/a.tsx',
      files: { '/v/a.tsx': 'export const S = () => <div/>;' },
      jsxImportSource: 'solid-js',
      format: 'esm',
      external: ['*'],
      resolveNodeModules: false,
    }),
    /Unsupported jsxImportSource "solid-js"/,
  );

  // Inherited from real disk tsconfig.json (including extends)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-bundler-jsx-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'tsconfig.base.json'),
      JSON.stringify({ compilerOptions: { jsx: 'preserve', jsxImportSource: 'solid-js' } }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'tsconfig.json'),
      JSON.stringify({ extends: './tsconfig.base.json' }),
    );
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src/icon.tsx'), 'export const Icon = () => <svg/>;');
    fs.writeFileSync(path.join(tmpDir, 'src/util.ts'), 'export const add = (a: number, b: number) => a + b;');

    // .tsx fails with clear error naming file, solid-js, and tsconfig
    assert.throws(
      () => bundle({
        entry: path.join(tmpDir, 'src/icon.tsx'),
        cwd: tmpDir,
        format: 'esm',
        external: ['*'],
        resolveNodeModules: false,
      }),
      (err) => {
        assert.match(err.message, /icon\.tsx/);
        assert.match(err.message, /solid-js/);
        assert.match(err.message, /tsconfig\.json/);
        return true;
      },
    );

    // Pure .ts in the same project still succeeds
    const tsRes = bundle({
      entry: path.join(tmpDir, 'src/util.ts'),
      cwd: tmpDir,
      format: 'esm',
      resolveNodeModules: false,
    });
    assert.match(tsRes.code, /export/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('bundler rejects .css and unsupported asset imports with importing and imported file names', () => {
  assert.throws(
    () => bundle({
      entry: '/v/c.ts',
      files: {
        '/v/c.ts': 'import "./s.css"; export const a = 1;',
        '/v/s.css': '.x{color:red}',
      },
      format: 'esm',
      resolveNodeModules: false,
    }),
    (err) => {
      assert.match(err.message, /Unsupported asset import/);
      assert.match(err.message, /\.\/s\.css/);
      assert.match(err.message, /\/v\/s\.css/);
      assert.match(err.message, /\/v\/c\.ts/);
      return true;
    },
  );

  // Externalizing CSS remains allowed
  const extRes = bundle({
    entry: '/v/c.ts',
    files: {
      '/v/c.ts': 'import "./s.css"; export const a = 1;',
      '/v/s.css': '.x{color:red}',
    },
    format: 'esm',
    external: ['./s.css'],
    resolveNodeModules: false,
  });
  assert.match(extRes.code, /import\s+["']\.\/s\.css["']/);
});

test('explicit Solid bundling uses web helpers for JSX and TSX', () => {
  for (const ext of ['jsx', 'tsx']) {
    const entry = '/v/app.' + ext;
    const result = bundle({
      entry, files: { [entry]: 'export const App = () => <div>Hello</div>;' },
      jsx: 'solid', jsxImportSource: 'solid-js', external: ['*'], format: 'esm', resolveNodeModules: false,
    });
    assert.match(result.code, /solid-js\/web/);
    assert.doesNotMatch(result.code, /jsx-runtime|React\.createElement/);
  }
});
