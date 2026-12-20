'use strict';

import type * as MinifierTypes from '../index.js';
const path = require('node:path') as typeof import('node:path');

interface MinifyFlags {
  readonly WHITESPACE: number;
  readonly SYNTAX: number;
  readonly IDENTIFIERS: number;
  readonly KEEP_LEGAL: number;
  readonly MODULE: number;
  readonly KEEP_NAMES: number;
}

interface NativeMinifier {
  FLAG: MinifyFlags;
  minifyJs(source: string | Uint8Array, flags: number, defineKeys?: string[], defineVals?: string[]): string;
}

type MinifyOptions = MinifierTypes.MinifyOptions;
type MinifyResult = MinifierTypes.MinifyResult;

function loadNative(): NativeMinifier {
  if (!__dirname.includes(`${path.sep}node_modules${path.sep}`)) {
    try {
      return require('../../../dist/minifier.cjs') as NativeMinifier;
    } catch (err: unknown) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? (err as { code?: unknown }).code : undefined;
      if (code !== 'MODULE_NOT_FOUND') throw err;
    }
  }
  return require('pulsec/minifier') as NativeMinifier;
}

const native = loadNative();
const { FLAG } = native;

function buildFlags(options: MinifyOptions = {}): number {
  let flags = 0;
  if (options.whitespace !== false) flags |= FLAG.WHITESPACE;
  if (options.syntax !== false) flags |= FLAG.SYNTAX;
  if (options.identifiers !== false) flags |= FLAG.IDENTIFIERS;
  if (options.legalComments === 'inline' || options.keepLegalComments === true) flags |= FLAG.KEEP_LEGAL;
  if (options.module === true) flags |= FLAG.MODULE;
  if (options.keepNames === true) flags |= FLAG.KEEP_NAMES;
  return flags;
}

function minify(source: string | Uint8Array, options: MinifyOptions = {}): MinifyResult {
  const flags = buildFlags(options);
  let code: string;
  if (options.define && typeof options.define === 'object') {
    const keys = Object.keys(options.define);
    const vals = keys.map((k) => String(options.define![k]));
    code = native.minifyJs(source, flags, keys, vals);
  } else {
    code = native.minifyJs(source, flags);
  }
  return { code };
}

function minifyCode(source: string | Uint8Array, options: MinifyOptions = {}): string {
  return minify(source, options).code;
}

module.exports = {
  minify,
  minifyCode,
  FLAG,
};
