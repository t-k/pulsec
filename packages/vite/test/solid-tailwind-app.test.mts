import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pulsec = require('../dist/index.cjs');

test('Vite + Solid + Tailwind app shape: strict tsconfig, Solid TSX, async handler, ref setter, and CSS passthrough', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-solid-tailwind-app-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ESNext',
          module: 'ESNext',
          moduleResolution: 'bundler',
          jsx: 'preserve',
          jsxImportSource: 'solid-js',
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          noEmit: true,
        },
        include: ['src'],
      }, null, 2),
    );
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });

    const cssPath = path.join(dir, 'src', 'app.css');
    const cssSource = '@import "tailwindcss";\n.card { @apply rounded-lg border p-4; }\n';
    fs.writeFileSync(cssPath, cssSource);

    const tsxPath = path.join(dir, 'src', 'App.tsx');
    const tsxSource = [
      'import { createSignal } from "solid-js";',
      'import "./app.css";',
      'export interface AppProps { title: string; status?: "idle" | "ready"; }',
      'export function App(props: AppProps) {',
      '  const [inputEl, setInputEl] = createSignal<HTMLInputElement | undefined>();',
      '  const [count, setCount] = createSignal(0);',
      '  const label = props.status === "ready" ? props.status : "idle";',
      '  return (',
      '    <section class="card flex flex-col gap-2">',
      '      <h1>{props.title} &amp; {label}</h1>',
      '      <input ref={setInputEl} value={String(count())} />',
      '      <button onClick={async () => {',
      '        await Promise.resolve();',
      '        setCount((c) => c + 1);',
      '        void inputEl();',
      '      }}>{count()}</button>',
      '    </section>',
      '  );',
      '}',
    ].join('\n');
    fs.writeFileSync(tsxPath, tsxSource);

    // 1. Auto-detect Solid JSX from tsconfig without jsx: "solid" -> leaves TSX for external plugin, compiles .ts only
    const autoPlugin = pulsec({ tsconfig: path.join(dir, 'tsconfig.json') });
    autoPlugin.config({ root: dir }, { command: 'build', mode: 'production' });
    autoPlugin.configResolved({ command: 'build', root: dir });
    assert.equal(autoPlugin.transform(cssSource, cssPath), null, 'CSS must pass through untouched');
    assert.equal(autoPlugin.transform(tsxSource, tsxPath), null, 'auto mode delegates solid-js TSX');

    // 2. Native Solid JSX mode (jsx: "solid") compiles TSX natively without Babel and leaves CSS untouched
    const solidPlugin = pulsec({ jsx: 'solid', tsconfig: path.join(dir, 'tsconfig.json') });
    const cfg = solidPlugin.config({ root: dir }, { command: 'build', mode: 'production' });
    assert.ok(cfg?.resolve?.conditions?.includes('solid'), 'adds solid condition');
    assert.ok(cfg?.resolve?.conditions?.includes('browser'), 'adds browser condition');
    solidPlugin.configResolved({ command: 'build', root: dir });

    assert.equal(solidPlugin.transform(cssSource, cssPath), null, 'Tailwind CSS must not be transformed as JS');
    const out = solidPlugin.transform(tsxSource, tsxPath);
    assert.ok(out && typeof out.code === 'string', 'Solid TSX compiled natively');
    assert.match(out.code, /solid-js\/web/, 'imports solid-js/web runtime');
    // Must keep setter reference for ref={setInputEl} without illegal const reassignment `setInputEl = ...`
    assert.match(out.code, /\bsetInputEl\b/, 'ref={setInputEl} must preserve setter reference');
    assert.doesNotMatch(out.code, /\bsetInputEl\s*=(?!=)/, 'ref={setInputEl} must call setter instead of reassigning const');
    // Must emit per-slot insert calls rather than collapsing children into an array
    assert.match(out.code, /insert\(/, 'emits dynamic insert()');
    assert.doesNotMatch(out.code, /insert\([^,]+,\s*\[/, 'must not collapse dynamic children into array insert');
    // Nested async handler inside JSX expression must remain intact (no fallback/error)
    assert.match(out.code, /await Promise\.resolve\(\)/, 'preserves nested async handler await');
    // Tailwind class attribute preserved
    assert.match(out.code, /card flex flex-col gap-2/, 'preserves Tailwind utility classes');

    // 3. Dev server mode with hot: true enables Solid Fast Refresh HMR wrapper
    const devPlugin = pulsec({ jsx: 'solid', hot: true, tsconfig: path.join(dir, 'tsconfig.json') });
    devPlugin.config({ root: dir }, { command: 'serve', mode: 'development' });
    devPlugin.configResolved({ command: 'serve', root: dir });
    const devOut = devPlugin.transform(tsxSource, tsxPath);
    assert.ok(devOut && devOut.code.includes('virtual:pulsec-solid-refresh'), 'dev mode wraps Solid component for HMR');
    assert.match(devOut.code, /\$\$component\([^,]+,\s*"App",\s*App\)/, 'dev mode registers App via $$component');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
