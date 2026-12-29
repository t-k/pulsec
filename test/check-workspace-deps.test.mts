import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkWorkspaceDeps } from '../scripts/check-workspace-deps.mts';

function makeWorkspace(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-ws-deps-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, data] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, JSON.stringify(data, null, 2) + '\n');
  }
  return dir;
}

test('passes when internal dependencies match caret or exact workspace versions', (t) => {
  const dir = makeWorkspace(t, {
    'package.json': { name: 'pulsec', version: '0.10.7' },
    'packages/vite/package.json': {
      name: '@pulsec/vite',
      version: '0.3.13',
      dependencies: { pulsec: '^0.10.7' },
      peerDependencies: { vite: '>=5.0.0' },
    },
    'packages/vitest/package.json': {
      name: '@pulsec/vitest',
      version: '0.3.13',
      dependencies: {
        pulsec: '0.10.7',
        '@pulsec/vite': '^0.3.13',
      },
    },
  });
  const result = checkWorkspaceDeps(dir);
  assert.equal(result.ok, true);
  assert.equal(result.checked, 3);
  assert.deepEqual(result.errors, []);
});

test('fails on stale caret, stale exact, and loose ranges in dependencies or peerDependencies', (t) => {
  const dir = makeWorkspace(t, {
    'package.json': { name: 'pulsec', version: '0.10.7' },
    'packages/vite/package.json': {
      name: '@pulsec/vite',
      version: '0.3.13',
      dependencies: { pulsec: '^0.10.3' },
    },
    'packages/vitest/package.json': {
      name: '@pulsec/vitest',
      version: '0.3.13',
      dependencies: { '@pulsec/vite': '0.3.9' },
      peerDependencies: { pulsec: '>=0.10.7' },
    },
  });
  const result = checkWorkspaceDeps(dir);
  assert.equal(result.ok, false);
  assert.equal(result.checked, 3);
  assert.equal(result.errors.length, 3);
  assert.match(result.errors[0], /packages[/\\]vite[/\\]package\.json.*pulsec.*0\.10\.3.*0\.10\.7/);
  assert.match(result.errors[1], /packages[/\\]vitest[/\\]package\.json.*@pulsec\/vite.*0\.3\.9.*0\.3\.13/);
  assert.match(result.errors[2], /packages[/\\]vitest[/\\]package\.json.*peerDependencies.*pulsec.*>=0\.10\.7/);
});

test('fails on unknown @pulsec/* typos and optionalDependencies mismatch', (t) => {
  const dir = makeWorkspace(t, {
    'package.json': { name: 'pulsec', version: '0.10.7' },
    'packages/vite/package.json': {
      name: '@pulsec/vite',
      version: '0.3.13',
      dependencies: { '@pulsec/vtie': '^0.3.13' },
      optionalDependencies: { pulsec: '^0.10.3' },
    },
  });
  const result = checkWorkspaceDeps(dir);
  assert.equal(result.ok, false);
  assert.equal(result.checked, 2);
  assert.equal(result.errors.length, 2);
  assert.match(result.errors[0], /packages[/\\]vite[/\\]package\.json.*unknown internal package "@pulsec\/vtie"/);
  assert.match(result.errors[1], /packages[/\\]vite[/\\]package\.json.*optionalDependencies.*pulsec.*0\.10\.3.*0\.10\.7/);
});

test('repository workspace dependencies are currently synced', () => {
  const rootDir = path.resolve(import.meta.dirname, '..');
  const result = checkWorkspaceDeps(rootDir);
  assert.equal(result.ok, true, result.errors.join('\n'));
  assert.ok(result.checked > 0);
  const pkgVersion = (JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')) as { version: string }).version;
  for (const rel of ['src/compiler.cts', 'src/compiler-addon.cts', 'packages/check/src/ts7-native.mts']) {
    const text = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    assert.ok(text.includes(`'${pkgVersion}'`), `${rel} release version must match package.json (${pkgVersion})`);
  }
});

test('packages/lsp program.mts does not depend back on graph.mts', () => {
  const rootDir = path.resolve(import.meta.dirname, '..');
  const programSrc = fs.readFileSync(path.join(rootDir, 'packages/lsp/src/program.mts'), 'utf8');
  assert.equal(programSrc.includes('./graph.mjs'), false);
});
