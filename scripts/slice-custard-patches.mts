import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { simdSource } from './native-simd-source.mts';

const root = resolve(process.argv[2] || process.cwd());
const outDir = resolve(process.argv[3] || resolve(root, 'build/pequiv-gen'));
mkdirSync(outDir, { recursive: true });

const origPath = resolve(root, 'native/compiler/generated/Custard.c');
const patchedPath = simdSource(root, 'native/compiler/generated/Custard.c', outDir, false);
if (!patchedPath.endsWith('Custard.simd.c')) {
  console.error('simdSource failed to generate Custard.simd.c:', patchedPath);
  process.exit(1);
}

const seeds = [
  'TmtGrammar_identifier_start',
  'TmtGrammar_identifier_continue',
  'TmtPulseParser_word',
  'TmtPulseParser_same_bytes',
  'TmtPulseMemory_clear_marks',
  'TmtPulseScan_scan_class',
  'TmtPulseParser_line_comment',
  'TmtPulseParser_block_comment',
  'TmtPulseParser_string_end',
  'TmtPulseParser_trivia_from',
  'TmtPulseParser_name_seen',
  'TmtPulseParser_template_body',
  'TmtPulseParser_parse_attempt',
];

const originals = new Map<string, string>();

function sliceCustard(filePath, includeSimdHeader, renamePrefix) {
  const src = readFileSync(filePath, 'utf8');
  const lines = src.split('\n');
  const defs = [];
  let i = 0;
  while (i < lines.length) {
    const m = lines[i].match(
      /^(?:static\s+)?(?:__attribute__\(\([^)]*\)\)\s+)?(?:[A-Za-z_][A-Za-z0-9_*\s]*\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/
    );
    if (
      m &&
      m[1] !== '__attribute__' &&
      !lines[i].startsWith(' ') &&
      !lines[i].startsWith('\t') &&
      !lines[i].startsWith('#') &&
      !lines[i].startsWith('typedef')
    ) {
      let start = i;
      if (
        start > 0 &&
        /^(?:static\s+)?(?:__attribute__\(\([^)]*\)\)\s+)?[A-Za-z_][A-Za-z0-9_*\s]*$/.test(lines[start - 1]) &&
        !lines[start - 1].includes(';') &&
        !lines[start - 1].includes('{') &&
        !lines[start - 1].includes('}')
      ) {
        start = start - 1;
      }
      let j = i;
      let hasBrace = false;
      while (j < lines.length) {
        if (lines[j].includes('{')) hasBrace = true;
        if (hasBrace && lines[j] === '}') break;
        if (!hasBrace && lines[j].trimEnd().endsWith(';')) break;
        j++;
      }
      if (hasBrace && j < lines.length) {
        defs.push({ name: m[1], code: lines.slice(start, j + 1).join('\n') });
        i = j + 1;
        continue;
      }
    }
    i++;
  }

  const byName = new Map(defs.map((d) => [d.name, d]));
  const needed = new Set();
  // CBMC用の切り出しにはPulseEquiv専用のスタブを持ち込まない。
  const queue = renamePrefix ? seeds.filter(name => !['TmtPulseParser_template_body', 'TmtPulseParser_parse_attempt'].includes(name)) : [...seeds];
  for (const seed of queue) {
    if (!byName.has(seed)) throw new Error(`Missing Custard definition: ${seed}`);
  }
  if (!renamePrefix) {
    for (const name of seeds) {
      const code = byName.get(name)!.code;
      const body = code.slice(code.indexOf('{')).replace(/\s+/g, '');
      if (!includeSimdHeader) originals.set(name, body);
      else if (originals.get(name) === body) throw new Error(`Unchanged Custard patch: ${name}`);
    }
  }
  while (queue.length) {
    const name = queue.pop();
    if (needed.has(name)) continue;
    if (['TmtPulseParser_comparison', 'TmtPulseParser_module_sequence', 'TmtPulseParser_valid_private_log'].includes(name)) continue;
    const def = byName.get(name);
    if (!def) continue;
    needed.add(name);
    const refs = def.code.match(/\b(?:Tmt[A-Za-z0-9_]+|tmt_[A-Za-z0-9_]+|Pulse_[A-Za-z0-9_]+)\b/g) || [];
    for (const r of refs) {
      if (byName.has(r) && !needed.has(r)) queue.push(r);
    }
  }

  const renameRe = renamePrefix
    ? new RegExp(`\\b(${[...needed].sort((a, b) => b.length - a.length).join('|')})\\b`, 'g')
    : null;

  const out = [];
  if (includeSimdHeader) {
    out.push('#if defined(TMT_SCALAR_SCANS) || defined(__aarch64__) || (defined(__x86_64__) && defined(__SSE2__))');
    out.push('#ifndef __CPROVER__');
    out.push('#define inline inline __attribute__((always_inline))');
    out.push('#endif');
    out.push('#include "tmt_simd_scan.h"');
    out.push('#ifndef __CPROVER__');
    out.push('#undef inline');
    out.push('#endif');
    out.push('#endif');
  }
  for (const d of defs) {
    if (needed.has(d.name)) {
      let code = d.code.replace(/^static\s+__attribute__\(\(noinline,\s*cold\)\)\s+/m, 'static inline ');
      if (renameRe) {
        code = code.replace(renameRe, `${renamePrefix}$1`);
        if (!/^static\b/.test(code)) {
          code = `static ${code}`;
        }
      }
      if (!renamePrefix) {
        if (d.name === 'TmtPulseParser_parse_attempt') out.push('#define TmtPulseParser_source_start(t) 0U\n#define TmtPulseParser_skip(t, s) (s)\n#define TmtPulseParser_strict_directive(t, at) false\n#define TmtPulseParser_keyword(t, ...) (t).private_possible');
        // 同じ位置で呼ぶ共通処理の戻り値は、両版で共有する記号表から読む。
        // コメント開始記号の後には最大14バイトしか残らず、SIMDには入らない。
        if (['TmtPulseParser_trivia_from', 'tmt_trivia_from_slow'].includes(d.name)) {
          code = code.replaceAll('TmtPulseParser_line_comment(input, where, input.size)', 'cursor_result(input, where - 2U)')
            .replaceAll('TmtPulseParser_block_comment(input, where, false, input.size)', 'cursor_result(input, where - 2U)');
        }
        if (['TmtPulseParser_string_end', 'TmtPulseParser_template_body'].includes(d.name)) {
          code = code.replace(/TmtPulseParser_escape_end\(input, at, [^)]*\)/g, 'cursor_result(input, at)');
        }
        // ハーネスはused0=2、floor0=0。構造体配列の動的参照を等価な定数添字の選択にする。
        if (includeSimdHeader && d.name === 'TmtPulseParser_name_seen') {
          const lookup = 'const TmtPulseMemory_binding_name entry = table[cur];';
          if (!code.includes(lookup)) throw new Error('Missing name_seen table lookup');
          code = code.replace(lookup, 'const TmtPulseMemory_binding_name entry = cur == 0U ? table[0] : table[1];');
        }
        // 最大17回消費して終了条件を調べる。19バイトのケースは初回にU+2028の3バイトを消費する。
        // 上限超過は左右で異なる結果にし、等価性の成立を妨げる。
        if (/^TmtPulseParser_(line_comment|block_comment|string_end|trivia_from|template_body)$|^tmt_trivia_from_slow$/.test(d.name)) {
          const sentinel = includeSimdHeader ? '0x20000000U' : '0x10000000U';
          const overflow = d.name === 'TmtPulseParser_template_body'
            ? `(TmtPulseParser_parser_state){ .status = ${sentinel} }`
            : `(TmtPulseParser_cursor){ .at = ${sentinel} }`;
          code = code.replace('while (true)', `for (unsigned step = 0; ; ++step)\n    if (step >= 18) return ${overflow};\n    else`);
        }
        if (['TmtPulseParser_trivia_from', 'tmt_trivia_from_slow'].includes(d.name)) {
          if (d.name === 'tmt_trivia_from_slow') {
            const call = 'tmt_space_run(input.source + at, &newline)';
            if (!code.includes(call)) throw new Error('Missing trivia SIMD call');
            code = code.replace(call, `
#ifdef PEQUIV_DROP_NEWLINE
          tmt_space_run(input.source + at, &(bool){false})
#else
          ${call}
#endif
`);
          }
          code = code.replace('for (unsigned step', '#pragma clang loop unroll(full)\n  for (unsigned step')
            .replace('while (at0 < input0.size', '#pragma clang loop unroll(full)\n  while (at0 < input0.size');
        }
        // 16バイトの入力では、SIMDが16バイト進むと残りは0になる。
        if (d.name === 'TmtPulseScan_scan_class') {
          code = code.replaceAll('while (cursor < size && size - cursor >= 16U', 'if (cursor < size && size - cursor >= 16U');
        }
        // 大きな構造体の隠れた戻り先引数を避け、観測する2フィールドを直接返す。
        if (d.name === 'TmtPulseParser_template_body') {
          out.push('#define TmtPulseParser_consume(t, s, b) PEQUIV_CONSUME(t, s, b)');
          code = code.replace('TmtPulseParser_parser_state\nTmtPulseParser_template_body(', 'uint64_t\npequiv_template_body(')
            .replace(/\breturn\s+([^;]+);/g, 'return pack_state($1);');
        }
        code = '__attribute__((always_inline)) ' + code;
      }
      out.push(code);
    }
  }
  return out.join('\n\n') + '\n';
}

writeFileSync(resolve(outDir, 'custard_slice_orig.c'), sliceCustard(origPath, false, ''));
writeFileSync(resolve(outDir, 'custard_slice_patched.c'), sliceCustard(patchedPath, true, ''));
writeFileSync(
  resolve(outDir, 'custard_dual_cbmc.h'),
  `#include "Custard.h"\n\n/* --- Original KaRaMeL Custard.c --- */\n${sliceCustard(origPath, false, 'orig_')}\n/* --- simdSource()-patched Custard.simd.c --- */\n${sliceCustard(patchedPath, true, 'patched_')}`
);
