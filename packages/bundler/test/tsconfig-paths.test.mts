import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bundle, createBundler } from '../dist/index.mjs';

const ts = createRequire(import.meta.url)('typescript');

// `paths` and `baseUrl` of tsconfig.json used to be read by nobody: an aliased import stayed external without a word, and
// the bundle failed when it was loaded. Found in wouter (`@/routes`) and tailwind-merge (workspace aliases).

function project(files: Record<string, string>): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-paths-')));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}
const load = async (code: string) => (await import(`data:text/javascript,${encodeURIComponent(code)}`)).default;

test('an aliased import reaches the file that TypeScript resolves it to', async () => {
  // Each file exports its own name, so the value of the bundle tells which file was taken.
  const names = ['src/routes.ts', 'src/lib/a.ts', 'src/lib/deep/b.tsx', 'src/lib/index.ts', 'other/a.ts', 'other/only.ts', 'src/util.ts',
    'src/events.ts', 'src/x/special.ts', 'src/plain.js', 'conf/a.ts', 'conf/shared/z.ts', 'generated/routes.ts'];
  const sources = Object.fromEntries(names.map((name) => [name, `export default ${JSON.stringify(name)};`]));
  const configs: Record<string, Record<string, unknown>> = {
    'paths alone': { 'tsconfig.json': { compilerOptions: { paths: { '@/*': ['./src/*'] } } } },
    'paths and baseUrl': { 'tsconfig.json': { compilerOptions: { baseUrl: './src', paths: { '@/*': ['./*'], 'lib-a': ['lib/a'] } } } },
    'baseUrl alone': { 'tsconfig.json': { compilerOptions: { baseUrl: 'src' } } },
    'several targets': { 'tsconfig.json': { compilerOptions: { paths: { '@/*': ['./missing/*', './other/*', './src/*'], 'lib-a': ['./no', './other/a.ts'] } } } },
    'the longest prefix wins': { 'tsconfig.json': { compilerOptions: { paths: { '*': ['./other/*'], '@/*': ['./src/*'], '@/lib/*': ['./other/*'], '@/lib/a': ['./src/x/special'] } } } },
    'a suffix behind the star': { 'tsconfig.json': { compilerOptions: { paths: { '@/*.gen': ['./generated/*'], '@/*': ['./src/*'] } } } },
    'inherited from another directory': {
      'tsconfig.json': { extends: './conf/tsconfig.base.json' },
      'conf/tsconfig.base.json': { compilerOptions: { paths: { '@/*': ['./*', './shared/*', '../src/*'] } } },
    },
    'inherited baseUrl, own paths': {
      'tsconfig.json': { extends: ['./conf/one.json', './conf/two'], compilerOptions: { paths: { 'lib-a': ['lib/a'], '@/*': ['./*'] } } },
      'conf/one.json': { compilerOptions: { baseUrl: '.', paths: { 'lib-a': ['a'] } } },
      'conf/two.json': { compilerOptions: { baseUrl: '../src' } },
    },
    'configDir': {
      'tsconfig.json': { extends: './conf/tsconfig.base.json' },
      'conf/tsconfig.base.json': { compilerOptions: { paths: { '@/*': ['${configDir}/src/*'] } } },
    },
  };
  const specifiers = ['@/routes', '@/routes.js', '@/lib/a', '@/lib/a.js', '@/lib', '@/lib/deep/b', '@/z', '@/a', '@/only', '@/plain', '@/plain.js', '@/routes.gen',
    'lib-a', 'lib/a', 'util', 'routes', 'only', '@/lib/../util'];
  let mapped = 0;
  for (const [title, config] of Object.entries(configs)) {
    const dir = project({ ...sources, ...Object.fromEntries(Object.entries(config).map(([name, json]) => [name, JSON.stringify(json)])) });
    try {
      const parsed = ts.getParsedCommandLineOfConfigFile(path.join(dir, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} });
      const compilerOptions = { ...parsed.options, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true };
      for (const spec of specifiers) {
        const entry = path.join(dir, 'src/app/main.ts');
        fs.mkdirSync(path.dirname(entry), { recursive: true });
        fs.writeFileSync(entry, `import v from ${JSON.stringify(spec)};\nexport default v;\n`);
        const found = ts.resolveModuleName(spec, entry, compilerOptions, ts.sys).resolvedModule?.resolvedFileName;
        const label = `${title}: ${spec}`;
        if (found) {
          assert.equal(await load(bundle({ entry }).code), path.relative(dir, found).split(path.sep).join('/'), label);
          mapped++;
        } else if (spec.startsWith('@/') && title !== 'baseUrl alone') {
          assert.throws(() => bundle({ entry }), /Could not resolve '@\/.*' from/, label);
        } else {
          assert.match(bundle({ entry }).code, /^import /m, label);
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  assert.ok(mapped >= 50, String(mapped));
});

test('an alias reaches the same module as a relative import, in every kind of request', async () => {
  const files = {
    'tsconfig.json': '{\n  // the application\n  "compilerOptions": { "paths": { "@/*": ["./src/*"], }, },\n}',
    'src/state.ts': 'export const seen: string[] = [];\nseen.push("state");',
    'src/main.ts': 'import { seen } from "./state";\nimport { seen as other } from "@/state";\nexport * from "@/state";\nimport "@/effect";\nexport default [seen === other, seen, import("@/lazy").then(m => m.default)];',
    'src/effect.ts': 'import { seen } from "@/state";\nseen.push("effect");',
    'src/lazy.ts': 'export default "lazy";',
  };
  const dir = project(files);
  // A path through a symbolic link must not split a module in two.
  const link = `${dir}-link`;
  fs.symlinkSync(dir, link);
  try {
    for (const root of [dir, link]) {
      for (const minify of [false, true]) {
        const [same, seen, lazy] = await load(bundle({ entry: 'src/main.ts', cwd: root, minify }).code);
        assert.deepEqual([same, seen, await lazy], [true, ['state', 'effect'], 'lazy']);
      }
    }
    for (const prefix of ['/app/', '']) {
      const virtual = Object.fromEntries(Object.entries(files).map(([name, text]) => [prefix + name, text]));
      const [same, seen, lazy] = await load(bundle({ entry: `${prefix}src/main.ts`, files: virtual }).code);
      assert.deepEqual([same, seen, await lazy], [true, ['state', 'effect'], 'lazy']);
    }
  } finally {
    fs.unlinkSync(link);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the options of the build and installed packages keep their say over an alias', () => {
  const files = {
    '/p/tsconfig.json': JSON.stringify({ compilerOptions: { paths: { 'lib': ['./src/lib.ts'], 'typed': ['./types/typed.d.ts'], 'typed/*': ['./types/*'], 'pkg': ['./nowhere'], 'events': ['./src/lib.ts'], '#/*': ['./src/*'] } } }),
    '/p/other.json': JSON.stringify({ compilerOptions: { paths: { 'lib': ['./src/other.ts'] } } }),
    '/p/src/lib.ts': 'export const name = "aliased";',
    '/p/src/other.ts': 'export const name = "other";',
    '/p/types/typed.d.ts': 'export const name: string;',
    '/p/types/sub.d.ts': 'export const name: string;',
    '/p/node_modules/pkg/package.json': '{"main":"./index.js"}',
    '/p/node_modules/pkg/index.js': 'export { name } from "lib";',
    '/p/node_modules/lib/index.js': 'export const name = "installed";',
  };
  const build = (spec: string, options = {}) =>
    bundle({ entry: '/p/src/main.ts', files: { ...files, '/p/src/main.ts': `import { name } from '${spec}';\nconsole.log(name);` }, ...options }).code;
  assert.match(build('lib'), /"aliased"/);
  assert.match(build('lib', { tsconfig: '/p/other.json' }), /"other"/);
  assert.match(build('lib', { tsconfig: false }), /"installed"/);
  assert.match(build('lib', { external: ['lib'] }), /^import .*['"]lib['"]/m);
  assert.match(build('lib', { resolveNodeModules: false }), /"aliased"/);
  // An installed package does not see the aliases of the project, and serves where the target is missing.
  assert.match(build('pkg'), /"installed"/);
  // Declarations describe a module that is provided elsewhere.
  assert.match(build('typed'), /^import .*['"]typed['"]/m);
  assert.match(build('typed/sub'), /^import .*['"]typed\/sub['"]/m);
  // A file of the project may have the name of a Node module, but `node:` names only that.
  assert.match(build('events'), /"aliased"/);
  assert.match(build('node:events'), /^import .*['"]node:events['"]/m);
  assert.match(build('#/lib'), /"aliased"/);
  assert.throws(() => build('typed/none'), /Could not resolve 'typed\/none' from '\/p\/src\/main\.ts'/);
});

test('style sheets and hot updates follow an alias', () => {
  const files = {
    'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }),
    'src/main.ts': 'import "@/app.css";\nimport { label } from "@/label";\nconsole.log(label);',
    'src/label.ts': 'import "./label.css";\nexport const label = "one";',
    'src/app.css': '.app { color: red }',
    'src/label.css': '.label { color: blue }',
  };
  const dir = project(files);
  try {
    const virtual = Object.fromEntries(Object.entries(files).map(([name, text]) => [`/v/${name}`, text]));
    for (const options of [{ entry: path.join(dir, 'src/main.ts') }, { entry: '/v/src/main.ts', files: virtual }]) {
      const result = bundle(options);
      assert.match(result.cssAssets![0].code, /\.app[^]*\.label/);
      assert.match(result.code, /"one"/);
      assert.doesNotMatch(result.code, /@\//);
    }
    fs.writeFileSync(path.join(dir, 'src/main.ts'), 'import { label } from "@/label";\nconsole.log(label);');
    fs.writeFileSync(path.join(dir, 'src/label.ts'), 'export const label = "one";');
    const bundler = createBundler({ entry: path.join(dir, 'src/main.ts') });
    assert.match(bundler.build().code, /"one"/);
    fs.writeFileSync(path.join(dir, 'src/label.ts'), 'export const label = "two";');
    const patch = bundler.update(path.join(dir, 'src/label.ts'));
    assert.match(JSON.stringify(patch), /label\.ts/);
    assert.match(bundler.build().code, /"two"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit external wins over a paths mapping for a builtin', () => {
  const files = {
    'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { events: ['./shim.ts'] } } }),
    'main.ts': 'import { value } from "events"; export default value;',
    'shim.ts': 'export const value = "local-shim";',
  };
  assert.match(bundle({ entry: 'main.ts', files }).code, /local-shim/);
  const { code } = bundle({ entry: 'main.ts', files, external: ['events'] });
  assert.match(code, /from\s*["']events["']/);
  assert.doesNotMatch(code, /local-shim/);
});

test('relative virtual baseUrl uses its declaring directory once', async () => {
  const files = {
    'app/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: 'src' } }),
    'app/main.ts': 'import value from "dep"; export default value;',
    'app/src/dep.ts': 'export default 1;',
    'app/app/src/dep.ts': 'export default 2;',
  };
  assert.equal(await load(bundle({ entry: 'app/main.ts', files }).code), 1);
});

test('.jsx substitutions follow HMR priority on disk and in memory', async () => {
  const files: Record<string, string> = { 'main.ts': 'export { x as default } from "./dep.jsx";' };
  const order = ['tsx', 'ts', 'jsx', 'js'];
  for (const ext of order) files['dep.' + ext] = 'export const x = "' + ext + '";';
  const cwd = project(files);
  try {
    for (const ext of order) {
      assert.equal(await load(bundle({ entry: 'main.ts', files }).code), ext);
      assert.equal(await load(bundle({ entry: 'main.ts', cwd }).code), ext);
      delete files['dep.' + ext];
      fs.unlinkSync(path.join(cwd, 'dep.' + ext));
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

for (const [label, spec, sources] of [
  ['directory import', './q/', { 'q.ts': 'export const x = 0', 'q/index.ts': 'export const x = 1' }],
  ['explicit paths target', 'ui', {
    'tsconfig.json': '{"compilerOptions":{"paths":{"ui":["./ui.jsx"]}}}',
    'ui.jsx': 'export const x = 1', 'ui.tsx': 'export const x = 0',
  }],
  ['root exports array', 'pkg', {
    'node_modules/pkg/package.json': '{"exports":["./a.js"]}',
    'node_modules/pkg/a.js': 'export const x = 1',
  }],
  ['imports manifest origin', '#dep', {
    'package.json': '{"imports":{"#dep":"pkg"}}',
    'node_modules/pkg/index.js': 'export const x = 1',
    'src/node_modules/pkg/index.js': 'export const x = 0',
  }],
] as const) {
  test(label + ' on disk and in memory', async () => {
    const entry = spec === '#dep' ? 'src/main.ts' : 'main.ts';
    const files = { ...sources, [entry]: `export { x as default } from "${spec}";` };
    const cwd = project(files);
    try {
      assert.equal(await load(bundle({ entry, files }).code), 1);
      assert.equal(await load(bundle({ entry, cwd }).code), 1);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
}

test('missing exports target cannot fall back to the private file', () => {
  assert.throws(() => bundle({ entry: 'main.ts', files: {
    'main.ts': 'export { x } from "pkg/x"',
    'node_modules/pkg/package.json': '{"exports":{"./x":"./dist/x.js"}}',
    'node_modules/pkg/x.js': 'export const x = 0',
  } }), /Could not resolve 'pkg\/x'/);
});
