import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, vi } from '@pulsec/test';

test('mock calls, implementations and restoration', () => {
  const f = vi.fn((x: number) => x + 1);
  assert.equal(f(1), 2);
  assert.deepEqual(f.mock.calls, [[1]]);
  assert.equal(f.mockReturnValue(4)(0), 4);
  assert.equal(f.mockImplementation(x => x * 2)(3), 6);
  f.mockReset();
  assert.equal(f.mock.calls.length, 0);
  assert.equal(f(1), 2);
  const obj = { f: () => 1 };
  const spy = vi.spyOn(obj, 'f').mockReturnValue(5);
  assert.equal(obj.f(), 5);
  expect(spy).toHaveBeenCalled();
  spy.mockRestore();
  assert.equal(obj.f(), 1);
  vi.spyOn(obj, 'f').mockReturnValue(7);
  vi.restoreAllMocks();
  assert.equal(obj.f(), 1);
});

const fn = vi.fn();
fn({ a: 1 });
for (const [name, value, ...args] of [
  ['toBe', NaN, NaN], ['toEqual', [1], [1]], ['toStrictEqual', { x: 1 }, { x: 1 }],
  ['toBeTruthy', 1], ['toBeFalsy', 0], ['toBeNull', null], ['toBeUndefined', undefined],
  ['toBeDefined', null], ['toContain', [2], 2], ['toHaveLength', 'ab', 2],
  ['toMatch', 'abc', /bc/], ['toThrow', () => { throw Error('oops'); }, 'oops'],
  ['toBeGreaterThan', 2, 1], ['toBeGreaterThanOrEqual', 1, 1], ['toBeLessThan', 1, 2],
  ['toBeLessThanOrEqual', 1, 1], ['toBeInstanceOf', Error(), Error],
  ['toHaveBeenCalled', fn], ['toHaveBeenCalledTimes', fn, 1], ['toHaveBeenCalledWith', fn, { a: 1 }],
] as const) {
  test(name, async () => {
    expect(value)[name](...args);
    assert.throws(() => expect(value).not[name](...args), new RegExp(name));
    await expect(Promise.resolve(value)).resolves[name](...args);
    await expect(Promise.reject(name === 'toThrow' ? Error('oops') : value)).rejects[name](...args);
  });
}

test('promise direction and negation', async () => {
  expect(1).not.toBe(2);
  expect(1).not.toBeGreaterThan(1);
  expect(0.5).not.toBeGreaterThanOrEqual(1);
  expect(1.5).toBeGreaterThan(1);
  expect(1).not.toBeLessThan(1);
  expect(2).toBeGreaterThanOrEqual(1);
  expect(1).toBeLessThanOrEqual(2);
  await expect(Promise.reject(Error('ouch'))).rejects.toThrow(/ouch/);
  await expect(Promise.reject(1)).rejects.not.toBe(2);
  await assert.rejects(expect(Promise.resolve(1)).resolves.not.toBe(1), /toBe/);
  await assert.rejects(expect(Promise.resolve(1)).resolves.toBe(2), /toBe/);
  await assert.rejects(expect(Promise.resolve(1)).rejects.not.toBe(2), /reject/);
  await assert.rejects(expect(Promise.reject(1)).resolves.not.toBe(2), /resolve/);
});

test('CLI discovery, transformation and exit codes', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pulsec-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (status: number, ...args: string[]) => {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, '../dist/bin/pulsec-test.mjs'), ...args], { cwd, encoding: 'utf8' });
    assert.equal(result.status, status, result.stdout + result.stderr);
    return result.stdout;
  };
  const header = "import { test } from 'node:test'; import assert from 'node:assert/strict';\n";
  mkdirSync(join(cwd, 'dist'));
  writeFileSync(join(cwd, 'dist/bad.test.js'), 'throw Error()');
  writeFileSync(join(cwd, 'a.test.ts'), header + `
    enum E { A = 3 }
    class C { constructor(public x: number) {} }
    test('pass enum', () => assert.equal(new C(E.A).x, 3));
    test('broken', () => assert.fail('intentional'));
  `);
  const react = join(cwd, 'node_modules/react');
  mkdirSync(react, { recursive: true });
  writeFileSync(join(react, 'package.json'), JSON.stringify({ exports: { './jsx-runtime': './runtime.mjs' } }));
  writeFileSync(join(react, 'runtime.mjs'), 'export const jsx = tag => tag;');
  writeFileSync(join(cwd, 'b.spec.tsx'), header + `

    test('pass jsx', () => assert.equal(<div />, 'div'));
  `);
  const out = run(0, '-t', 'pass', '--reporter', 'tap', '--concurrency', '1');
  assert.match(out, /TAP version/);
  assert.match(out, /pass enum/);
  assert.match(out, /pass jsx/);
  assert.match(run(1, 'a.test.ts'), /intentional/);
  writeFileSync(join(cwd, 'strip.test.ts'), header + "const n: number = 1; test('strip', () => assert.equal(process.env.PULSEC_NODE_MODE, 'strip'));");
  assert.match(run(1, '--bail', '--reporter', 'tap', 'a.test.ts'), /not ok/);
  run(0, '--strip', 'strip.test.ts');
});

test('rejection reasons and invalid matcher inputs', async () => {
  const reason = vi.fn();
  await expect(Promise.reject(reason)).rejects.toThrow();
  expect(reason).not.toHaveBeenCalled();
  await expect(Promise.reject('oops')).rejects.toThrow(/oops/);
  await expect(Promise.reject(new TypeError('oops'))).rejects.toThrow(TypeError);
  assert.throws(() => expect(async () => { throw Error(); }).toThrow(), /rejects.toThrow/);
  assert.throws(() => expect(undefined).toMatch(/undefined/), /string/);
  assert.throws(() => expect(() => {}).toHaveBeenCalled(), /mock function/);
  assert.throws(() => expect(null).toHaveBeenCalledTimes(0), /mock function/);
  assert.throws(() => expect({}).toHaveBeenCalledWith(), /mock function/);
});

test('stacked spies restore in either order', () => {
  for (const reverse of [false, true]) {
    const original = () => 1;
    const obj = { original };
    const spies = [vi.spyOn(obj, 'original'), vi.spyOn(obj, 'original')];
    if (reverse) spies.reverse();
    for (const spy of spies) spy.mockRestore();
    assert.equal(obj.original, original);
  }
});

test('literal paths and bail output', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pulsec-path-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, '.worktree/dist/app/[slug]');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, '[id].test.ts');
  const run = (status: number, ...args: string[]) => {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, '../dist/bin/pulsec-test.mjs'), ...args], { cwd, encoding: 'utf8' });
    assert.equal(result.status, status, result.stderr);
    return args.includes('--watch') ? result.stderr : result.stdout;
  };
  writeFileSync(file, "import { test } from 'node:test'; test('literal', () => { throw Error('path failure'); });");
  for (const path of [file, dir]) assert.match(run(1, path), /path failure/);
  const braces = join(dir, '{a,b}.test.ts');
  writeFileSync(braces, "import { test } from 'node:test'; test('literal braces', () => {});");
  assert.match(run(0, braces), /literal braces/);
  assert.match(run(1, dir), /literal braces/);
  assert.match(run(0, '--filter', 'braces', dir), /literal braces/);
  assert.match(run(1, '--watch', '--bail', file), /--watch/);
  for (const [reporter, todo, large] of [
    ['tap', false, true], ['junit', false, true], ['tap', true, false],
    ['junit', true, true], ['junit', false, false],
  ] as const) {
    writeFileSync(file, `import { test } from 'node:test';
      test('x'.repeat(${large ? 80000 : 1}) + 'ENDMARK', { todo: ${todo} }, () => { throw Error('boom'); });
      test('continued', () => {});`);
    const output = run(todo ? 0 : 1, '--bail', '--reporter', reporter, file);
    assert.ok(output.includes('ENDMARK'));
    if (todo) assert.match(output, /continued/);
    else assert.doesNotMatch(output, /continued/);
    if (reporter === 'junit') assert.match(output, /<\/testsuites>\s*$/);
  }
});

test('inherited spies track and restore independently', t => {
  t.after(() => vi.restoreAllMocks());
  const base = { f: () => 1 };
  const child = Object.create(base);
  const parent = vi.spyOn(base, 'f').mockReturnValue(2);
  const own = vi.spyOn(child, 'f');
  assert.notEqual(own, parent);
  assert.equal(child.f(), 1);
  assert.deepEqual(parent.mock.calls, []);
  own.mockReturnValue(3);
  assert.equal(child.f(), 3);
  assert.equal(base.f(), 2);
  own.mockRestore();
  assert.equal(Object.hasOwn(child, 'f'), false);
  assert.equal(child.f, parent);
  assert.equal(child.f(), 2);
});

test('the environment, output and exit code do not depend on where the runner works', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pulsec-env-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'env.test.ts'), `import { test } from 'node:test';
    enum Mode { A = 'transform' }
    test('env', () => {
      const { PULSEC_NODE_MODE: mode, PULSEC_NODE_SOURCEMAP: map } = process.env;
      if (mode !== Mode.A || map !== '1') throw Error('env ' + mode + ' ' + map);
    });
    test('fails', () => { throw Error('here'); });`);
  writeFileSync(join(cwd, 'strip.test.ts'), `import { test } from 'node:test';
    test('strip', () => {
      if (process.env.PULSEC_NODE_MODE !== 'strip' || 'PULSEC_NODE_SOURCEMAP' in process.env) throw Error('env');
    });`);
  const run = (args: string[], env = {}, execArgv: string[] = []) => {
    const cli = join(import.meta.dirname, '../dist/bin/pulsec-test.mjs');
    const { status, stdout } = spawnSync(process.execPath, [...execArgv, cli, '--reporter', 'tap', ...args], {
      cwd, encoding: 'utf8', env: { ...process.env, PULSEC_NODE_SOURCEMAP: '1', ...env },
    });
    return { status, stdout: stdout.replace(/duration_ms:? [\d.]+/g, '') };
  };
  for (const [args, status] of [[['env.test.ts'], 1], [['-t', 'env', 'env.test.ts'], 0], [['--strip', 'strip.test.ts'], 0]] as const) {
    const here = run([...args]);
    assert.equal(here.status, status, here.stdout);
    // Options for the runner itself need a separate `node --test` process.
    assert.deepEqual(run([...args], { NODE_OPTIONS: '--test-shard=1/1' }), here);
    assert.deepEqual(run([...args], {}, ['--no-warnings']), here);
  }
  assert.match(run(['env.test.ts']).stdout, /env\.test\.ts:7:/);
});
