import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { simdSource } from './native-simd-source.mjs';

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
];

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
  const queue = [...seeds];
  while (queue.length) {
    const name = queue.pop();
    if (needed.has(name)) continue;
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
