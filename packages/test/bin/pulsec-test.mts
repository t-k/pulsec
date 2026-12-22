#!/usr/bin/env node
import { parseArgs } from 'node:util';

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      filter: { type: 'string', short: 't' },
      reporter: { type: 'string' },
      concurrency: { type: 'string' },
      bail: { type: 'boolean' },
      strip: { type: 'boolean' },
      watch: { type: 'boolean', short: 'w' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(`pulsec-test [patterns...] [options]
  -t, --filter <pattern>               Match test names
      --reporter <spec|tap|dot|junit>  Select output format
      --concurrency <n>                Run up to n files concurrently
      --bail                           Exit on first reported failure
      --strip                          Strip types only
  -w, --watch                          Rerun on changes
  -h, --help                           Show help`);
  } else {
    const { reporter } = values;
    if (reporter !== undefined && reporter !== 'spec' && reporter !== 'tap' && reporter !== 'dot' && reporter !== 'junit') throw Error('Invalid --reporter');
    const { runCli } = (await import(new URL('../runner.mjs', import.meta.url).href)) as typeof import('../src/runner.mjs');
    await runCli({
      ...values, reporter, patterns: positionals,
      concurrency: values.concurrency === undefined ? undefined : Number(values.concurrency),
    });
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
