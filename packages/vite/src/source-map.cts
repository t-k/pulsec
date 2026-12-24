'use strict';

import type { SourceMapLike } from './transform.cjs';

const VLQ_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const VLQ_LOOKUP = new Int8Array(128).fill(-1);
for (let i = 0; i < VLQ_CHARS.length; i++) VLQ_LOOKUP[VLQ_CHARS.charCodeAt(i)] = i;

function decodeVlqSegment(segment: string): number[] {
  const values: number[] = [];
  let i = 0;
  while (i < segment.length) {
    let result = 0;
    let shift = 0;
    let continuation: boolean;
    do {
      const code = segment.charCodeAt(i++);
      const digit = code < 128 ? VLQ_LOOKUP[code] : -1;
      if (digit === -1) return values;
      continuation = (digit & 32) !== 0;
      result += (digit & 31) << shift;
      shift += 5;
    } while (continuation && i < segment.length);
    const negative = (result & 1) === 1;
    result >>= 1;
    values.push(negative ? -result : result);
  }
  return values;
}

function encodeVlq(value: number): string {
  let vlq = value < 0 ? ((-value) << 1) | 1 : value << 1;
  let out = '';
  do {
    let digit = vlq & 31;
    vlq >>>= 5;
    if (vlq > 0) digit |= 32;
    out += VLQ_CHARS[digit];
  } while (vlq > 0);
  return out;
}

interface Segment {
  column: number;
  source: number;
  line: number;
  originalColumn: number;
  name: number;
}

function decodeMappings(mappings: string): Segment[][] {
  let source = 0;
  let line = 0;
  let originalColumn = 0;
  let name = 0;
  return mappings.split(';').map(encodedLine => {
    let column = 0;
    const segments: Segment[] = [];
    for (const encoded of encodedLine ? encodedLine.split(',') : []) {
      const fields = decodeVlqSegment(encoded);
      if (fields.length === 0) continue;
      column += fields[0];
      if (fields.length < 4) continue;
      source += fields[1];
      line += fields[2];
      originalColumn += fields[3];
      if (fields.length > 4) name += fields[4];
      segments.push({ column, source, line, originalColumn, name: fields.length > 4 ? name : -1 });
    }
    return segments;
  });
}

function findSegment(segments: Segment[] | undefined, column: number): Segment | undefined {
  if (!segments) return undefined;
  let low = 0;
  let high = segments.length - 1;
  let found: Segment | undefined;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (segments[middle].column <= column) {
      found = segments[middle];
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

/** Joins `outer` (final to intermediate) with `inner` (intermediate to original). */
export function composeSourceMaps(outer: SourceMapLike, inner: SourceMapLike): SourceMapLike {
  const innerLines = decodeMappings(inner.mappings);
  let source = 0;
  let line = 0;
  let originalColumn = 0;
  let name = 0;
  const mappings = decodeMappings(outer.mappings).map(segments => {
    let column = 0;
    const encoded: string[] = [];
    for (const segment of segments) {
      const original = findSegment(innerLines[segment.line], segment.originalColumn);
      if (!original) continue;
      let text = encodeVlq(segment.column - column) + encodeVlq(original.source - source) +
        encodeVlq(original.line - line) + encodeVlq(original.originalColumn - originalColumn);
      column = segment.column;
      source = original.source;
      line = original.line;
      originalColumn = original.originalColumn;
      if (original.name >= 0) {
        text += encodeVlq(original.name - name);
        name = original.name;
      }
      encoded.push(text);
    }
    return encoded.join(',');
  }).join(';');
  return {
    version: 3,
    sources: inner.sources ?? [],
    sourcesContent: inner.sourcesContent,
    names: inner.names ?? [],
    mappings,
  };
}

module.exports = { decodeVlqSegment, encodeVlq, composeSourceMaps };
