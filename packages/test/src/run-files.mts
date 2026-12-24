import type { RunOptions } from '../index.js';
import { run } from 'node:test';
import * as reporters from 'node:test/reporters';
import { bailReporter } from './bail.mjs';
import { createStopper } from './stop.mjs';

const { filter, watch, concurrency, bail, reporter = 'spec' }: RunOptions = JSON.parse(process.argv[2]);
const { signal, stop } = createStopper();
const output = bail ? bailReporter(reporter, stop) : reporter === 'spec' ? new reporters.spec() : reporters[reporter];
const stream = run({ files: process.argv.slice(3), testNamePatterns: filter, watch, concurrency, signal });
stream.on('test:fail', event => {
  if (!event.todo) process.exitCode = 1;
});
stream.compose(output).pipe(process.stdout);
