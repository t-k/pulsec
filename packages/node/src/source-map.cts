'use strict';

export type SourceMapLike = {
  version?: number;
  file?: string;
  sourceRoot?: string;
  sources?: string[];
  sourcesContent?: Array<string | null>;
  names?: string[];
  mappings: string;
};

/** 生成側の列だけ、または列、ソース番号、元の行、元の列、名前の番号(任意)。どれも差分ではなく絶対値。 */
type Segment = number[];

const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function decodeMappings(mappings: string): Segment[][] {
  const last = [0, 0, 0, 0, 0];
  return mappings.split(';').map(line => {
    last[0] = 0;
    if (line === '') return [];
    return line.split(',').map(text => {
      const segment: Segment = [];
      let value = 0;
      let shift = 0;
      for (const char of text) {
        const digit = DIGITS.indexOf(char);
        value += (digit & 31) * 2 ** shift;
        if (digit & 32) {
          shift += 5;
          continue;
        }
        const field = segment.length;
        last[field] += value % 2 === 1 ? -Math.floor(value / 2) : value / 2;
        segment.push(last[field]);
        value = 0;
        shift = 0;
      }
      return segment;
    });
  });
}

function encodeMappings(lines: Segment[][]): string {
  const last = [0, 0, 0, 0, 0];
  return lines.map(line => {
    last[0] = 0;
    return line.map(segment => segment.map((value, field) => {
      const delta = value - last[field];
      last[field] = value;
      let rest = delta < 0 ? -delta * 2 + 1 : delta * 2;
      let text = '';
      do {
        const digit = rest % 32;
        rest = Math.floor(rest / 32);
        text += DIGITS[rest > 0 ? digit + 32 : digit];
      } while (rest > 0);
      return text;
    }).join('')).join(',');
  }).join(';');
}

/** `column`以前で最も近い区間。なければundefined。 */
function segmentAt(line: Segment[] | undefined, column: number): Segment | undefined {
  if (!line) return undefined;
  let low = 0;
  let high = line.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (line[middle][0] <= column) low = middle + 1;
    else high = middle;
  }
  return line[low - 1];
}

/**
 * 2段の変換のソースマップを1つにまとめる。`outer`は最終出力から中間コードへ、`inner`は中間コードから元のファイルへの対応。
 */
function composeSourceMaps(outer: SourceMapLike, inner: SourceMapLike): SourceMapLike {
  const origins = decodeMappings(inner.mappings);
  const lines = decodeMappings(outer.mappings).map(line => line.map(segment => {
    if (segment.length < 4) return [segment[0]];
    const origin = segmentAt(origins[segment[2]], segment[3]);
    return origin && origin.length >= 4 ? [segment[0], ...origin.slice(1)] : [segment[0]];
  }));
  return { ...inner, mappings: encodeMappings(lines) };
}

module.exports = { composeSourceMaps, decodeMappings, encodeMappings };
