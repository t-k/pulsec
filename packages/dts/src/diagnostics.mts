import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { CompileDiagnostic } from './bundler.cjs';

type Located = Pick<CompileDiagnostic, 'file' | 'start' | 'code' | 'message'> & Partial<Pick<CompileDiagnostic, 'end'>>;

/** UTF-16単位の位置を、1から数える行と列にする。改行の種類とBOMの扱いはTypeScriptに合わせる。 */
export function lineAndColumn(text: string, offset: number): { line: number; column: number } {
  const end = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  // BOMは位置には数えられるが、エディタの列には数えられない。
  let lineStart = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (let i = lineStart; i < end; i++) {
    const unit = text.charCodeAt(i);
    if (unit === 13 && text.charCodeAt(i + 1) === 10) {
      // CRLFの間を指す位置は、まだ前の行にある。
      if (i + 1 >= end) break;
      i++;
    } else if (unit !== 10 && unit !== 13 && unit !== 0x2028 && unit !== 0x2029) continue;
    line++;
    lineStart = i + 1;
  }
  return { line, column: Math.max(0, end - lineStart) + 1 };
}

/**
 * 診断を`file:line:col (CODE) message`の形にする。baseを渡すと、その中にあるファイルを相対パスで書く。
 * 読めないファイルと、位置の分からない診断(startもendも0)には行と列を付けない。
 */
export function createDiagnosticFormatter(base?: string): (diagnostic: Located) => string {
  const sources = new Map<string, string | null>();
  return ({ file, start, end, code, message }) => {
    let text = sources.get(file);
    if (text === undefined) {
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        text = null;
      }
      sources.set(file, text);
    }
    const local = base === undefined ? file : path.relative(base, file);
    const shown = local && local !== '..' && !local.startsWith('..' + path.sep) && !path.isAbsolute(local) ? local : file;
    if (text === null || (start === 0 && end === 0)) return `${shown} (${code}) ${message}`;
    const { line, column } = lineAndColumn(text, start);
    return `${shown}:${line}:${column} (${code}) ${message}`;
  };
}
