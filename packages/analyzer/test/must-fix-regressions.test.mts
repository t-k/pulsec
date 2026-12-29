// Regressions of the eight must-fix findings (M1 to M8) of the package review of 2026-12-24.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeModule,
  analyzeModuleSymbolUsage,
  buildDependencyGraph,
  createResolver,
  loadTsconfig,
} from '../dist/index.mjs';

const distUrl = new URL('../dist/index.mjs', import.meta.url).href;
const cliPath = fileURLToPath(new URL('../dist/bin/pulsec-analyze.mjs', import.meta.url));

function project(t: TestContext, files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-must-fix-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return root;
}

const posix = (p: string): string => p.replaceAll('\\', '/');
const relative = (root: string, files: Iterable<string>): string[] =>
  [...files].map((file) => posix(path.relative(root, file))).sort();

function unused(source: string | Uint8Array, file = 'a.tsx'): string[] {
  return analyzeModuleSymbolUsage(file, source, analyzeModule(source, { file })).unusedImports.map((b) => b.local);
}

// --- M1 -------------------------------------------------------------------------------------------------------------

const NAMES = 'import {foo,Bar,props,after,Dead} from "./m";\n';

const JSX_BODIES: Record<string, string> = {
  apostrophe: "<p>Don't {foo}<Bar {...props}/></p>",
  'odd quotes over lines': '<p>\n  Don\'t "do\n  {foo} `it\n  <Bar {...props}/>\n</p>',
  'closing tag before a slash': '<div><b>x</b>{foo}<Bar {...props}/></div>',
  'container before a slash': '<div>{foo}/{props}/<Bar/></div>',
  url: '<p>see http://x.y {foo}<Bar {...props}/></p>',
  'comment openers in a text': '<p>a /* b {foo} // c <Bar {...props}/></p>',
  'attribute strings': '<Bar a="it\'s // \\" b=\'"\' {...props}>{foo}</Bar>',
  'attribute string over lines': '<Bar a="it\'s\n//" {...props}>{foo}</Bar>',
  'element as an attribute': "<Bar a=<i>it's</i> b={props}>{foo}</Bar>",
  fragment: "<>it's {foo}<Bar {...props}/></>",
  'member tag': "<Bar.Item {...props}>it's {foo}</Bar.Item>",
  'nested code': "<ul>it's {props.map((x) => { const y = `${x}'`; return <Bar key={y}>don't {foo}</Bar>; })}</ul>",
  'arrow text': '<p>(foo) =&gt; {foo} (props) {props}<Bar/></p>',
  conditional: "foo ? <Bar>it's</Bar> : (x: number) => props",
  'regex and division': '<p>{/[/\']/.test(foo) ? foo / 2 / props : 1}<Bar/>\'</p>',
  'JSX comment': "<p>{/* it's */}{foo}<Bar {...props}/></p>",
  'type arguments': "<Bar<typeof props> a={foo}>it's</Bar>",
};

for (const [name, body] of Object.entries(JSX_BODIES)) {
  test(`M1: JSX keeps the uses after it: ${name}`, () => {
    const source = `${NAMES}export const v = (\n${body}\n);\nexport const w = after;\n`;
    assert.deepEqual(unused(source), ['Dead']);
    assert.deepEqual(unused(Buffer.from(source)), ['Dead']);
    if (!/typeof|: number/.test(body)) assert.deepEqual(unused(source, 'a.jsx'), ['Dead']);
    // As an argument, where the scanner looks ahead for the parameters of an arrow function.
    assert.deepEqual(unused(`${NAMES}const g = (h: any) => h(1, ${body});\nexport const w = (q: any) => after;\n`), ['Dead']);
  });
}

test('M1: references inside JSX have their position in the source', () => {
  const source = "import {foo,Bar} from './m';\nexport const v = <Bar.X a='é'>don't {foo()}</Bar.X>;\n";
  const text = Buffer.from(source);
  const { bindings } = analyzeModuleSymbolUsage('a.tsx', text, analyzeModule(text, { file: 'a.tsx' }));
  const found = bindings.map((b) => b.references.map((r) => [text.subarray(r.start, r.end).toString(), r.kind]));
  assert.deepEqual(found, [[['foo', 'call']], [['Bar', 'member'], ['Bar', 'member']]]);
});

test('M1: texts, attribute names and intrinsic tags are no uses', () => {
  const source = 'import {foo,title,div} from "./m";\nexport const v = <div title="foo">foo title</div>;\n';
  assert.deepEqual(unused(source), ['foo', 'title', 'div']);
});

test('M1: generic functions and function types of a .tsx file open no element', () => {
  const source = `${NAMES}
    type F = <T>(x: T) => T;
    interface I { <T>(x: T): T; m: <U>(x: U) => U }
    export const a = <T,>(x: T) => foo;
    export const b = <T extends Bar>(x: T) => props;
    export const c = <const T,>(x: T) => <i>it's {after}</i>;
  `;
  assert.deepEqual(unused(source), ['Dead']);
});

test('M1: a shadowed name inside JSX is no use of the import', () => {
  assert.deepEqual(unused('import {foo} from "./m";\nexport const v = (foo: any) => <p>it\'s {foo}</p>;\n'), ['foo']);
});

test('M1: a file whose JSX cannot be followed reports no name that occurs in it', () => {
  assert.deepEqual(unused(`${NAMES}export const v = <p>Don't {foo}<Bar {...props}/></q>;\nafter;\n`), ['Dead']);
  assert.deepEqual(unused('import {foo} from "./m";\nconst s = \'open\nfoo;\n', 'a.ts'), []);
});

test('M1: findUnusedImports and checkSymbolUsage agree', () => {
  const graph = buildDependencyGraph({
    entry: 'a.tsx',
    files: {
      'a.tsx': `${NAMES}export const v = <p>Don't {foo}<Bar {...props}/></p>;\nafter;\n`,
      'm.ts': 'export const foo=1,Bar=2,props=3,after=4,Dead=5;\n',
    },
  });
  assert.deepEqual(graph.findUnusedImports().map((b) => b.local), ['Dead']);
  assert.deepEqual(graph.findUnusedExports({ checkSymbolUsage: true }).map((e) => e.name), ['Dead']);
});

// --- M2 -------------------------------------------------------------------------------------------------------------

/** Runs `body` in a child process, because a stack overflow in the addon ends the process. */
function inChild(body: string): string {
  const script = `
    import { analyzeModule, analyzeBatch } from ${JSON.stringify(distUrl)};
    const wrap = (open, close, n) => 'export const f=()=>{' + open.repeat(n) + '1' + close.repeat(n) + '};export const z=1;';
    const names = (a) => a.exports.map((e) => e.name).join();
    ${body}`;
  const { status, signal, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.deepEqual({ status, signal, stderr }, { status: 0, signal: null, stderr: '' });
  return stdout.trim();
}

test('M2: deep nesting on the main thread does not end the process', () => {
  // `([` takes quadratic time in another part of the scanner, so only the other shapes go to 100,000 levels.
  assert.equal(inChild(`
    console.log([
      names(analyzeModule(wrap('([', '])', 40000), { file: 'a.ts' })),
      names(analyzeModule(wrap('[', ']', 100000), { file: 'a.ts' })),
      names(analyzeModule(wrap('{', '}', 100000), { file: 'a.ts' })),
    ].join(' '));
    analyzeModule(wrap('\`\${', '}\`', 100000), { file: 'a.ts' });
  `), 'f,z f,z f,z');
});

test('M2: deep nesting on the batch workers does not end the process', () => {
  assert.equal(inChild(`
    const sources = Array.from({ length: 32 }, (_, i) => ({ file: 'a' + i + '.ts', source: wrap('([', '])', [1000, 3000, 5000][i % 3]) }));
    const results = analyzeBatch(sources, { concurrency: 8 });
    console.log(results.length, [...new Set(results.map((r) => names(r)))].join(' '));
  `), '32 f,z');
});

test('M2: nesting beyond the limit leaves the side-effect status open, and the limit is per group', () => {
  const nested = (n: number): string => `export const f=()=>{${'(['.repeat(n)}1${'])'.repeat(n)}};export const z=1;`;
  assert.equal(analyzeModule(nested(200), { file: 'a.ts' }).sideEffectStatus, 'pure');
  assert.equal(analyzeModule(nested(5000), { file: 'a.ts' }).sideEffectStatus, 'unknown');
  const wide = `export const f=()=>{${'([{}]);'.repeat(5000)}};`;
  assert.equal(analyzeModule(wide, { file: 'a.ts' }).sideEffectStatus, 'pure');
});

// --- M3 -------------------------------------------------------------------------------------------------------------

const CHAIN = { 'e.ts': 'import "./b";', 'b.ts': 'import "./c";', 'c.ts': 'export {};' };

test('M3: the importers of a deleted file are affected, in memory', () => {
  const graph = buildDependencyGraph({ entry: 'e.ts', files: { ...CHAIN } });
  assert.deepEqual(graph.getAffectedModules('c.ts'), ['c.ts', 'b.ts', 'e.ts']);
  graph.update('c.ts', { files: { 'c.ts': null } });
  assert.deepEqual(graph.getDependents('c.ts'), ['b.ts']);
  assert.deepEqual(graph.getAffectedModules('c.ts'), ['b.ts', 'e.ts']);
  const plan = graph.computeHmrUpdate('c.ts');
  assert.equal(plan.type, 'full-reload');
  assert.deepEqual(plan.unacceptedPaths, [['c.ts', 'b.ts', 'e.ts']]);
  // The importer no longer asks for the file.
  graph.update('b.ts', { files: { 'b.ts': 'export {};' } });
  assert.deepEqual(graph.getAffectedModules('c.ts'), []);
  assert.equal(graph.computeHmrUpdate('c.ts').type, 'update');
});

test('M3: a self-accepting importer is the boundary of a deleted file', () => {
  const graph = buildDependencyGraph({ entry: 'e.ts', files: { ...CHAIN, 'b.ts': 'import "./c"; import.meta.hot.accept();' } });
  graph.update('c.ts', { files: { 'c.ts': null } });
  const plan = graph.computeHmrUpdate('c.ts');
  assert.equal(plan.type, 'update');
  assert.deepEqual(plan.type === 'update' && plan.boundaries, [{ file: 'b.ts', acceptedTargets: ['b.ts'] }]);
});

test('M3: type-only importers of a deleted file follow includeTypeOnly', () => {
  const graph = buildDependencyGraph({ entry: 'e.ts', files: { 'e.ts': 'import type { T } from "./t";', 't.ts': 'export type T = 1;' } });
  graph.update('t.ts', { files: { 't.ts': null } });
  assert.deepEqual(graph.getAffectedModules('t.ts'), ['e.ts']);
  assert.deepEqual(graph.getAffectedModules('t.ts', { includeTypeOnly: false }), []);
  assert.equal(graph.computeHmrUpdate('t.ts').type, 'update');
});

test('M3: deleted, renamed and replaced files on disk, through an alias too', (t) => {
  const root = project(t, {
    'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./lib/*"]}}}',
    'e.ts': 'import "./b"; import "@/x"; import "./dir";',
    'b.ts': 'import "./c.js";',
    'c.ts': '',
    'lib/x.ts': '',
    'dir/index.ts': '',
  });
  const at = (name: string): string => path.join(root, name);
  const options = { entry: at('e.ts'), tsconfig: at('tsconfig.json') };
  const graph = buildDependencyGraph(options);
  const affected = (name: string, g = graph): string[] => relative(root, g.getAffectedModules(at(name)));

  fs.renameSync(at('c.ts'), at('d.ts'));
  graph.update([at('c.ts'), at('d.ts')]);
  assert.deepEqual(affected('c.ts'), ['b.ts', 'e.ts']);
  // `./c.js` now leads to another file, and the importer is still affected by the removal of the first one.
  fs.writeFileSync(at('c.js'), '');
  graph.update(at('c.js'));
  assert.deepEqual(affected('c.ts'), ['b.ts', 'e.ts']);

  fs.rmSync(at('lib/x.ts'));
  fs.rmSync(at('dir'), { recursive: true });
  graph.update([at('lib/x.ts'), at('dir/index.ts')]);
  assert.deepEqual(affected('lib/x.ts'), ['e.ts']);
  assert.deepEqual(affected('dir/index.ts'), ['e.ts']);

  // The same answers without the history of the updates.
  const fresh = buildDependencyGraph(options);
  assert.deepEqual(affected('c.ts', fresh), ['b.ts', 'e.ts']);
  assert.deepEqual(affected('lib/x.ts', fresh), ['e.ts']);
  assert.deepEqual(affected('unrelated.ts', fresh), []);
});

test('M3: a workspace package reached through node_modules is one module', { skip: process.platform === 'win32' }, (t) => {
  const root = project(t, {
    'packages/lib/package.json': '{"name":"@w/lib","main":"./index.js"}',
    'packages/lib/index.js': 'export * from "./part.js";',
    'packages/lib/part.js': 'export const p = 1;',
    'packages/app/main.js': 'import "@w/lib"; import "../lib/index.js";',
  });
  fs.mkdirSync(path.join(root, 'node_modules/@w'), { recursive: true });
  fs.symlinkSync('../../packages/lib', path.join(root, 'node_modules/@w/lib'));
  const all = ['packages/app/main.js', 'packages/lib/index.js', 'packages/lib/part.js'];
  // The temporary directory itself may be reached through a symlink. Its spelling is the caller's.
  for (const base of new Set([root, fs.realpathSync(root)])) {
    const graph = buildDependencyGraph({ entry: path.join(base, 'packages/app/main.js'), resolveNodeModules: true });
    assert.deepEqual(relative(base, graph.nodes.keys()), all);
    const part = path.join(base, 'packages/lib/part.js');
    assert.deepEqual(relative(base, graph.getAffectedModules(part)), all);
    assert.deepEqual(relative(base, graph.getAffectedModules(path.join(base, 'node_modules/@w/lib/part.js'))), all);

    // The listing that was read through the symlink does not outlive a change below the real directory.
    fs.writeFileSync(part, 'import "@w/lib/new.js"; export const p = 1;');
    graph.update(part);
    fs.writeFileSync(path.join(base, 'packages/lib/new.js'), '');
    graph.update(path.join(base, 'packages/lib/new.js'));
    assert.ok(relative(base, graph.nodes.keys()).includes('packages/lib/new.js'));
    fs.rmSync(path.join(base, 'packages/lib/new.js'));
    fs.writeFileSync(part, 'export const p = 1;');
  }
});

// --- M4 -------------------------------------------------------------------------------------------------------------

test('M4: a tsconfig that cannot be read or parsed is an error, and exit code 2 of the CLI', (t) => {
  const root = project(t, {
    'a.ts': '',
    'broken.json': '{"compilerOptions": {',
    'array.json': '[]',
    'orphan.json': '{"extends":"./gone.json"}',
    'package.json': '{}',
    'parent-broken.json': '{"extends":"./broken.json"}',
  });
  for (const name of ['none.json', 'broken.json', 'array.json', 'orphan.json', 'parent-broken.json']) {
    const tsconfig = path.join(root, name);
    assert.throws(() => createResolver({ tsconfig }), /tsconfig/, name);
    assert.throws(() => buildDependencyGraph({ entry: path.join(root, 'a.ts'), tsconfig }), /tsconfig/, name);
    const cli = spawnSync(process.execPath, [cliPath, '--tsconfig', tsconfig, '--cycles', path.join(root, 'a.ts')], { encoding: 'utf8' });
    assert.equal(cli.status, 2, name);
    assert.equal(cli.stdout, '', name);
    assert.match(cli.stderr, /tsconfig/, name);
  }
});

test('M4: an update that meets a broken tsconfig throws and leaves the graph as it was', (t) => {
  const root = project(t, {
    'tsconfig.json': '{"compilerOptions":{"paths":{"x":["./one.ts"]}}}',
    'e.ts': 'import "x";',
    'one.ts': '',
    'two.ts': '',
  });
  const tsconfig = path.join(root, 'tsconfig.json');
  const graph = buildDependencyGraph({ entry: path.join(root, 'e.ts'), tsconfig });
  const before = relative(root, graph.nodes.keys());
  fs.writeFileSync(tsconfig, '{');
  assert.throws(() => graph.update(tsconfig), /Cannot read tsconfig/);
  assert.deepEqual(relative(root, graph.nodes.keys()), before);
  fs.writeFileSync(tsconfig, '{"compilerOptions":{"paths":{"x":["./two.ts"]}}}');
  graph.update(tsconfig);
  assert.deepEqual(relative(root, graph.nodes.keys()), ['e.ts', 'two.ts']);
});

test('M4: paths replaces the inherited map', (t) => {
  const root = project(t, {
    'base.json': '{"compilerOptions":{"paths":{"old/*":["./old/*"]}}}',
    'child.json': '{"extends":"./base","compilerOptions":{"paths":{"new/*":["./new/*"]}}}',
    'plain.json': '{"extends":"./base.json"}',
  });
  assert.deepEqual(Object.keys(loadTsconfig(path.join(root, 'child.json')).paths!), ['new/*']);
  assert.deepEqual(Object.keys(loadTsconfig(path.join(root, 'plain.json')).paths!), ['old/*']);
});

test('M4: trailing commas are removed outside strings only', (t) => {
  const root = project(t, {
    'tsconfig.json': '\ufeff{"compilerOptions":{"paths":{"a,]b/*":["./x,}/*", /* , */ ], // ,\n},},}',
  });
  const { paths } = loadTsconfig(path.join(root, 'tsconfig.json'));
  assert.deepEqual(paths, { 'a,]b/*': [{ pattern: './x,}/*', baseDir: root }] });
});

test('M4: extends takes a list, a package and ${configDir}', (t) => {
  const root = project(t, {
    'node_modules/@cfg/base/tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["${configDir}/src/*"]}}}',
    'node_modules/@cfg/base/package.json': '{"name":"@cfg/base"}',
    'other.json': '{"compilerOptions":{"baseUrl":"./lib"}}',
    'tsconfig.json': '{"extends":["@cfg/base/tsconfig.json","./other.json"]}',
    'short.json': '{"extends":"@cfg/base"}',
    'src/a.ts': '',
    'lib/b.ts': '',
  });
  const from = path.join(root, 'main.ts');
  const resolver = createResolver({ tsconfig: path.join(root, 'tsconfig.json') });
  assert.equal(resolver.resolve(from, '@/a').path, posix(path.join(root, 'src/a.ts')));
  assert.equal(resolver.resolve(from, 'b').path, posix(path.join(root, 'lib/b.ts')));
  assert.equal(createResolver({ tsconfig: path.join(root, 'short.json') }).resolve(from, '@/a').path, posix(path.join(root, 'src/a.ts')));
});

// --- M5 -------------------------------------------------------------------------------------------------------------

test('M5: import types use the exports of their module', () => {
  const graph = buildDependencyGraph({
    entry: 'a.ts',
    files: {
      'a.ts': 'export type T=import("./types").Foo; export const v:import("./types").Bar=2; export type M=typeof import("./m"); import type { X } from "./named"; export type Y=X;',
      'types.ts': 'export type Foo=1; export type Bar=2;',
      'm.ts': 'export const m=1; export default 2;',
      'named.ts': 'export type X=1; export type Dead=2;',
    },
  });
  for (const checkSymbolUsage of [false, true]) {
    assert.deepEqual(graph.findUnusedExports({ checkSymbolUsage }).map((e) => e.name), ['Dead']);
  }
});

// --- M6 -------------------------------------------------------------------------------------------------------------

test('M6: dependencies inside the argument of require() are recorded, as inside import()', () => {
  const argumentsOf: Array<[string, string[]]> = [
    ['require.resolve("./inner")', ['./inner']],
    ['path.join(require("./dir"),"x")', ['./dir']],
    ['f(import("./lazy"))', ['./lazy']],
    ['"./outer", require("./second")', ['./outer', './second']],
    ['`${b}//x`', []],
    ['`./${require("./part")}`', ['./part']],
    ['a ? "./b" : require(")")', [')']],
    ['/[)"]/.test(x) && require("./re")', ['./re']],
  ];
  const specifiers = (source: string): string[] => {
    const a = analyzeModule(source, { file: 'a.js' });
    return [...a.requires, ...a.dynamicImports].map((r) => r.specifier).filter((s) => s !== null).sort();
  };
  for (const [argument, inner] of argumentsOf) {
    const want = [...inner, './next'].sort();
    assert.deepEqual(specifiers(`const a=require(${argument});\nrequire("./next");`), want, argument);
    assert.deepEqual(specifiers(`const a=import(${argument});\nrequire("./next");`), want, argument);
    assert.deepEqual(specifiers(`function g(){return require(${argument})}\nrequire("./next");`), want, argument);
  }
});

test('M6: the record of a require() still spans the whole call', () => {
  for (const call of ['require("./a")', 'require("./a", { b: (1) })', 'require(f(require("./b")))', 'require.resolve(x + ")")']) {
    const source = `const v = ${call}; after();`;
    const [first] = analyzeModule(source, { file: 'a.js' }).requires;
    assert.equal(source.slice(first.start, first.end), call);
  }
});

test('M6: a nested require() is an edge of the graph', () => {
  const graph = buildDependencyGraph({
    entry: 'a.js',
    files: { 'a.js': 'require(require.resolve("./inner")); require(f(import("./lazy")));', 'inner.js': '', 'lazy.js': '' },
  });
  assert.deepEqual(graph.getDependencies('a.js').sort(), ['inner.js', 'lazy.js']);
});

// --- M7 -------------------------------------------------------------------------------------------------------------

test('M7: paths and baseUrl come before the builtin modules of the same name', () => {
  const fileMap = { 'src/constants.ts': '', 'src/fs/promises.ts': '', 'shim/events.ts': '', 'a.ts': '' };
  const tsconfig = { baseUrl: 'src', paths: { events: [{ pattern: 'events.ts', baseDir: 'shim' }] } };
  const resolver = createResolver({ fileMap, tsconfig });
  const own = (p: string) => ({ path: p, external: false, builtin: false });
  const builtin = { path: null, external: true, builtin: true };
  assert.deepEqual(resolver.resolve('a.ts', 'constants'), own('src/constants.ts'));
  assert.deepEqual(resolver.resolve('a.ts', 'fs/promises'), own('src/fs/promises.ts'));
  assert.deepEqual(resolver.resolve('a.ts', 'events'), own('shim/events.ts'));
  assert.deepEqual(resolver.resolve('a.ts', 'path'), builtin);
  assert.deepEqual(resolver.resolve('a.ts', 'node:events'), builtin);
  assert.deepEqual(createResolver({ fileMap }).resolve('a.ts', 'constants'), builtin);
  assert.equal(createResolver({ fileMap, tsconfig, external: 'events' }).resolve('a.ts', 'events').path, null);
});

// --- M8 -------------------------------------------------------------------------------------------------------------

test('M8: directory specifiers lead to the index of the directory, in memory and on disk', (t) => {
  const files = {
    'index.ts': '', 'q.ts': '', 'q/index.ts': '', 'q/p.ts': '', 'q/p/index.ts': '', 'q/p/x.ts': '', 'q/only.ts': '', 'top.ts': '',
  };
  const root = project(t, files);
  const memory = createResolver({ fileMap: files });
  const disk = createResolver();
  const cases: Array<[string, string, string | null]> = [
    ['top.ts', '.', 'index.ts'],
    ['top.ts', './', 'index.ts'],
    ['q/only.ts', '..', 'index.ts'],
    ['q/only.ts', '../', 'index.ts'],
    ['q/p/x.ts', '../..', 'index.ts'],
    ['q/p/x.ts', '.', 'q/p/index.ts'],
    ['q/p/x.ts', './', 'q/p/index.ts'],
    ['q/p/x.ts', '..', 'q/index.ts'],
    ['top.ts', './q/', 'q/index.ts'],
    ['top.ts', './q/p/..', 'q/index.ts'],
    ['top.ts', './q/p/.', 'q/p/index.ts'],
    ['top.ts', './q', 'q.ts'],
    ['top.ts', './q/p', 'q/p.ts'],
    ['top.ts', './q/only/', null],
  ];
  for (const [from, spec, want] of cases) {
    assert.equal(memory.resolve(from, spec).path, want, `memory: ${from} ${spec}`);
    const found = disk.resolve(path.join(root, from), spec).path;
    assert.equal(found && posix(path.relative(root, found)), want, `disk: ${from} ${spec}`);
  }
  assert.equal(createResolver({ fileMap: { '/index.ts': '', '/a.ts': '' } }).resolve('/a.ts', '.').path, '/index.ts');
});

test('inherited paths use the final baseUrl or their declaring directory', (t) => {
  const root = project(t, {
    'lib/base.json': '{"compilerOptions":{"paths":{"@/*":["src/*"]}}}',
    'child.json': '{"extends":"./lib/base.json","compilerOptions":{"baseUrl":"./app"}}',
    'plain.json': '{"extends":"./lib/base.json"}',
    'lib/src/a.ts': '',
    'app/src/a.ts': '',
  });
  for (const [config, dir] of [['child.json', 'app'], ['plain.json', 'lib']]) {
    const resolver = createResolver({ tsconfig: path.join(root, config) });
    assert.equal(resolver.resolve(path.join(root, 'main.ts'), '@/a').path, posix(path.join(root, dir, 'src/a.ts')));
  }
});

test('stateful external patterns match consecutive local imports without changing caller state', (t) => {
  const root = project(t, { 'a.ts': '', 'b.ts': '' });
  for (const external of [/^\.\//g, /^\.\//y]) {
    const resolver = createResolver({ external });
    for (const spec of ['./a', './b']) assert.equal(resolver.resolve(path.join(root, 'main.ts'), spec).external, true);
    assert.equal(external.lastIndex, 0);
  }
});

// Round 3 coverage ledger. M4 covers root config edits and M7 covers builtin precedence.
// #51–55 compare type/value, method/call, number/member and immediate/deferred reads.
// #56–59 check alias precedence, declaration remapping, absolute targets and parent edits.
// #60 checks both traversal orders against the same public names.
test('#51 type-only import equals keeps its binding without a runtime edge', () => {
  const source = 'import type T = require("./types");';
  const a = analyzeModule(source, { file: 'a.ts' });
  assert.equal(a.moduleFormat, 'esm');
  assert.equal(a.requires.length, 0);
  assert.equal(a.imports[0].kind, 'type');
  assert.equal(a.imports[0].bindings[0].local, 'T');
  const files = { 'a.ts': source, 'types.ts': 'export {}' };
  for (const includeTypeOnly of [true, false]) {
    const graph = buildDependencyGraph({ entry: 'a.ts', files, includeTypeOnly });
    assert.equal(graph.nodes.has('types.ts'), includeTypeOnly);
  }
  assert.equal(analyzeModule(source.replace('type ', ''), { file: 'a.ts' }).requires.length, 1);
});

test('#52 typeof preserves the type position of an import query', () => {
  const a = analyzeModule('let mod: typeof import("./dep");', { file: 'a.ts' });
  assert.equal(a.imports[0].kind, 'type');
  assert.equal(a.dynamicImports.length, 0);
  assert.equal(a.sideEffectStatus, 'pure');
  const graph = buildDependencyGraph({
    entry: 'a.ts', includeTypeOnly: false,
    files: { 'a.ts': 'let mod: typeof import("./dep");', 'dep.ts': '' },
  });
  assert.equal(graph.nodes.has('dep.ts'), false);
  assert.equal(analyzeModule('const x = typeof import("./dep");', { file: 'a.ts' }).dynamicImports.length, 1);
});

test('#53 import method names do not imply a dynamic dependency', () => {
  const a = analyzeModule('export const api = { import(x) { return x } }', { file: 'a.ts' });
  assert.equal(a.dynamicImports.length, 0);
  assert.equal(a.sideEffectStatus, 'pure');
  assert.equal(analyzeModule('const api = { x: import("./dep") }', { file: 'a.ts' }).dynamicImports.length, 1);
});

test('#54 numeric literals stop before member access', () => {
  for (const literal of ['1.', '1.5', '1e+2', '0xff', '1n']) {
    const status = (suffix: string) => analyzeModule('export const x = ' + literal + suffix, { file: 'a.ts' }).sideEffectStatus;
    assert.equal(status(''), 'pure', literal);
    assert.equal(status('.missing.value'), 'effectful', literal);
  }
});

test('#55 immediate reads before lexical initialization can throw', () => {
  const status = (source: string) => analyzeModule(source, { file: 'a.ts' }).sideEffectStatus;
  for (const kind of ['let', 'const']) {
    assert.equal(status(`export const x = y; ${kind} y = 1`), 'effectful');
    assert.equal(status(`${kind} y = 1; export const x = y`), 'pure');
    assert.equal(status(`export const x = () => y; ${kind} y = 1`), 'pure');
  }
  assert.equal(status('export const x = y; var y = 1'), 'pure');
  assert.equal(status('export const x = x'), 'effectful');
});

test('#56 paths take precedence over package imports', () => {
  const fileMap = { 'a.ts': '', 'dep.ts': '', 'other.ts': '', 'package.json': '{"imports":{"#dep":"./other.ts"}}' };
  const tsconfig = { baseUrl: '.', paths: { '#dep': ['./dep.ts'] } };
  assert.equal(createResolver({ fileMap, tsconfig }).resolve('a.ts', '#dep').path, 'dep.ts');
});

test('#57 package imports use declaration extension order', () => {
  const fileMap = { 'a.d.ts': '', 'dep.js': '', 'dep.d.ts': '', 'package.json': '{"imports":{"#dep":"./dep.js"}}' };
  assert.equal(createResolver({ fileMap }).resolve('a.d.ts', '#dep').path, 'dep.d.ts');
});

test('#58 absolute virtual paths targets ignore baseUrl', () => {
  const fileMap = { '/ws/a.ts': '', '/ws/lib/b.ts': '' };
  const tsconfig = { baseUrl: '/ws', paths: { '@/*': ['/ws/lib/*'] } };
  assert.equal(createResolver({ fileMap, tsconfig }).resolve('/ws/a.ts', '@/b').path, '/ws/lib/b.ts');
});

test('#59 inherited config updates match a fresh graph', (t) => {
  const root = project(t, {
    'tsconfig.json': '{"extends":"./base.json"}',
    'base.json': '{"compilerOptions":{"paths":{"@dep":["./b.ts"]}}}',
    'a.ts': 'import "@dep";', 'b.ts': '', 'c.ts': '',
  });
  const options = { entry: path.join(root, 'a.ts'), tsconfig: path.join(root, 'tsconfig.json') };
  const graph = buildDependencyGraph(options);
  assert.deepEqual(relative(root, graph.nodes.keys()), ['a.ts', 'b.ts']);
  const base = path.join(root, 'base.json');
  fs.writeFileSync(base, '{"compilerOptions":{"paths":{"@dep":["./c.ts"]}}}');
  graph.update(base);
  assert.deepEqual(relative(root, graph.nodes.keys()), ['a.ts', 'c.ts']);
  assert.deepEqual(relative(root, graph.nodes.keys()), relative(root, buildDependencyGraph(options).nodes.keys()));
});

test('#60 cyclic star exports retain names for both entry points', () => {
  for (const entry of [['u.ts', 'v.ts'], ['v.ts', 'u.ts']]) {
    const graph = buildDependencyGraph({ entries: entry, files: {
      'u.ts': 'export * from "./a";', 'v.ts': 'export * from "./b";',
      'a.ts': 'export const x = 1; export * from "./b";',
      'b.ts': 'export const y = 1; export * from "./a";',
    } });
    const { nodes } = graph.getSymbolGraph();
    for (const file of entry) assert.deepEqual(nodes.filter(n => n.file === file).map(n => n.name).sort(), ['x', 'y']);
  }
});

test('#20 type-only import equals selects require independently of the type edge', () => {
  const files = {
    'a.ts': 'import type T = require("p"); import type { U } from "p";',
    'node_modules/p/package.json': JSON.stringify({ exports: { import: './esm.d.ts', require: './cjs.d.ts' } }),
    'node_modules/p/esm.d.ts': '',
    'node_modules/p/cjs.d.ts': '',
  };
  const graph = buildDependencyGraph({ entry: 'a.ts', files, resolveNodeModules: true, includeRequires: false });
  assert.deepEqual(graph.getDependencies('a.ts'), ['node_modules/p/cjs.d.ts', 'node_modules/p/esm.d.ts']);
  assert.deepEqual(graph.getDependencies('a.ts', { includeTypeOnly: false }), []);
});

test('#21 bare package exports prefer declarations only for declaration importers', () => {
  const fileMap = {
    'a.d.ts': '', 'a.ts': '',
    'node_modules/p/package.json': '{"exports":"./index.js"}',
    'node_modules/p/index.js': '', 'node_modules/p/index.d.ts': '',
  };
  const resolver = createResolver({ fileMap, resolveNodeModules: true });
  assert.equal(resolver.resolve('a.d.ts', 'p').path, 'node_modules/p/index.d.ts');
  assert.equal(resolver.resolve('a.ts', 'p').path, 'node_modules/p/index.js');
});

test('#22 only immediate reads before class initialization trigger the TDZ', () => {
  const status = (source: string) => analyzeModule(source, { file: 'a.ts' }).sideEffectStatus;
  assert.notEqual(status('class C { static self = C }'), 'effectful');
  assert.equal(status('class A { static other = C } class C {}'), 'effectful');
  for (const declaration of ['class C {}', 'export class C {}', 'export default class C {}']) {
    assert.equal(status('export const x = C; ' + declaration), 'effectful', declaration);
    assert.equal(status(declaration + ' export const x = C;'), 'pure', declaration);
    assert.equal(status('export const x = () => C; ' + declaration), 'pure', declaration);
  }
});

// Round 5: resolution, incremental updates, binding identity and evaluation context.
test('#21 explicit paths targets prefer exact files and retain extension fallback', (t) => {
  const root = project(t, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { ui: ['./ui.jsx'], lib: ['./lib.js'], missing: ['./missing.js'], '@/*': ['./*'], 'jsx/*': ['./*.jsx'] } } }),
    'main.ts': '', 'ui.jsx': '', 'ui.tsx': '', 'lib.js': '', 'lib.ts': '', 'missing.ts': '',
  });
  const resolver = createResolver({ tsconfig: path.join(root, 'tsconfig.json') });
  for (const [spec, file] of [['ui', 'ui.jsx'], ['lib', 'lib.js'], ['missing', 'missing.ts'], ['@/ui.jsx', 'ui.tsx'], ['jsx/ui', 'ui.jsx']]) {
    assert.equal(resolver.resolve(path.join(root, 'main.ts'), spec).path, posix(path.join(root, file)));
  }
});

test('#29 a newly created project reference reloads paths on update', (t) => {
  const root = project(t, {
    'tsconfig.json': '{"files":[],"references":[{"path":"./app.json"}]}',
    'main.ts': 'import "@dep";', 'dep.ts': '',
  });
  const options = { entry: path.join(root, 'main.ts'), tsconfig: path.join(root, 'tsconfig.json') };
  const graph = buildDependencyGraph(options);
  assert.deepEqual(relative(root, graph.nodes.keys()), ['main.ts']);
  const config = path.join(root, 'app.json');
  fs.writeFileSync(config, '{"files":["main.ts"],"compilerOptions":{"paths":{"@dep":["./dep.ts"]}}}');
  graph.update(config);
  assert.deepEqual(relative(root, graph.nodes.keys()), ['dep.ts', 'main.ts']);
  assert.deepEqual(relative(root, graph.nodes.keys()), relative(root, buildDependencyGraph(options).nodes.keys()));
});

test('#30 star diamonds compare original local bindings across aliases', () => {
  for (const local of ['x', 'y']) {
    const graph = buildDependencyGraph({ entry: 'main.js', files: {
      'a.js': `const x=1, y=2; export {x as p, ${local} as q};`,
      'b.js': 'export {p as v} from "./a.js";',
      'c.js': 'export {q as v} from "./a.js";',
      'main.js': 'export * from "./b.js"; export * from "./c.js";',
    } });
    assert.deepEqual(graph.getSymbolGraph().nodes.filter(n => n.file === 'main.js').map(n => n.name), local === 'x' ? ['v'] : []);
  }
});

test('#31 class field import types disappear from runtime graphs', () => {
  const source = 'export class A { field: import("./b").T; }';
  const a = analyzeModule(source, { file: 'a.ts' });
  assert.equal(a.imports[0].kind, 'type');
  assert.equal(a.dynamicImports.length, 0);
  assert.notEqual(a.sideEffectStatus, 'effectful');
  for (const includeTypeOnly of [true, false]) {
    const graph = buildDependencyGraph({ entry: 'a.ts', files: { 'a.ts': source, 'b.ts': 'export type T = number;' }, includeTypeOnly });
    assert.equal(graph.nodes.has('b.ts'), includeTypeOnly);
  }
  assert.equal(analyzeModule('class A { static obj = { x: import("./b") } }', { file: 'a.ts' }).dynamicImports.length, 1);
});

test('#32 nested static initializers see enclosing classes but not later declarations', () => {
  const status = (name: string) => analyzeModule(`class A { static Inner = class B { static outer = ${name} } } class C {}`, { file: 'a.js' }).sideEffectStatus;
  assert.notEqual(status('A'), 'effectful');
  assert.equal(status('C'), 'effectful');
});

test('#33 deferred calls keep their dependency records without load-time effects', () => {
  for (const callee of ['import', 'require']) {
    const call = `${callee}("./lazy.js")`;
    for (const body of [call, `{ return ${call}; }`]) {
      const a = analyzeModule(`export const load = () => ${body};`, { file: 'a.js' });
      assert.deepEqual((callee === 'import' ? a.dynamicImports : a.requires).map(r => r.specifier), ['./lazy.js']);
      assert.equal(a.sideEffectStatus, 'pure', body);
    }
    const dynamic = analyzeModule(`export const load = name => ${callee}(name);`, { file: 'a.js' });
    assert.equal((callee === 'import' ? dynamic.dynamicImports : dynamic.requires)[0].isDynamic, true);
    assert.equal(dynamic.sideEffectStatus, 'pure');
    assert.equal(analyzeModule(`export const now = ${call};`, { file: 'a.js' }).sideEffectStatus, 'effectful');
  }
});

// Round 6
test('#24 package targets retain directory intent on disk', t => {
  for (const field of ['main', 'module', 'exports', 'imports']) {
    for (const target of ['./lib/', './lib/.', './lib/sub/..']) {
      const imports = field === 'imports';
      const root = project(t, {
        'node_modules/p/package.json': JSON.stringify({ [field]: imports ? { '#lib': target } : target }),
        'node_modules/p/lib.ts': '', 'node_modules/p/lib/index.ts': '',
      });
      const from = path.join(root, imports ? 'node_modules/p/a.ts' : 'a.ts');
      assert.equal(createResolver({ resolveNodeModules: true }).resolve(from, imports ? '#lib' : 'p').path,
        posix(path.join(root, 'node_modules/p/lib/index.ts')));
    }
  }
});

test('#25 dependencies ignore project aliases', () => {
  const resolver = createResolver({ fileMap: { 'shim.ts': '', 'node_modules/q/index.js': '' },
    tsconfig: { baseUrl: '.', paths: { q: ['./shim.ts'] } }, resolveNodeModules: true });
  assert.equal(resolver.resolve('a.ts', 'q').path, 'shim.ts');
  assert.equal(resolver.resolve('node_modules/p/a.js', 'q').path, 'node_modules/q/index.js');
});

test('#30 hot accepts distinguish static templates, expressions and callbacks', () => {
  const accept = (args: string) => analyzeModule('import.meta.hot.accept(' + args + ')', { file: 'a.js' }).importMeta.hmrAccept!;
  for (const arg of ['`./dep.js`, cb', '[`./dep.js`], cb']) {
    assert.deepEqual(accept(arg), { selfAccept: false, acceptedSpecifiers: ['./dep.js'] });
  }
  for (const arg of ['`./${name}`', 'dep', '(dep)', 'getDep()']) assert.equal(accept(arg).selfAccept, false);
  assert.equal(accept('(mod) => use(mod)').selfAccept, true);
  const graph = buildDependencyGraph({ entry: 'main.js', files: {
    'main.js': 'import "./dep.js"; import.meta.hot.accept(`./dep.js`, cb);', 'dep.js': 'export const v=1;',
  } });
  assert.equal(graph.computeHmrUpdate('main.js').type, 'full-reload');
  assert.equal(graph.computeHmrUpdate('dep.js').type, 'update');
});

test('#32 missing dependency manifests do not inherit parent sideEffects', () => {
  const resolver = createResolver({ fileMap: { 'package.json': '{"sideEffects":false}',
    'node_modules/@scope/package.json': '{"sideEffects":false}' } });
  for (const name of ['p/lib/a.js', '@scope/p/a.js', 'a.js']) assert.equal(resolver.resolveSideEffects('node_modules/' + name), true);
  assert.equal(resolver.resolveSideEffects('src/a.js'), false);
});

test('#33 adding an absent extends target reloads a referenced project', t => {
  const root = project(t, {
    'tsconfig.json': '{"files":[],"references":[{"path":"./app.json"}]}',
    'app.json': '{"extends":"./base","files":["main.ts"]}',
    'main.ts': 'import "@dep";', 'dep.ts': '',
  });
  const options = { entry: path.join(root, 'main.ts'), tsconfig: path.join(root, 'tsconfig.json') };
  const graph = buildDependencyGraph(options);
  assert.deepEqual(relative(root, graph.nodes.keys()), ['main.ts']);
  const config = path.join(root, 'base.json');
  fs.writeFileSync(config, '{"compilerOptions":{"paths":{"@dep":["./dep.ts"]}}}');
  graph.update(config);
  assert.deepEqual(relative(root, graph.nodes.keys()), ['dep.ts', 'main.ts']);
  assert.deepEqual(relative(root, graph.nodes.keys()), relative(root, buildDependencyGraph(options).nodes.keys()));
});

test('#34 star diamonds distinguish namespaces and follow imported aliases', () => {
  for (const same of [false, true]) {
    const graph = buildDependencyGraph({ entry: 'main.js', files: {
      'dep.js': 'export const y=1;',
      'a.js': same ? 'import {y as x} from "./dep.js"; export {x as p}; export {y as x} from "./dep.js";'
        : 'const x=1; export {x as p}; export * as x from "./dep.js";',
      'b.js': 'export {p as v} from "./a.js";',
      'c.js': 'export {x as v} from "./a.js";',
      'main.js': 'export * from "./b.js"; export * from "./c.js";',
    } });
    assert.deepEqual(graph.getSymbolGraph().nodes.filter(n => n.file === 'main.js').map(n => n.name), same ? ['v'] : []);
  }
});

test('#35 union annotation ends before the field initializer', () => {
  const a = analyzeModule('export class A { field!: string | import("./b").T; next = import("./c"); }', { file: 'a.ts' });
  assert.deepEqual(a.imports.map(i => [i.kind, i.specifier]), [['type', './b']]);
  assert.deepEqual(a.dynamicImports.map(i => i.specifier), ['./c']);
});

test('#36 instance field dependencies are deferred, static fields run immediately', () => {
  for (const modifier of ['', 'static ']) {
    const a = analyzeModule(`export class A { ${modifier}dep = import("./lazy.js"); }`, { file: 'a.js' });
    assert.deepEqual(a.dynamicImports.map(i => i.specifier), ['./lazy.js']);
    assert.equal(a.sideEffectStatus, modifier ? 'effectful' : 'pure');
  }
});

test('#37 spread starts an expression while property access does not', () => {
  const a = analyzeModule('export const x = {...require("./dep.cjs"), ...obj.require("./other")};', { file: 'a.js' });
  assert.deepEqual(a.requires.map(r => r.specifier), ['./dep.cjs']);
  const nested = analyzeModule('function load() { return { ...require("./nested.cjs") }; }', { file: 'a.js' });
  assert.deepEqual(nested.requires.map(r => r.specifier), ['./nested.cjs']);
});

test('#38 only exported import-equals exposes its binding', () => {
  for (const prefix of ['', 'export ']) {
    const a = analyzeModule(prefix + 'import api = require("./dep.cjs");', { file: 'a.ts' });
    assert.deepEqual(a.requires.map(r => r.specifier), ['./dep.cjs']);
    assert.deepEqual(a.exports.map(e => e.name), prefix ? ['api'] : []);
  }
});

test('R7 #21 bare files and package roots with a trailing slash', () => {
  const fileMap = { 'node_modules/p.mjs': '', 'node_modules/@s/p.cts': '',
    'node_modules/q/package.json': '{"main":"./lib/"}', 'node_modules/q/lib.js': '', 'node_modules/q/lib/index.js': '' };
  const resolver = createResolver({ fileMap, resolveNodeModules: true });
  for (const [spec, file] of [['p', 'p.mjs'], ['@s/p', '@s/p.cts'], ['q/', 'q/lib/index.js']]) {
    assert.equal(resolver.resolve('main.js', spec).path, 'node_modules/' + file);
  }
});

test('R7 #25 only complete literal arrays accept dependencies', () => {
  const accepted = (arg: string) => analyzeModule('import.meta.hot.accept(' + arg + ', cb)', { file: 'a.js' }).importMeta.hmrAccept!.acceptedSpecifiers;
  assert.deepEqual(accepted('["./a.js",] /* ok */'), ['./a.js']);
  for (const suffix of ['.slice(1)', '[0]', '+ rest']) assert.deepEqual(accepted('["./a.js"] /* gap */ ' + suffix), []);
  assert.deepEqual(accepted('["./a.js", expr]'), []);
});

test('R7 #26 adding a missing package exports target reloads a referenced project', t => {
  const root = project(t, {
    'tsconfig.json': '{"files":[],"references":[{"path":"./app.json"}]}',
    'app.json': '{"extends":"cfg","files":["main.ts"]}',
    'node_modules/cfg/package.json': '{"exports":"./base.json"}',
    'main.ts': 'import "@dep";', 'dep.ts': '',
  });
  const options = { entry: path.join(root, 'main.ts'), tsconfig: path.join(root, 'tsconfig.json') };
  const graph = buildDependencyGraph(options);
  assert.deepEqual(relative(root, graph.nodes.keys()), ['main.ts']);
  const config = path.join(root, 'node_modules/cfg/base.json');
  fs.writeFileSync(config, '{"compilerOptions":{"paths":{"@dep":["../../dep.ts"]}}}');
  graph.update(config);
  assert.deepEqual(relative(root, graph.nodes.keys()), ['dep.ts', 'main.ts']);
  assert.deepEqual(relative(root, graph.nodes.keys()), relative(root, buildDependencyGraph(options).nodes.keys()));
});

test('R7 #27 cyclic aliases reach the same local through a different export', () => {
  const graph = buildDependencyGraph({ entry: 'main.js', files: {
    'a.js': 'import {v} from "./b.js"; const q=1; export {q as z,v};',
    'b.js': 'export {z as v} from "./a.js";',
    'main.js': 'export * from "./a.js"; export * from "./b.js";',
  } });
  assert.deepEqual(graph.getSymbolGraph().nodes.filter(n => n.file === 'main.js').map(n => n.name).sort(), ['v', 'z']);
});

test('R7 #28 generic field initializers and nested type literals', () => {
  const a = analyzeModule('export class A { dep:Promise<unknown>=import("./lazy"); field!: {x:{y:string | import("./types").T}}; }', { file: 'a.ts' });
  assert.deepEqual(a.dynamicImports.map(i => i.specifier), ['./lazy']);
  assert.deepEqual(a.imports.map(i => [i.kind, i.specifier]), [['type', './types']]);
});

test('R7 #29 a typed static method ends before the instance initializer', () => {
  const a = analyzeModule('export class A {static m():void {} dep=import("./lazy");}', { file: 'a.ts' });
  assert.equal(a.sideEffectStatus, 'pure');
  assert.deepEqual(a.dynamicImports.map(i => i.specifier), ['./lazy']);
});

test('R7 #30 exported namespace aliases introduce named exports', () => {
  const a = analyzeModule('import * as Base from "./base"; export import Severity=Base.Severity;', { file: 'a.ts' });
  assert.deepEqual(a.exports.map(e => e.name), ['Severity']);
  assert.deepEqual(a.requires, []);
});

test('virtual config updates validate the whole overlay before changing the graph', () => {
  const c = '/v/tsconfig.json';
  const config = (name: string) => JSON.stringify({ compilerOptions: { paths: { '@x': ['./' + name + '.ts'] } } });
  const graph = buildDependencyGraph({ entry: '/v/main.ts', tsconfig: c, files: {
    [c]: config('x'), '/v/main.ts': 'import "@x";', '/v/x.ts': '', '/v/y.ts': '',
  } });
  assert.throws(() => graph.update(c, { files: { [c]: '{', '/v/x.ts': null } }), /tsconfig/);
  assert.equal(graph.fileMap[c], config('x'));
  assert.equal(graph.fileMap['/v/x.ts'], '');
  assert.deepEqual(graph.getDependents('/v/x.ts'), ['/v/main.ts']);
  graph.update(c, { files: { [c]: config('y') } });
  assert.deepEqual(graph.getDependents('/v/y.ts'), ['/v/main.ts']);
  // Resolved absolute tsconfig path (e.g. D:\v\tsconfig.json on Windows) maps to root-relative virtual config keys.
  assert.equal(createResolver({ tsconfig: path.resolve(c), fileMap: { [c]: config('y'), '/v/main.ts': 'import "@x";', '/v/y.ts': '' } }).resolve('/v/main.ts', '@x').path, '/v/y.ts');
});

test('virtual paths return relative keys and track relative config dependencies', () => {
  const tsconfig = 'v/tsconfig.json';
  const files = { [tsconfig]: '{"compilerOptions":{"paths":{"@x":["./x.ts"]}}}', 'v/x.ts': '', 'v/main.ts': 'import "@x";' };
  assert.equal(createResolver({ tsconfig, fileMap: files }).resolve('v/main.ts', '@x').path, 'v/x.ts');
  const graph = buildDependencyGraph({ entry: 'v/main.ts', tsconfig, files: {
    ...files, [tsconfig]: '{"extends":"./base.json"}', 'v/base.json': files[tsconfig], 'v/y.ts': '',
  } });
  const base = path.resolve('v/base.json');
  graph.update(base, { files: { [base]: files[tsconfig].replace('x.ts', 'y.ts') } });
  assert.deepEqual(graph.getDependents('v/y.ts'), ['v/main.ts']);
  assert.equal(graph.fileMap['v/base.json'], files[tsconfig].replace('x.ts', 'y.ts'));
  graph.update('v/y.ts', { files: { 'v/y.ts': null } });
  assert.deepEqual(graph.getDependents('v/y.ts'), ['v/main.ts']);
});

test('absolute updates restore a deleted relative virtual entry and its dependencies', () => {
  const entry = 'v/main.ts';
  const abs = path.resolve(entry);
  const source = 'import "./dep";';
  const graph = buildDependencyGraph({ entry, files: { [entry]: source, 'v/dep.ts': 'export {};' } });
  graph.update(abs, { files: { [abs]: null } });
  assert.equal(graph.nodes.size, 0);
  graph.update(abs, { files: { [abs]: source } });
  assert.deepEqual([...graph.nodes.keys()].sort(), ['v/dep.ts', entry]);
});

for (const ref of ['./app.json', './app']) {
  test('virtual project reference ' + ref + ' resolves on build and after creation', () => {
    const config = ref === './app' ? 'v/app/tsconfig.json' : 'v/app.json';
    const dir = path.posix.dirname(config);
    const entry = dir + '/main.ts';
    const dep = dir + '/dep.ts';
    const tsconfig = 'v/tsconfig.json';
    const files = {
      [tsconfig]: JSON.stringify({ files: [], references: [{ path: ref }] }),
      [entry]: 'import "@dep";',
      [dep]: 'export {};',
    };
    const child = JSON.stringify({ files: ['main.ts'], compilerOptions: { paths: { '@dep': ['./dep.ts'] } } });
    const graph = buildDependencyGraph({ entry, tsconfig, files });
    assert.ok(!graph.nodes.has(dep));
    graph.update(config, { files: { [config]: child } });
    assert.ok(graph.nodes.has(dep));
    assert.ok(buildDependencyGraph({ entry, tsconfig, files: { ...files, [config]: child } }).nodes.has(dep));
  });
}
