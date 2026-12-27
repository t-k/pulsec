import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import * as check from '../dist/tsconfig-extends.mjs'
import vite from '../../vite/dist/tsconfig-extends.cjs'
import analyzer from '../../analyzer/dist/tsconfig-extends.cjs'

const root = resolve('node_modules/@scope/cfg')
const exportsCases: [string, unknown, string, string[]][] = [
  ['unselected range', { '.': './base.json', './other': { 'types@>=7.1\n<8': './alt.json' } }, '.', ['./base.json']],
  ['unsupported fallback', { 'types@>=7.1\u3000<8': './preferred.json', require: './base.json' }, '.', ['./base.json']],
  ['require over import', { import: './esm.json', require: './cjs.json' }, '.', ['./cjs.json']],
  ['import only', { import: './esm.json' }, '.', []],
  ['declaration substitution', { types: './index.d.ts', require: './base.json' }, '.', ['./index.json', './base.json']],
  ['versioned types', { 'types@>=5.0': './preferred.json', require: './base.json' }, '.', ['./preferred.json', './base.json']],
  ['types first', { types: './types.json', require: './cjs.json', default: './default.json' }, '.', ['./types.json', './cjs.json', './default.json']],
  ['manifest order', { default: './d.json', node: './n.json', require: './r.json' }, '.', ['./d.json', './n.json', './r.json']],
  ['array fallback', [{ import: './e.json' }, '../bad', { node: './n.json' }], '.', ['./n.json']],
  ['nested stop', { types: ['./first.json', null], require: './later.json' }, '.', ['./first.json']],
  ['array block', [null, './later.json'], '.', []],
  ['conditional block', { require: null, default: './later.json' }, '.', []],
  ['exact block', { './base': null, './*': './*.json' }, './base', []],
  ['exact match', { './*': './*.json', './base': './exact.json' }, './base', ['./exact.json']],
  ['empty trailing capture', { './preset*': './preferred*.json', './*': './base.json' }, './preset', ['./preferred.json']],
  ['empty directory capture', { './preset*': { types: './configs/*/tsconfig.json', require: './base.json' }, './*': './configs/tsconfig.json' }, './preset', ['./configs/tsconfig.json', './base.json']],
  ['directory first', { './preset/': './legacy/', './preset*': './configs*' }, './preset/tsconfig.json', ['./configs/tsconfig.json']],
  ['wildcard first', { './preset*': './configs*', './preset/': './legacy/' }, './preset/tsconfig.json', ['./configs/tsconfig.json']],
  ['suffix over directory', { './preset/': './legacy/', './preset*.json': './configs*.json' }, './preset/tsconfig.json', ['./configs/tsconfig.json']],
  ['directory repeated slash', { './preset/': { types: './configs//', require: './legacy/' } }, './preset/tsconfig.json', ['./configs/tsconfig.json', './legacy/tsconfig.json']],
  ['exact repeated slash', { './preset': { types: './configs//tsconfig.json', require: './base.json' } }, './preset', ['./configs/tsconfig.json', './base.json']],
  ['generated dot', { './preset*': './configs/.*/tsconfig.json' }, './preset', ['./configs/tsconfig.json']],
  ['static dot', { './preset*': { types: './configs/./*.json', require: './base.json' } }, './presetX', ['./base.json']],
  ['trailing slash', './configs//tsconfig.json/', '.', ['./configs/tsconfig.json']],
  ['generated traversal', { './preset*': './configs/..*/tsconfig.json' }, './preset', ['./tsconfig.json']],
  ['generated dependency', { './preset*': './node_modules*/a.json' }, './preset', []],
  ['static parent', './configs/../a.json', '.', []],
  ['mapped trailing slash', './configs/base.d.ts/', '.', ['./configs/base.json']],
  ['parent capture', { './preset*json': './configs/x*/a.json' }, './preset..json', []],
  ['directory prefix', { './*': './base.json', './preset/': './configs/' }, './preset/tsconfig.json', ['./configs/tsconfig.json']],
  ['conditional directory prefix', { './preset/': { types: ['./configs/', null], require: './other/' } }, './preset/sub/a.json', ['./configs/sub/a.json']],
  ['longer wildcard', { './preset/': './configs/', './preset/sub/*': './other/*' }, './preset/sub/a.json', ['./other/a.json']],
  ['prefix wins', { './*base': './short.json', './cfg/*': { require: './*.json' } }, './cfg/base', ['./base.json']],
  ['suffix wins', { './*': './short.json', './*.json': './configs/*.json' }, './base.json', ['./configs/base.json']],
  ['unmatched', { './other': './other.json' }, './base', []],
  ['root only', './root.json', './base', []],
  ['traversal', './../outside.json', '.', []],
  ['unsafe capture', { './*': './*.json' }, './../outside', []],
  ['control byte', './bad\0.json', '.', []],
  ['nested dependency', './node_modules/foo.json', '.', []],
]
const candidateCases: [string, object, string, string[]][] = [
  ['extensionless field', { tsconfig: './strict', main: 'index.js' }, '.', ['strict.json', 'strict', 'strict/tsconfig.json', 'tsconfig.json']],
  ['JSON main last', { main: './legacy.json' }, '.', ['tsconfig.json', 'legacy.json', 'legacy.json.json']],
  ['JSON field', { tsconfig: './strict.json' }, '.', ['strict.json', 'strict.json.json', 'strict.json/tsconfig.json', 'tsconfig.json']],
  ['subpath', {}, './cfg/base', ['cfg/base.json', 'cfg/base', 'cfg/base/tsconfig.json']],
  ['bare subpath', {}, 'cfg/base', ['cfg/base.json', 'cfg/base', 'cfg/base/tsconfig.json']],
  ['JSON subpath', {}, './base.json', ['base.json', 'base.json.json', 'base.json/tsconfig.json']],
  ['export with extension', { exports: { './base.json': './actual.json' } }, './base', []],
  ['directory without extension', { exports: { './preset/': './configs/' } }, './preset/tsconfig', []],
  ['blocked extension retry', { exports: { './base': null, './base.json': './actual.json' } }, './base', []],
  ['missing target', { exports: './missing.json', tsconfig: './strict', main: './main.json' }, '.', ['missing.json']],
  ['unmatched exports', { exports: {}, tsconfig: './strict' }, '.', []],
  ['unsafe field', { tsconfig: '../outside.json' }, '.', ['tsconfig.json']],
  ['unsafe subpath', {}, '../outside.json', []],
]

for (const [name, api] of Object.entries({ check, vite, analyzer })) {
  test(name + ' splits package specifiers', () => {
    for (const pkg of ['cfg', '@scope/cfg']) {
      assert.deepEqual(api.splitPackageSpecifier(pkg), { name: pkg, subpath: '.' })
      assert.deepEqual(api.splitPackageSpecifier(pkg + '/base'), { name: pkg, subpath: './base' })
    }
    for (const bad of ['@scope', '@/cfg', 'cfg/', 'cfg//base', '../outside.json', 'cfg/../base', 'cfg/..\\bad', 'cfg/a\nb']) {
      assert.equal(api.splitPackageSpecifier(bad), null, bad)
    }
  })
  for (const [label, field, subpath, expected] of exportsCases) {
    test(name + ' exports ' + label, () => assert.deepEqual(api === check ? check.resolveConfigExport(field, subpath, '6.0.3') : api.resolveConfigExport(field, subpath), expected))
  }
  for (const [label, manifest, subpath, expected] of candidateCases) {
    test(name + ' candidates ' + label, () => {
      assert.deepEqual(api.packageTsconfigCandidates(root, manifest, subpath), expected.map(file => resolve(root, file)))
    })
  }
}

test('analyzer reloads a virtual package config when a higher-priority candidate appears', async () => {
  const { default: resolver } = await import('../../analyzer/dist/resolver.cjs')
  const virtual = (...parts: string[]) => resolve(...parts).replaceAll('\\', '/')
  const tsconfig = virtual('virtual/tsconfig.json')
  const pkg = resolve('virtual/node_modules/@scope/cfg')
  const fileMap: Record<string, string | Uint8Array> = {
    [tsconfig]: '{"extends":"@scope/cfg"}',
    [virtual(pkg, 'package.json')]: Buffer.from('{"tsconfig":"./strict"}'),
    [virtual(pkg, 'strict')]: '{"compilerOptions":{"baseUrl":"./old"}}',
  }
  const instance = resolver.createResolver({ tsconfig, fileMap })
  assert.equal(instance.tsconfig.baseUrl, resolve(pkg, 'old'))
  const preferred = virtual(pkg, 'strict.json')
  assert.ok(instance.configFiles.has(preferred))
  fileMap[preferred] = '{"compilerOptions":{"baseUrl":"./new"}}'
  instance.reloadTsconfig()
  assert.equal(instance.tsconfig.baseUrl, resolve(pkg, 'new'))
})

test('unsupported version ranges retain fallback candidates', () => {
  for (const range of ['>=oops', '>=5 || invalid', '>=5 invalid', '06.0']) {
    const field = { '.': { ['types@' + range]: './new.json', require: './base.json' } }
    assert.deepEqual(check.packageTsconfigCandidates(root, { exports: field }, '.'), [resolve(root, 'base.json')], range)
  }
})

const parityCases: [string, string, string?][] = [
  ['types', './missing.json', 'missing.json'],
  ['types', './index.d.ts', 'index.json'],
  ['types', './index.js', 'index.json'],
  ['types', './index.ts', 'index.json'],
  ['types', './index'],
]
for (const ext of ['d.mts', 'd.cts', 'mjs', 'cjs', 'jsx', 'tsx', 'mts', 'cts']) {
  parityCases.push(['types', './index.' + ext])
}
for (const range of ['>=5.0', '>=6.0.1', '>=5.0 <8.0', '*', '=6.0', '<5 || >6.0.2', '<=6.0', '^6.0.1', '~6.0', '6.x', '5 - 6', '=6.0.3', '>=5.0\n<8', '\u00a0<8', '>=5\u3000<8', '>=5\u00a0<8', '<2147483648', '<4294967296', '<8.2147483648', '<8.0.2147483648', '', '>=5 ||']) {
  parityCases.push(['types@' + range, './preferred.json', 'preferred.json'])
}
for (const range of ['>=7.1', '<6.0.3', '>6.0', '<=6.0.2', '>=5 <6', '=6.0.4']) {
  parityCases.push(['types@' + range, './preferred.json'])
}
for (const [condition, target, candidate] of parityCases) {
  test(condition + ' target ' + target + ' agrees with TypeScript config parsing', async () => {
    const { default: ts } = await import('typescript')
    const field = { [condition]: target, require: './base.json' }
    const config = resolve('tsconfig.json')
    const base = resolve(root, 'base.json')
    const preferred = resolve(root, 'preferred.json')
    const files = new Map([
      [resolve(root, 'index.d.ts'), 'export declare const x: number;'],
      [resolve(root, 'index'), '{"compilerOptions":{"strict":false}}'],
      [resolve(root, 'index.json'), '{"compilerOptions":{"strict":false}}'],
      [preferred, '{"compilerOptions":{"strict":false}}'],
      [resolve(root, 'package.json'), JSON.stringify({ exports: field })],
      [base, '{"compilerOptions":{"strict":true}}'],
    ])
    const parsed = ts.parseJsonConfigFileContent({ extends: '@scope/cfg', files: ['main.ts'] }, {
      useCaseSensitiveFileNames: true, readDirectory: () => [],
      fileExists: file => files.has(resolve(file)), readFile: file => files.get(resolve(file)),
    }, resolve('.'), {}, config)
    assert.deepEqual(parsed.errors, [])
    const expected = candidate ? [resolve(root, candidate), base] : [base]
    assert.equal(parsed.options.strict, expected.find(file => files.has(file)) === base)
    for (const api of [check, vite, analyzer]) {
      assert.deepEqual(api === check ? check.packageTsconfigCandidates(root, { exports: field }, '.', ts.version) : api.packageTsconfigCandidates(root, { exports: field }, '.'), expected)
    }
    const { default: resolver } = await import('../../analyzer/dist/resolver.cjs')
    const fileMap = Object.fromEntries([...files, [config, '{"extends":"@scope/cfg"}']].map(([k, v]) => [k.replaceAll('\\', '/'), v]))
    const instance = resolver.createResolver({ tsconfig: config, fileMap })
    for (const file of expected) {
      assert.ok(instance.configFiles.has(file.replaceAll('\\', '/')))
      if (files.has(file)) break
    }
  })
}

test('check skips inactive branches', () => {
  const candidates = (condition: string, version?: string) => check.packageTsconfigCandidates(root, {
    exports: { require: './base.json', import: { [condition]: './other.json' } },
  }, '.', version)
  assert.deepEqual(candidates('types@>=7.1'), [resolve(root, 'base.json')])
  assert.deepEqual(candidates('types@>=7.1 || invalid', '7.1.2'), [resolve(root, 'base.json')])
  assert.deepEqual(candidates('types@>=7.1', '7.1.2'), [resolve(root, 'base.json')])
})

test('check follows TypeScript 7.1.2 range separators and unsigned integer bounds', () => {
  const candidates = (range: string) => check.resolveConfigExport({
    ['types@' + range]: './preferred.json', require: './base.json',
  }, '.', '7.1.2')
  for (const range of ['>=7.1\u3000<8', '>=7.1\u00a0<8', '<4294967296']) {
    assert.deepEqual(candidates(range), ['./base.json'], range)
  }
  for (const range of ['>=5.0\n<8', '\u00a0<8', '>=6\t<2147483647', '<2147483648', '<4294967295', '<8.2147483648', '<8.0.2147483648']) {
    assert.deepEqual(candidates(range), ['./preferred.json', './base.json'], range)
  }
})

for (const [label, key, target, request, candidate, unsupported = false] of [
  ['trailing slash', './preset', './configs//tsconfig.json/', 'preset', 'configs/tsconfig.json'],
  ['trailing dot', './preset*', './configs/tsconfig.json/.*', 'preset', 'configs/tsconfig.json'],
  ['generated parent', './preset*', './configs/..*/strict.json', 'preset', 'strict.json'],
  ['package escape', './preset*', './..*/strict.json', 'preset', '../strict.json', true],
  ['generated dependency', './preset*', './node_modules*/strict.json', 'preset', 'node_modules/strict.json', true],
  ['dependency capture', './preset*json', './configs/x*/a.json', 'presetNODE_MODULESjson', 'configs/xNODE_MODULES/a.json', true],
  ['uppercase target', './preset', './NODE_MODULES/a.json', 'preset', 'NODE_MODULES/a.json', true],
  ['dot capture', './preset*json', './configs/*/tsconfig.json', 'preset.json', null, true],
  ['no JSON retry', './base.json', './actual.json', 'base', null],
] as const) {
  test(label + ' agrees with TypeScript 6 extends lookup', async () => {
    const { default: ts } = await import('typescript')
    const manifest = { exports: { [key]: target } }
    const files = new Map([[resolve(root, 'package.json'), JSON.stringify(manifest)]])
    for (const file of ['configs/tsconfig.json', 'strict.json', 'actual.json', '../strict.json', 'node_modules/strict.json', 'configs/xNODE_MODULES/a.json', 'NODE_MODULES/a.json']) {
      files.set(resolve(root, file), JSON.stringify({ compilerOptions: { strictNullChecks: file === candidate } }))
    }
    const parsed = ts.parseJsonConfigFileContent({ extends: '@scope/cfg/' + request, files: ['main.ts'] }, {
      useCaseSensitiveFileNames: true, readDirectory: () => [],
      fileExists: file => files.has(resolve(file)), readFile: file => files.get(resolve(file)),
    }, resolve('.'), {}, resolve('tsconfig.json'))
    assert.deepEqual(parsed.errors.map(error => error.code), candidate ? [] : [6053])
    assert.equal(parsed.options.strictNullChecks, candidate ? true : undefined)
    for (const api of [check, vite, analyzer]) {
      let rejected = false
      const paths = api.packageTsconfigCandidates(root, manifest, request, ts.version, () => { rejected = true })
      assert.deepEqual(paths, candidate && !unsupported ? [resolve(root, candidate)] : [])
      assert.equal(rejected, unsupported)
    }
  })
}

for (const [name, api] of Object.entries({ check, vite, analyzer })) {
  test(name + ' handles trailing slash by compiler minor version', () => {
    for (const version of ['6.0.3', '7.0.2', '7.1.2', undefined]) {
      let rejected = false
      const files = api.resolveConfigExport(['./base.json/', './fallback.json'], '.', version, () => { rejected = true })
      assert.deepEqual(files, version === '7.1.2' ? ['./fallback.json'] : ['./base.json', './fallback.json'])
      assert.equal(rejected, version === undefined)
    }
  })
  test(name + ' declines untracked typesVersions', () => {
    let rejected = false
    api.packageTsconfigCandidates(root, { typesVersions: { '*': { base: ['versioned/base.json'] } } }, 'base', '7.1.2', () => { rejected = true })
    assert.ok(rejected)
  })
}

for (const ext of ['js', 'ts', 'd.ts']) {
  for (const field of [false, true]) {
    test('TS6 prefers JSON substitution for ' + (field ? 'field ' : 'subpath ') + ext, async () => {
      const { default: ts } = await import('typescript')
      const file = 'base.' + ext
      const manifest = field ? { tsconfig: './' + file } : {}
      const files = new Map([
        [resolve(root, 'package.json'), JSON.stringify(manifest)],
        [resolve(root, 'base.json'), '{"compilerOptions":{"strict":true}}'],
        [resolve(root, file + '.json'), '{}'],
        [resolve(root, file), '{}'],
      ])
      const parsed = ts.parseJsonConfigFileContent({ extends: field ? '@scope/cfg' : '@scope/cfg/' + file, files: ['main.ts'] }, {
        useCaseSensitiveFileNames: true, readDirectory: () => [],
        fileExists: path => files.has(resolve(path)), readFile: path => files.get(resolve(path)),
      }, resolve('.'), {}, resolve('tsconfig.json'))
      assert.deepEqual(parsed.errors, [])
      assert.equal(parsed.options.strict, true)
      for (const api of [check, vite, analyzer]) {
        assert.equal(api.packageTsconfigCandidates(root, manifest, field ? '.' : file, ts.version)[0], resolve(root, 'base.json'))
      }
    })
  }
}

for (const [name, api] of Object.entries({ check, vite, analyzer })) {
  test(name + ' reports filtered package paths', () => {
    for (const path of ['./a/../b.js', './a//b.js', './a%2eb.json', './a%2Fb.json', './a%5cb.json', './a:b.json', './a\\b.json']) {
      for (const manifest of [{ tsconfig: path }, { main: path }, ...path.includes('//') ? [] : [{ exports: { types: path, require: './base.json' } }]]) {
        let rejected = false
        api.packageTsconfigCandidates(root, manifest, '.', '7.1.2', () => { rejected = true })
        assert.ok(rejected, JSON.stringify(manifest))
      }
    }
  })
}
