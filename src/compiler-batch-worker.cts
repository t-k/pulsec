'use strict';

import type { CompileOptions, CompileResult } from '../index.js';

const { parentPort } = require('node:worker_threads') as typeof import('node:worker_threads');
const { compile } = require('./compiler.cjs') as {
  compile: (source: string | Uint8Array, options?: CompileOptions) => CompileResult;
};

interface WorkerItem {
  file?: string;
  str?: string;
  offset?: number;
  length?: number;
  options?: CompileOptions;
}

interface WorkerMessage {
  id: number;
  items: WorkerItem[];
  packedBytes?: Uint8Array;
  sharedOptions?: CompileOptions;
  profile?: boolean;
}

parentPort!.on('message', (msg: WorkerMessage) => {
  const { id, items, packedBytes, sharedOptions } = msg;
  const results = new Array<CompileResult>(items.length);
  const durations = msg.profile ? new Float64Array(items.length) : undefined;
  const baseBuf = packedBytes ? Buffer.from(packedBytes.buffer, packedBytes.byteOffset, packedBytes.byteLength) : null;
  try {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const input: string | Uint8Array = item.str !== undefined
        ? item.str
        : baseBuf!.subarray(item.offset!, item.offset! + item.length!);
      const opts: CompileOptions = item.options !== undefined
        ? (sharedOptions !== undefined ? { ...sharedOptions, ...item.options, file: item.file } : { ...item.options, file: item.file })
        : (sharedOptions !== undefined ? { ...sharedOptions, file: item.file } : { file: item.file });
      const start = durations ? performance.now() : 0;
      results[i] = compile(input, opts);
      if (durations) durations[i] = performance.now() - start;
    }
    if (durations) parentPort!.postMessage({ id, results, durations }, [durations.buffer]);
    else parentPort!.postMessage({ id, results });
  } catch (error) {
    parentPort!.postMessage({
      id,
      error: error instanceof Error
        ? { name: error.name, message: error.message }
        : { name: 'Error', message: String(error) },
    });
  }
});
