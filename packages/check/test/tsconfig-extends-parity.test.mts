import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import * as check from '../dist/tsconfig-extends.mjs'
import vite from '../../vite/dist/tsconfig-extends.cjs'
import analyzer from '../../analyzer/dist/tsconfig-extends.cjs'

const root = resolve('node_modules/@scope/cfg')
const exportsCases: [string, unknown, string, string | null][] = [
  ['require over import', { import: './esm.json', require: './cjs.json' }, '.', './cjs.json'],
  ['import only', { import: './esm.json' }, '.', null],
  ['types first', { types: './types.json', require: './cjs.json', default: './default.json' }, '.', './types.json'],
  ['manifest order', { default: './d.json', node: './n.json', require: './r.json' }, '.', './d.json'],
  ['array fallback', [{ import: './e.json' }, '../bad', { node: './n.json' }], '.', './n.json'],
  ['array block', [null, './later.json'], '.', null],
  ['conditional block', { require: null, default: './later.json' }, '.', null],
  ['exact block', { './base': null, './*': './*.json' }, './base', null],
  ['exact match', { './*': './*.json', './base': './exact.json' }, './base', './exact.json'],
  ['prefix wins', { './*base': './short.json', './cfg/*': { require: './*.json' } }, './cfg/base', './base.json'],
  ['suffix wins', { './*': './short.json', './*.json': './configs/*' }, './base.json', './configs/base'],
  ['unmatched', { './other': './other.json' }, './base', null],
  ['root only', './root.json', './base', null],
  ['traversal', './../outside.json', '.', null],
  ['unsafe capture', { './*': './*.json' }, './../outside', null],
  ['control byte', './bad\0.json', '.', null],
  ['nested dependency', './node_modules/foo.json', '.', null],
]
const candidateCases: [string, object, string, string[]][] = [
  ['extensionless field', { tsconfig: './strict', main: 'index.js' }, '.', ['strict.json', 'strict', 'tsconfig.json']],
  ['JSON main last', { main: './legacy.json' }, '.', ['tsconfig.json', 'legacy.json']],
  ['JSON field', { tsconfig: './strict.json' }, '.', ['strict.json', 'tsconfig.json']],
  ['subpath', {}, './cfg/base', ['cfg/base.json', 'cfg/base', 'cfg/base/tsconfig.json']],
  ['bare subpath', {}, 'cfg/base', ['cfg/base.json', 'cfg/base', 'cfg/base/tsconfig.json']],
  ['JSON subpath', {}, './base.json', ['base.json', 'base.json/tsconfig.json']],
  ['export with extension', { exports: { './base.json': './actual.json' } }, './base', ['actual.json']],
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
    test(name + ' exports ' + label, () => assert.equal(api.resolveConfigExport(field, subpath), expected))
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
