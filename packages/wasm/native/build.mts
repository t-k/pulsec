import { hasLinker, linker } from './toolchain.mts'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'

process.chdir(import.meta.dirname)
const llvm = '/opt/homebrew/opt/llvm@22/bin/clang'
const clang = process.env.CLANG || (existsSync(llvm) ? llvm : 'clang')
const core = '../../../native/compiler'
const file = '../dist/pulsec.wasm'
mkdirSync('../dist', { recursive: true })
const reuse = existsSync(file) && (process.argv.includes('--if-missing') ||
  (!hasLinker && (process.argv.includes('--prepack') || process.env.PULSEC_WASM_SKIP_IF_MISSING_TOOLCHAIN === '1')))
if (!reuse) {
  if (!hasLinker) throw Error('wasm-ld unavailable. Install LLVM lld or set WASM_LD.')
  // A cached JSX key buffer would alias the next call's arena.
  const strip = readFileSync(core + '/fast-strip.c', 'utf8')
  let local = strip.replace('static _Thread_local fs_lower_buf_t jsx_key_scratch', 'fs_lower_buf_t jsx_key_scratch')
  if (strip === local) throw Error('Review fast-strip scratch buffer lifetime')
  // Record the first top-level declaration, including empty type exports that
  // have no analyzer binding. Exclude dynamic import and import.meta expressions.
  for (const [anchor, offset] of [
    ['if (p->depth == 0 && p->tok.kw == KW_EXPORT) {', 'p->tok.start'],
    ["if (tok_is_punc(p, '(') || tok_is_punc(p, '.')) {", 'imp_start'],
  ]) {
    if (local.split(anchor).length !== 2) throw Error('Review fast-strip module detection')
    const record = `if (wasm_module_start > ${offset}) wasm_module_start = ${offset};`
    local = local.replace(anchor, offset === 'imp_start'
      ? `if (!tok_is_punc(p, '(') && !tok_is_punc(p, '.')) { ${record} }
${anchor}`
      : anchor + record)
  }
  local = 'extern unsigned int wasm_module_start;\n' + local
  execFileSync(clang, [
    '--target=wasm32-unknown-unknown', '-std=c11', '-Oz', '-flto', '-ffreestanding', '-fno-builtin',
    '-nostdlib', '-Iinclude', '-I'+core, '-I../../../native/runtime', ...(linker === 'wasm-ld' ? [] : ['-fuse-ld='+linker]),
    '-Wl,--no-entry,--stack-first,--strip-all,--export-memory,--max-memory=536870912,-z,stack-size=4194304',
    ...['module_start','alloc','reset','length','strip','dts','analyze','minify'].map(name => '-Wl,--export=wasm_'+name),
    'wasm_libc.c','wasm_exports.c', ...['dts','minifier','analyzer'].map(name => core+'/'+name+'.c'),
    '-x','c','-', '-o',file
  ], {input:local,stdio:['pipe','inherit','inherit']})
}
const bytes = readFileSync(file)
console.log(bytes.length, 'bytes, gzip', gzipSync(bytes).length)

const js = stripTypeScriptTypes(readFileSync('../src/index.mts', 'utf8'))
writeFileSync('../dist/index.mjs', js)
writeFileSync('../dist/index.cjs', js.replace('export async function init', 'exports.init = async function init')
  .replace('import.meta.url', "require('node:url').pathToFileURL(__filename)"))
const acornEntry = fileURLToPath(import.meta.resolve('acorn'))
const acornLicense = readFileSync(new URL('../LICENSE', pathToFileURL(acornEntry)), 'utf8').trim()
const acornSrc = readFileSync(acornEntry, 'utf8')
writeFileSync('../dist/acorn.mjs', `/*\n * Bundled from acorn (MIT License)\n *\n${acornLicense.split('\n').map(l => ' * ' + l).join('\n')}\n */\n` + acornSrc)
