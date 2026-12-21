import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bundle, createBundler, createDevServer } from '../dist/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUNDLER_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(BUNDLER_DIR, '../..');
const BUNDLER_README = fs.readFileSync(path.join(BUNDLER_DIR, 'README.md'), 'utf8');
const MINIFIER_README = fs.readFileSync(path.join(REPO_ROOT, 'packages/minifier/README.md'), 'utf8');

function extractCodeBlocks(md, lang) {
  const blocks = [];
  const re = new RegExp('```' + lang + '\\r?\\n([\\s\\S]*?)```', 'g');
  let m;
  while ((m = re.exec(md)) !== null) blocks.push(m[1]);
  return blocks;
}

describe('README examples verification (CI guard against doc/API drift)', () => {
  it('bundler README programmatic API & createDevServer.listen() match actual API', async () => {
    assert.ok(BUNDLER_README.includes('await server.listen()'), 'README must document server.listen()');
    assert.ok(!BUNDLER_README.includes('server.start()'), 'README must not reference non-existent server.start()');
    assert.ok(BUNDLER_README.includes('--outdir dist'), 'README CLI example must use --outdir');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-readme-'));
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src/component.ts'), 'export const greeting: string = "hello";\n');
      fs.writeFileSync(path.join(tmp, 'src/index.ts'), 'import { greeting } from "./component";\nexport const msg = greeting + " world";\n');

      // 1. Programmatic bundle() example
      const result = bundle({
        entry: 'src/index.ts',
        cwd: tmp,
        format: 'esm',
        treeshake: true,
        splitting: false,
        minify: true,
        sourcemap: true,
        resolveNodeModules: true,
      });
      assert.equal(result.chunks.length, 1);
      assert.ok(result.chunks[0].code.includes('hello'));
      assert.ok(result.chunks[0].map, 'sourcemap: true must emit a source map');

      // 2. HMR createBundler() + createDevServer().listen() / close() example
      const bundler = createBundler({ entry: 'src/index.ts', cwd: tmp });
      const initial = bundler.build();
      assert.ok(initial.code.includes('hello'));
      const patch = bundler.update('src/component.ts');
      assert.ok(patch && typeof patch.epoch === 'number');
      bundler.dispose();

      const server = createDevServer({ entry: 'src/index.ts', cwd: tmp, port: 0 });
      try {
        const addr = await server.listen();
        assert.ok(addr.port > 0);
      } finally {
        await server.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('bundler README CLI commands execute cleanly via pulsec-bundle', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-readme-cli-'));
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src/shared.ts'), 'export const shared = 42;\n');
      fs.writeFileSync(path.join(tmp, 'src/index.ts'), 'import { shared } from "./shared";\nexport const v = shared;\n');
      fs.writeFileSync(path.join(tmp, 'src/a.ts'), 'import { shared } from "./shared";\nexport const a = shared + 1;\n');
      fs.writeFileSync(path.join(tmp, 'src/b.ts'), 'import { shared } from "./shared";\nexport const b = shared + 2;\n');

      const bashBlocks = extractCodeBlocks(BUNDLER_README, 'bash');
      const cliLines = bashBlocks
        .flatMap(b => b.split(/\r?\n/))
        .map(l => l.trim())
        .filter(l => l.startsWith('npx pulsec-bundle '));
      assert.ok(cliLines.length >= 2, 'Expected at least 2 pulsec-bundle CLI examples in README');

      const binPath = path.join(BUNDLER_DIR, 'dist/bin/pulsec-bundle.mjs');
      for (const line of cliLines) {
        const cliArgs = line.replace(/^npx pulsec-bundle\s+/, '').split(/\s+/);
        execFileSync(process.execPath, [binPath, ...cliArgs], { cwd: tmp, stdio: 'pipe' });
      }

      assert.ok(fs.existsSync(path.join(tmp, 'dist/index.js')));
      assert.ok(fs.existsSync(path.join(tmp, 'dist/index.js.map')));
      assert.ok(fs.existsSync(path.join(tmp, 'dist/a.js')));
      assert.ok(fs.existsSync(path.join(tmp, 'dist/b.js')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('minifier README CLI commands execute cleanly via pulsec-minify', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-min-readme-cli-'));
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, 'src/app.js'),
        'export const env = process.env.NODE_ENV;\nexport function add(a, b) { return a + b; }\n'
      );
      const binPath = path.join(REPO_ROOT, 'packages/minifier/dist/bin/pulsec-minify.mjs');

      assert.ok(MINIFIER_README.includes('pulsec-minify src/app.js --out dist/app.min.js --module'));
      execFileSync(process.execPath, [binPath, 'src/app.js', '--out', 'dist/app.min.js', '--module'], {
        cwd: tmp,
        stdio: 'pipe',
      });
      assert.ok(fs.existsSync(path.join(tmp, 'dist/app.min.js')));

      const piped = execFileSync(
        process.execPath,
        [binPath, '--define', 'process.env.NODE_ENV="production"'],
        { cwd: tmp, input: 'const x = process.env.NODE_ENV;\n', encoding: 'utf8' }
      );
      assert.ok(piped.includes('"production"'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
