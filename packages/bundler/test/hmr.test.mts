import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createBundler, createHmrRuntime, createDevServer } from '../dist/index.mjs';

test('HMR incremental update: self-accept, dep-accept, unaccepted diamond -> full-reload, and stable IDs', () => {
  const ctx = createBundler({
    entry: 'main.js',
    files: {
      'main.js': "import { a } from './accepted.js';\nimport { b } from './unaccepted.js';\nexport const out = a + b;\n",
      'accepted.js': "import { x } from './leaf.js';\nif (import.meta.hot) import.meta.hot.accept('./leaf.js', () => {});\nexport const a = x;\n",
      'unaccepted.js': 'export const b = 10;\n',
      'leaf.js': "export const x = 1;\nif (import.meta.hot) import.meta.hot.accept();\n",
    },
  });

  const initial = ctx.build();
  assert.equal(initial.epoch, 1);

  // Edit self-accepting leaf -> fast incremental update patch with baseEpoch=1, epoch=2
  const p1 = ctx.update('leaf.js', {
    files: { 'leaf.js': "export const x = 2;\nif (import.meta.hot) import.meta.hot.accept();\n" },
  });
  assert.equal(p1.type, 'update');
  assert.equal(p1.baseEpoch, 1);
  assert.equal(p1.epoch, 2);
  assert.equal(p1.updates.length, 1);
  assert.equal(p1.updates[0].id, 'leaf.js');

  // Edit unaccepted module -> full-reload with baseEpoch=2, epoch=3
  const p2 = ctx.update('unaccepted.js', {
    files: { 'unaccepted.js': 'export const b = 20;\n' },
  });
  assert.equal(p2.type, 'full-reload');
  assert.equal(p2.baseEpoch, 2);
  assert.equal(p2.epoch, 3);

  ctx.dispose();
});

test('HMR runtime enforces baseEpoch continuity, dispose/data handoff, and atomic rollback on error', () => {
  const rt = createHmrRuntime(1);
  let disposedCount = 0;

  rt.register('leaf.js', (exports, _req, hot) => {
    hot.accept();
    hot.dispose((data) => {
      disposedCount++;
      data.prev = exports.val;
    });
    exports.val = (hot.data.prev || 0) + 1;
  });

  assert.equal(rt.require('leaf.js').val, 1);

  // Out-of-order / missing patch (baseEpoch=2 when client is at 1) -> rejected with full-reload!
  const stale = rt.applyPatch({
    type: 'update',
    baseEpoch: 2,
    epoch: 3,
    boundaries: [{ file: 'leaf.js', acceptedTargets: ['leaf.js'] }],
    updates: [],
  });
  assert.equal(stale.applied, false);
  assert.equal(stale.action, 'full-reload');
  assert.equal(rt.epoch, 1);

  // Matching baseEpoch=1 -> applies, runs dispose, hands off hot.data!
  const ok = rt.applyPatch({
    type: 'update',
    baseEpoch: 1,
    epoch: 2,
    boundaries: [{ file: 'leaf.js', acceptedTargets: ['leaf.js'] }],
    updates: [{
      id: 'leaf.js',
      factory: (exports, _req, hot) => {
        hot.accept();
        exports.val = (hot.data.prev || 0) + 100;
      },
    }],
  });
  assert.equal(ok.applied, true);
  assert.equal(ok.epoch, 2);
  assert.equal(disposedCount, 1);
  assert.equal(rt.getExports('leaf.js').val, 101);

  // Runtime error during patch -> atomic rollback to epoch 2!
  const fail = rt.applyPatch({
    type: 'update',
    baseEpoch: 2,
    epoch: 3,
    boundaries: [{ file: 'leaf.js', acceptedTargets: ['leaf.js'] }],
    updates: [{
      id: 'leaf.js',
      factory: () => { throw new Error('boom'); },
    }],
  });
  assert.equal(fail.applied, false);
  assert.equal(fail.action, 'full-reload');
  assert.equal(rt.epoch, 2);
  assert.equal(rt.getExports('leaf.js').val, 101);
});

test('HMR devServer serves bundle over HTTP and notifies changes cleanly', async () => {
  const srv = createDevServer({
    entry: 'app.js',
    port: 0,
    files: {
      'app.js': "export const msg = 'v1';\nif (import.meta.hot) import.meta.hot.accept();\n",
    },
  });
  const addr = await srv.listen();
  try {
    const body = await new Promise((resolve, reject) => {
      http.get(`http://${addr.host}:${addr.port}/bundle.js`, (res) => {
        let data = '';
        res.on('data', c => { data += c; });
        res.on('end', () => resolve(data));
      }).on('error', reject);
    });
    assert.ok(body.includes('v1'));

    const patch = srv.notifyChange('app.js', {
      files: { 'app.js': "export const msg = 'v2';\nif (import.meta.hot) import.meta.hot.accept();\n" },
    });
    assert.equal(patch.type, 'update');
    assert.equal(patch.epoch, 2);
  } finally {
    await srv.close();
  }
});


test('P2#8 HMR import.meta rewrite preserves regexes, resolves URLs, handles template expressions, avoids hot collision, and reports compile errors as full-reload', () => {
  const b = createBundler({
    entry: 'entry.js',
    files: {
      'entry.js': [
        'export const v = 0;',
        'if (import.meta.hot) import.meta.hot.accept();',
      ].join('\n') + '\n',
    },
  });
  const rt = createHmrRuntime(0);
  rt.register('entry.js', (exports, _req, hot) => {
    exports.v = 0;
    hot.accept();
  });
  rt.require('entry.js');

  // 1. Regex literal + new URL(..., import.meta.url) + `${import.meta.url}` + `const hot = 123`
  const patch1 = b.update(['entry.js'], {
    files: {
      'entry.js': [
        'const hot = 123;',
        'export const reSource = /import.meta.hot/.source;',
        'export const assetUrl = new URL("./asset.png", import.meta.url).href;',
        'export const tplUrl = `url=${import.meta.url}`;',
        'export const localHot = hot;',
        'if (import.meta.hot) import.meta.hot.accept();',
      ].join('\n') + '\n',
    },
  });
  assert.equal(patch1.type, 'update');
  const apply1 = rt.applyPatch(patch1);
  assert.equal(apply1.applied, true, `HMR applyPatch failed: ${JSON.stringify(apply1)}`);
  const mod = rt.require('entry.js');
  assert.equal(mod.reSource, 'import.meta.hot');
  assert.equal(mod.assetUrl, 'file:///asset.png');
  assert.equal(mod.tplUrl, 'url=file:///entry.js');
  assert.equal(mod.localHot, 123);

  // 2. Compile error during HMR patch generation returns full-reload with diagnostics
  const patch2 = b.update(['entry.js'], {
    files: {
      'entry.js': 'export const broken = {{{;\nif (import.meta.hot) import.meta.hot.accept();\n',
    },
  });
  assert.equal(patch2.type, 'full-reload');
  assert.ok(Array.isArray(patch2.diagnostics) && patch2.diagnostics.length > 0);
});


test('Terra R1: HMR import.meta rewrite handles regex after if/while/for and division after object/function/class expressions', () => {
  const b = createBundler({
    entry: 'entry.js',
    files: {
      'entry.js': 'export const ok = 0;\nif (import.meta.hot) import.meta.hot.accept();\n',
    },
  });
  const rt = createHmrRuntime(0);
  rt.register('entry.js', (exports, _req, hot) => {
    exports.ok = 0;
    hot.accept();
  });
  rt.require('entry.js');

  const patch = b.update(['entry.js'], {
    files: {
      'entry.js': [
        'let ifHit = false;',
        'if (true) ifHit = /import.meta.url/.test("import.meta.url");',
        'let whileHit = false;',
        'while (!whileHit) { if (true) /import.meta.hot/.test("import.meta.hot"); whileHit = true; }',
        'let forHit = false;',
        'for (let i = 0; i < 1; i++) /import.meta.url/.test("import.meta.url") && (forHit = true);',
        'const objDiv = { valueOf() { return 30; } } / import.meta.url.length;',
        'const fnDiv = function() {} / import.meta.url.length;',
        'const clsDiv = class {} / import.meta.url.length;',
        'export { ifHit, whileHit, forHit, objDiv, fnDiv, clsDiv };',
        'if (import.meta.hot) import.meta.hot.accept();',
      ].join('\n') + '\n',
    },
  });
  assert.equal(patch.type, 'update');
  const applied = rt.applyPatch(patch);
  assert.equal(applied.applied, true, JSON.stringify(applied));
  const mod = rt.require('entry.js');
  assert.equal(mod.ifHit, true);
  assert.equal(mod.whileHit, true);
  assert.equal(mod.forHit, true);
  assert.equal(mod.objDiv, 30 / 'file:///entry.js'.length);
  assert.ok(Number.isNaN(mod.fnDiv));
  assert.ok(Number.isNaN(mod.clsDiv));
});


test('Terra R4: createHmrRuntime preserves legacy code-only updates using hot without hotParam and handles __pulsec_hot__ collision', () => {
  const rt = createHmrRuntime(1);
  rt.register('legacy.js', (exports, _req, hot) => {
    exports.v = 1;
    hot.accept();
  });
  assert.equal(rt.require('legacy.js').v, 1);

  // Legacy update payload without hotParam must still bind `hot`
  const legacyApply = rt.applyPatch({
    type: 'update',
    baseEpoch: 1,
    epoch: 2,
    boundaries: [{ file: 'legacy.js', acceptedTargets: ['legacy.js'] }],
    affectedModules: ['legacy.js'],
    unacceptedPaths: [],
    updates: [{ id: 'legacy.js', code: 'exports.v = 2; hot.accept();' }],
  });
  assert.equal(legacyApply.applied, true, JSON.stringify(legacyApply));
  assert.equal(rt.require('legacy.js').v, 2);

  // Source that defines both `hot` and `__pulsec_hot__` still compiles and applies via fresh hotParam
  const b = createBundler({
    entry: 'collide.js',
    files: {
      'collide.js': 'export const ok = 0;\nif (import.meta.hot) import.meta.hot.accept();\n',
    },
  });
  const rt2 = createHmrRuntime(0);
  rt2.register('collide.js', (exports, _req, hot) => {
    exports.ok = 0;
    hot.accept();
  });
  rt2.require('collide.js');
  const patch = b.update(['collide.js'], {
    files: {
      'collide.js': [
        'const hot = 10;',
        'const __pulsec_hot__ = 20;',
        'export const sum = hot + __pulsec_hot__;',
        'if (import.meta.hot) import.meta.hot.accept();',
      ].join('\n') + '\n',
    },
  });
  assert.equal(patch.type, 'update');
  assert.equal(patch.updates[0].hotParam, '__pulsec_hot_1__');
  const res = rt2.applyPatch(patch);
  assert.equal(res.applied, true, JSON.stringify(res));
  assert.equal(rt2.require('collide.js').sum, 30);
});


test('Sol R1 #6 & #7: HMR handles division after `of` and `async function`, and Unicode-escaped `__pulsec_hot__` binding', () => {
  const b = createBundler({
    entry: 'entry.js',
    files: {
      'entry.js': 'export const ok = 0;\nif (import.meta.hot) import.meta.hot.accept();\n',
    },
  });
  const rt = createHmrRuntime(0);
  rt.register('entry.js', (exports, _req, hot) => {
    exports.ok = 0;
    hot.accept();
  });
  rt.require('entry.js');

  const patch = b.update(['entry.js'], {
    files: {
      'entry.js': [
        'const of = 28;',
        'const \\u005f_pulsec_hot__ = 7;',
        'export const x = of / import.meta.url.length;',
        'export const y = async function() {} / import.meta.url.length;',
        'export const z = \\u005f_pulsec_hot__;',
        'if (import.meta.hot) import.meta.hot.accept();',
      ].join('\n') + '\n',
    },
  });
  assert.equal(patch.type, 'update', JSON.stringify(patch));
  assert.equal(patch.updates[0].hotParam, '__pulsec_hot_1__');
  const applied = rt.applyPatch(patch);
  assert.equal(applied.applied, true, JSON.stringify(applied));
  const mod = rt.require('entry.js');
  assert.equal(mod.x, 28 / 'file:///entry.js'.length);
  assert.ok(Number.isNaN(mod.y));
  assert.equal(mod.z, 7);
});


test('Sol R2 #3 & P3: HMR handles division after `of` inside if(), Unicode ident division, and spaced/commented import.meta.url', () => {
  const b = createBundler({
    entry: 'entry.js',
    files: {
      'entry.js': 'export const ok = 0;\nif (import.meta.hot) import.meta.hot.accept();\n',
    },
  });
  const rt = createHmrRuntime(0);
  rt.register('entry.js', (exports, _req, hot) => {
    exports.ok = 0;
    hot.accept();
  });
  rt.require('entry.js');

  const patch = b.update(['entry.js'], {
    files: {
      'entry.js': [
        'const of = 28;',
        'let ifOk = false;',
        'if (of / import.meta.url.length > 1) ifOk = true;',
        'const 数 = 28;',
        'export const unicodeDiv = 数 / import.meta.url.length;',
        'export const spacedUrl = import /* hi */ . meta . url;',
        'export { ifOk };',
        'if (import /* c */ . meta . hot) import.meta.hot.accept();',
      ].join('\n') + '\n',
    },
  });
  assert.equal(patch.type, 'update', JSON.stringify(patch));
  const applied = rt.applyPatch(patch);
  assert.equal(applied.applied, true, JSON.stringify(applied));
  const mod = rt.require('entry.js');
  assert.equal(mod.ifOk, true);
  assert.equal(mod.unicodeDiv, 28 / 'file:///entry.js'.length);
  assert.equal(mod.spacedUrl, 'file:///entry.js');
});


test('Sol R3 #2 & #3: HMR handles `for (; of / import.meta.url.length ...)` and regex after `switch/case` block', () => {
  const b = createBundler({
    entry: 'entry.js',
    files: {
      'entry.js': 'export const ok = 0;\nif (import.meta.hot) import.meta.hot.accept();\n',
    },
  });
  const rt = createHmrRuntime(0);
  rt.register('entry.js', (exports, _req, hot) => {
    exports.ok = 0;
    hot.accept();
  });
  rt.require('entry.js');

  const patch = b.update(['entry.js'], {
    files: {
      'entry.js': [
        'const of = 28;',
        'let count = 0;',
        'for (; of / import.meta.url.length > count; count++) {}',
        'let caseRe = "";',
        'switch (1) { case 1: {} caseRe = /import.meta.url/.source; break; }',
        'export { count, caseRe };',
        'if (import.meta.hot) import.meta.hot.accept();',
      ].join('\n') + '\n',
    },
  });
  assert.equal(patch.type, 'update', JSON.stringify(patch));
  const applied = rt.applyPatch(patch);
  assert.equal(applied.applied, true, JSON.stringify(applied));
  const mod = rt.require('entry.js');
  assert.equal(mod.count, 2);
  assert.equal(mod.caseRe, 'import.meta.url');
});


test('Sol R4 #1, #2 & P3: HMR handles ternary object branches + division, arrow-semicolon inside for-of destructuring, case block regex, and U+2028 line comment', () => {
  const b = createBundler({
    entry: 'entry.js',
    files: {
      'entry.js': 'export const ok = 0;\nif (import.meta.hot) import.meta.hot.accept();\n',
    },
  });
  const rt = createHmrRuntime(0);
  rt.register('entry.js', (exports, _req, hot) => {
    exports.ok = 0;
    hot.accept();
  });
  rt.require('entry.js');

  const patch = b.update(['entry.js'], {
    files: {
      'entry.js': [
        '// comment\u2028export const afterU2028 = import.meta.url;',
        'export const ternDiv = false ? { a: 1 } : { valueOf() { return 30; } } / import.meta.url.length;',
        'let forOfChars = "";',
        'for (const [x = () => { return 1; }] of /import.meta.url/.source) { forOfChars += x; }',
        'let caseDirect = false;',
        'switch (1) { case 1: {} /import.meta.url/.test("import.meta.url") && (caseDirect = true); break; }',
        'export { forOfChars, caseDirect };',
        'if (import.meta.hot) import.meta.hot.accept();',
      ].join('\n') + '\n',
    },
  });
  assert.equal(patch.type, 'update', JSON.stringify(patch));
  const applied = rt.applyPatch(patch);
  assert.equal(applied.applied, true, JSON.stringify(applied));
  const mod = rt.require('entry.js');
  assert.equal(mod.afterU2028, 'file:///entry.js');
  assert.equal(mod.ternDiv, 30 / 'file:///entry.js'.length);
  assert.equal(mod.forOfChars, 'import.meta.url');
  assert.equal(mod.caseDirect, true);
});

test('public HMR patches preserve regex literals after contextual and computed for-of bindings', async (t) => {
  const initial = 'export const value = "";\nif (import.meta.hot) import.meta.hot.accept();';
  for (const binding of ['const of', '/* declaration */ let of', 'var of', 'of', 'last["x" in {}]']) {
    await t.test(binding, () => {
      const b = createBundler({ entry: 'entry.js', files: { 'entry.js': initial } });
      const rt = createHmrRuntime(0);
      rt.register('entry.js', (exports, _req, hot) => {
        exports.value = '';
        hot.accept();
      });
      rt.require('entry.js');
      const computed = binding.startsWith('last');
      const next = [
        'let value = "";',
        ...(binding === 'of' ? ['let of;'] : []),
        ...(computed ? ['const last = {};'] : []),
        'for (' + binding + ' of /import.meta.hot/.source) { ' + (computed ? '' : 'value += of; ') + '}',
        ...(computed ? ['value = last.false;'] : []),
        'export { value };',
        'if (import.meta.hot) import.meta.hot.accept();',
      ].join('\n');
      const patch = b.update(['entry.js'], { files: { 'entry.js': next } });
      assert.equal(patch.type, 'update', JSON.stringify(patch));
      const applied = rt.applyPatch(patch);
      assert.equal(applied.applied, true, JSON.stringify(applied));
      assert.equal(applied.action, 'updated');
      assert.equal(rt.require('entry.js').value, computed ? 't' : 'import.meta.hot');
    });
  }
});

test('HMR preserves regex after await-using and for-await bindings', async (t) => {
  const cases = [
    ['await using of', 'for (await using /* resource */ of of', ''],
    ['await using async', 'for (await using async of', ''],
    ['const async', 'for (const async of', ''],
    ['for await const async', 'for await (const async of', ''],
    ['for await', 'for await (async of', 'let async;'],
  ];
  for (const [name, header, declarations] of cases) {
    await t.test(name, async (t) => {
      if (name.startsWith('await using')) {
        try {
          new Function('return async function () { for (await using resource of []) {} }');
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          t.skip('await using is unavailable in this Node version');
          return;
        }
      }
      const initial = 'export async function run() { return false; }\nif (import.meta.hot) import.meta.hot.accept();';
      const b = createBundler({ entry: 'entry.js', files: { 'entry.js': initial } });
      const rt = createHmrRuntime(0);
      rt.register('entry.js', (exports, _req, hot) => {
        exports.run = async () => false;
        hot.accept();
      });
      rt.require('entry.js');
      const next = [
        'export async function run() {',
        declarations,
        header + ' /import.meta.hot/.test("import.meta.hot") ? [null] : []) return true;',
        'return false;',
        '}',
        'if (import.meta.hot) import.meta.hot.accept();',
      ].join('\n');
      const patch = b.update(['entry.js'], { files: { 'entry.js': next } });
      assert.equal(patch.type, 'update', JSON.stringify(patch));
      const applied = rt.applyPatch(patch);
      assert.equal(applied.action, 'updated', JSON.stringify(applied));
      assert.equal(await rt.require('entry.js').run(), true);
    });
  }
});

test('HMR preserves regex after non-null for-of targets and prefix updates', async (t) => {
  const cases = [
    ['non-null binding', 'let x: string | undefined; for (x! of /import.meta.hot/.source) value += x;'],
    ['line break prefix', 'let n = 1; n\n++ /import.meta.url/.lastIndex; value = "import.meta.hot";'],
    ['comment line break prefix', 'let n = 1; n /* break\u2028 */ ++ /import.meta.url/.lastIndex; value = "import.meta.hot";'],
  ];
  for (const [name, body] of cases) {
    await t.test(name, () => {
      const initial = 'export function run() { return ""; }\nif (import.meta.hot) import.meta.hot.accept();';
      const b = createBundler({ entry: 'entry.ts', files: { 'entry.ts': initial } });
      const rt = createHmrRuntime(0);
      rt.register('entry.ts', (exports, _req, hot) => {
        exports.run = () => '';
        hot.accept();
      });
      rt.require('entry.ts');
      const next = [
        'export function run() { let value = "";',
        body,
        'return value; }',
        'if (import.meta.hot) import.meta.hot.accept();',
      ].join('\n');
      const patch = b.update(['entry.ts'], { files: { 'entry.ts': next } });
      assert.equal(patch.type, 'update', JSON.stringify(patch));
      const applied = rt.applyPatch(patch);
      assert.equal(applied.action, 'updated', JSON.stringify(applied));
      assert.equal(rt.require('entry.ts').run(), 'import.meta.hot');
    });
  }
});
