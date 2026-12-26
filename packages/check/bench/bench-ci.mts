#!/usr/bin/env node
/**
 * CI benchmark comparing `@pulsec/check` (`pulsec-check-c`) against:
 *   - standalone tsgo (`tsc 7.x`) and `tsrs` (`oxc-project/tsrs`) on clean check fixtures (must exit successfully)
 *   - `@biomejs/biome` (`suspicious/noDebugger` + `nursery/noFloatingPromises`)
 *   - `oxlint --type-aware` with `oxlint-tsgolint` and with `tsrs-lint` (`no-debugger` + `typescript/no-floating-promises`)
 *   - `eslint` + `typescript-eslint` (`no-debugger` + `@typescript-eslint/no-floating-promises`)
 *
 * Every linter runs in a staged copy of the fixture that holds the TypeScript program files and one normalized
 * tsconfig.json, and receives the same explicit file list. `oxlint --type-aware` ignores --tsconfig and discovers the
 * nearest tsconfig.json, so the repository's own configs must not be reachable from the linted files.
 * Every run, including the timed ones, emits JSON that must cover all files and contain only the two compared rules.
 *
 * Pass --wave1 to run only the six shared Wave 1 fixtures, or --projects a,b to select fixtures by name.
 * Usage:
 *   node packages/check/bench/bench-ci.mts \
 *     --ts7-dir /tmp/ts7 \
 *     --competitors-dir /tmp/bench \
 *     --fixtures-dir /tmp/fixtures \
 *     --rounds 5 \
 *     --summary /tmp/summary.md \
 *     --json /tmp/results.json
 */
import { spawnSync } from 'node:child_process';
import { compilerVersion, resolveCompiler } from './reference.mts';
import { wave1 } from './wave1.mts';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function argValue(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return fallback;
  return process.argv[idx + 1];
}

const binary = path.resolve(argValue('--binary', path.join(rootDir, 'packages/check/build/pulsec-check-c')));
const competitorsDir = argValue('--competitors-dir');
const lintBinary = path.resolve(argValue('--lint-binary', binary));
const fixturesDir = path.resolve(argValue('--fixtures-dir', path.join(os.tmpdir(), 'pulsec-check-bench-fixtures')));
const rounds = Number.parseInt(argValue('--rounds', '5'), 10);
const eslintRounds = Number.parseInt(argValue('--eslint-rounds', '3'), 10);
const summaryPath = argValue('--summary');
const jsonPath = argValue('--json');

export const FIXTURES = [
  {
    name: 'mitt',
    repo: 'https://github.com/developit/mitt.git',
    sha: '6b41670516ed8e8b738612f60491995470aa63b3',
    tsconfig: 'tsconfig.pulsec.json',
    extraFiles: {
      'tsconfig.pulsec.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2020',
          lib: ['ES2020', 'DOM'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
        include: ['src/**/*.ts'],
      }, null, 2),
    },
    eslint: false,
  },
  {
    name: 'ufo',
    repo: 'https://github.com/unjs/ufo.git',
    sha: 'f06c800d0c59f2a4a1b9ba65eb6cb61a84419be6',
    tsconfig: 'tsconfig.pulsec.json',
    extraFiles: {
      'tsconfig.pulsec.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          lib: ['ES2022', 'DOM'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
        include: ['src/**/*.ts'],
        exclude: ['src/**/*.test.ts', 'src/**/*.spec.ts'],
      }, null, 2),
    },
    eslint: false,
  },
  {
    name: 'ts-pattern',
    repo: 'https://github.com/gvergnaud/ts-pattern.git',
    sha: '05e20b6698228090ed3d86039db75a81eca2a673',
    tsconfig: 'tsconfig.json',
    eslint: false,
  },
  {
    name: 'jose',
    repo: 'https://github.com/panva/jose.git',
    sha: '58bb92ae61193d83eb6cb7dc4a538b435d9eb822',
    tsconfig: 'tsconfig.json',
    // The build config lists only the src/index.ts barrel, which holds nothing to lint.
    lintTsconfig: 'tsconfig.lint.json',
    extraFiles: {
      'tsconfig.lint.json': JSON.stringify({ extends: './tsconfig.json', files: [], include: ['src/**/*.ts'] }, null, 2),
    },
    eslint: true,
  },
  {
    name: 'es-toolkit',
    repo: 'https://github.com/toss/es-toolkit.git',
    sha: 'd1d1a4e964e087425f386ea04ebebfc6e034c775',
    tsconfig: 'tsconfig.pulsec.json',
    extraFiles: {
      'tsconfig.pulsec.json': JSON.stringify({
        extends: './tsconfig.json',
        include: ['src/**/*.ts'],
        exclude: ['**/*.spec.ts', '**/*.bench.ts', 'src/server/**', 'src/util/hash/node.ts', 'src/compat/**', 'src/browser.ts'],
      }, null, 2),
    },
    eslint: false,
  },
  {
    name: 'zod',
    repo: 'https://github.com/colinhacks/zod.git',
    sha: '4690a905c2364ec0be6293ff663bc61a903b6184',
    tsconfig: 'packages/zod/tsconfig.pulsec.json',
    extraFiles: {
      'packages/zod/tsconfig.pulsec.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2020',
          lib: ['ES2020', 'DOM'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
        include: ['src/**/*.ts'],
        exclude: ['src/**/tests/**', 'src/**/benchmarks/**', '**/*.test.ts', '**/*.spec.ts'],
      }, null, 2),
    },
    eslint: false,
  },
  {
    name: 'neverthrow',
    repo: 'https://github.com/supermacro/neverthrow.git',
    sha: '5ef3a018bda74fb960e44b68fc3672635ee8037d',
    tsconfig: 'tsconfig.pulsec.json',
    extraFiles: {
      'tsconfig.pulsec.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2020',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          lib: ['dom', 'es2018'],
          skipLibCheck: true,
          esModuleInterop: true,
          types: [],
          useUnknownInCatchVariables: false,
        },
        include: ['src/**/*.ts'],
      }, null, 2),
    },
    eslint: false,
  },
  {
    name: 'kysely',
    repo: 'https://github.com/kysely-org/kysely.git',
    sha: '5f4c40d288e083e2db6fd011ea859f0969671eaf',
    tsconfig: 'tsconfig.pulsec.json',
    extraFiles: {
      'pulsec-buffer.d.ts': 'declare class Buffer extends Uint8Array {\n  static isBuffer(obj: unknown): obj is Buffer;\n  static compare(buf1: Uint8Array, buf2: Uint8Array): number;\n}\n',
      'tsconfig.pulsec.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2023',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
          lib: ['ES2023', 'DOM'],
        },
        include: ['src/**/*.ts', 'pulsec-buffer.d.ts'],
      }, null, 2),
    },
    eslint: true,
  },
  {
    name: 'immer',
    repo: 'https://github.com/immerjs/immer.git',
    sha: 'b80ac34777bbab332d0aa3ded8dc81dc246c1eb9',
    tsconfig: 'tsconfig.pulsec.json',
    extraFiles: {
      'pulsec-env.d.ts': 'declare const process: { env: Record<string, string | undefined> };\n',
      'tsconfig.pulsec.json': JSON.stringify({
        compilerOptions: {
          strict: true,
          target: 'ES2020',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          noEmit: true,
          lib: ['ES2020', 'DOM'],
          types: [],
          skipLibCheck: true,
          esModuleInterop: true,
        },
        include: ['src/**/*.ts', 'pulsec-env.d.ts'],
        exclude: ['src/**/*.test.ts'],
      }, null, 2),
    },
    eslint: true,
  },
  {
    name: 'radashi',
    repo: 'https://github.com/radashi-org/radashi.git',
    sha: '3abe94b3660ae28caf9b7bf859a541b2fecea373',
    tsconfig: 'tsconfig.pulsec.json',
    extraFiles: {
      'tsconfig.pulsec.json': JSON.stringify({
        compilerOptions: {
          strict: true,
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          noEmit: true,
          lib: ['ES2023', 'DOM'],
          types: [],
          skipLibCheck: true,
          esModuleInterop: true,
          allowImportingTsExtensions: true,
          paths: { radashi: ['./src/mod.ts'] },
        },
        include: ['src/**/*.ts'],
        exclude: ['src/**/*.test.ts', 'src/tests/**'],
      }, null, 2),
    },
    // Biome rejects these comments (removed rule names, missing reasons). None of them concerns the compared rules.
    dropBiomeSuppressions: true,
    eslint: true,
  },
  {
    name: 'defu',
    repo: 'https://github.com/unjs/defu.git',
    sha: '82632b66f5914e9946edce300e10633a3d5c0cb7',
    tsconfig: 'tsconfig.pulsec.json',
    extraFiles: {
      'tsconfig.pulsec.json': JSON.stringify({
        compilerOptions: {
          target: 'ESNext',
          module: 'ESNext',
          moduleResolution: 'bundler',
          esModuleInterop: true,
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
        include: ['src/**/*.ts'],
      }, null, 2),
    },
    eslint: false,
  },
  {
    name: 'ms',
    repo: 'https://github.com/vercel/ms.git',
    sha: '4ff48cec099f0514c3e9bbca18706c9c21122bfb',
    tsconfig: 'tsconfig.pulsec.json',
    extraFiles: {
      'tsconfig.pulsec.json': JSON.stringify({
        compilerOptions: {
          moduleResolution: 'bundler',
          module: 'esnext',
          target: 'es2022',
          esModuleInterop: true,
          noEmit: true,
          strict: true,
          skipLibCheck: true,
          types: [],
        },
        include: ['src/**/*.ts'],
        exclude: ['src/**/*.test.ts'],
      }, null, 2),
    },
    eslint: false,
  },
  {
    name: 'cookie',
    repo: 'https://github.com/jshttp/cookie.git',
    sha: 'a437ef03993af559900010f62c294647589c29db',
    tsconfig: 'tsconfig.pulsec.json',
    extraFiles: {
      'tsconfig.pulsec.json': JSON.stringify({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          target: 'ES2023',
          lib: ['ES2023'],
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
        include: ['src/**/*.ts'],
        exclude: ['src/**/*.spec.ts', 'src/**/*.bench.ts'],
      }, null, 2),
    },
    eslint: false,
  },
  {
    name: 'preact',
    repo: 'https://github.com/preactjs/preact.git',
    sha: 'de320a8d1ddda6a1b67713479366f9d66c236ff9',
    tsconfig: 'test/ts/tsconfig.pulsec.json',
    extraFiles: {
      'test/ts/tsconfig.pulsec.json': JSON.stringify({
        compilerOptions: {
          target: 'es6',
          module: 'es6',
          moduleResolution: 'bundler',
          lib: ['es6', 'dom'],
          strict: true,
          noEmit: true,
          types: [],
          jsx: 'react',
          jsxFactory: 'createElement',
          jsxFragmentFactory: 'Fragment',
          skipLibCheck: true,
          paths: {
            preact: ['../../'],
            'preact/*': ['../../*'],
          },
        },
        include: ['./**/*.ts', './**/*.tsx'],
        exclude: ['./**/*.test.tsx', './**/*.test-d.tsx'],
      }, null, 2),
    },
    eslint: false,
  },
  {
    name: 'valibot',
    repo: 'https://github.com/fabian-hiller/valibot.git',
    sha: '2e5fd07834e050067143cf3cc8d6ba8eb9938f66',
    tsconfig: 'library/tsconfig.pulsec.json',
    extraFiles: {
      'library/tsconfig.pulsec.json': JSON.stringify({
        compilerOptions: {
          allowImportingTsExtensions: true,
          lib: ['ES2023', 'DOM'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          noEmit: true,
          skipLibCheck: true,
          strict: true,
          target: 'ES2022',
          types: [],
        },
        include: ['src/**/*.ts'],
        exclude: ['src/**/*.test.ts', 'src/**/*.test-d.ts', 'src/vitest/**'],
      }, null, 2),
    },
    eslint: false,
  },
  {
    name: 'hono',
    repo: 'https://github.com/honojs/hono.git',
    sha: 'f6e5ce1473781ffa1fa245c78c4767a78988515c',
    tsconfig: 'tsconfig.build.json',
    npmPackages: ['@types/node@24.13.6', 'undici-types@7.18.2'],
    eslint: false,
  },
  {
    name: 'trpc',
    repo: 'https://github.com/trpc/trpc.git',
    sha: '5f78df5dc8a689833d593c1fad25422e1b9914b0',
    tsconfig: 'packages/server/tsconfig.pulsec.json',
    extraFiles: {
      'packages/server/pulsec-env.d.ts': 'declare var process: { env: Record<string, string | undefined> };\n',
      'packages/server/tsconfig.pulsec.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          lib: ['ES2023', 'ESNext.Disposable', 'DOM', 'DOM.Iterable', 'DOM.AsyncIterable'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
          paths: {
            '@trpc/server': ['./src'],
            '@trpc/server/*': ['./src/*'],
          },
        },
        include: ['src/**/*.ts', 'pulsec-env.d.ts'],
        exclude: ['src/**/*.test.ts', 'src/__tests__/**', 'src/adapters/**'],
      }, null, 2),
    },
    eslint: false,
  },
  {
    name: 'superjson',
    repo: 'https://github.com/flightcontrolhq/superjson.git',
    sha: '84d65e855e723f230d496e993611415d383ae9ab',
    tsconfig: 'tsconfig.pulsec.json',
    extraFiles: {
      'tsconfig.pulsec.json': JSON.stringify({
        include: ['src'],
        exclude: ['**/*.spec.ts', '**/*.test.ts'],
        compilerOptions: {
          target: 'ES2020',
          module: 'node16',
          moduleResolution: 'node16',
          lib: ['esnext', 'dom'],
          types: [],
          strict: true,
          noUnusedLocals: true,
          noUnusedParameters: true,
          noImplicitReturns: true,
          esModuleInterop: true,
          skipLibCheck: true,
          noEmit: true,
        },
      }, null, 2),
    },
    eslint: false,
  },
  {
    name: 'zustand',
    repo: 'https://github.com/pmndrs/zustand.git',
    sha: 'e76346b36c1e29e4de747996748fda3b22cda6d9',
    tsconfig: 'tsconfig.pulsec.json',
    lintTsconfig: 'tsconfig.lint.json',
    extraFiles: {
      'tsconfig.pulsec.json': JSON.stringify({
        files: [
          'src/vanilla.ts',
          'src/middleware/combine.ts',
          'src/middleware/persist.ts',
          'src/middleware/subscribeWithSelector.ts',
        ],
        compilerOptions: {
          target: 'ES2022',
          lib: ['ES2022', 'DOM'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
      }, null, 2),
      'tsconfig.lint.json': JSON.stringify({
        extends: './tsconfig.pulsec.json',
        files: ['src/vanilla.ts'],
      }, null, 2),
    },
    eslint: false,
  },
  ...wave1,
];

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Rotate the order by one position per round, so that no tool always runs first or after the same neighbor. */
export function rotated(items, round) {
  const shift = items.length ? round % items.length : 0;
  return [...items.slice(shift), ...items.slice(0, shift)];
}

const LINT_RULES = {
  pulsec: { 'no-debugger': 'no-debugger', 'no-floating-promises': 'no-floating-promises' },
  biome: { 'lint/suspicious/noDebugger': 'no-debugger', 'lint/nursery/noFloatingPromises': 'no-floating-promises' },
  oxlint: { 'eslint(no-debugger)': 'no-debugger', 'typescript(no-floating-promises)': 'no-floating-promises' },
  'oxlint-tsrs': { 'eslint(no-debugger)': 'no-debugger', 'typescript(no-floating-promises)': 'no-floating-promises' },
  eslint: { 'no-debugger': 'no-debugger', '@typescript-eslint/no-floating-promises': 'no-floating-promises' },
};

/** Warnings outside the comparison that a tool may print about the fixture's own suppression comments. Anything else fails the run. */
const ALLOWED_WARNINGS = {
  biome: ({ rule }) => rule === 'suppressions/unused',
  eslint: ({ rule, text }) => rule === null && /^Unused eslint-(?:disable|enable) directive\b/.test(text),
};

const posix = (file) => file.split(path.sep).join('/');

/** Fail unless `actual` names every expected file exactly once. A matching count alone would accept a duplicate that hides a missing file. */
function assertSameFiles(actual, expected) {
  const seen = new Set();
  const duplicate = actual.find((file) => seen.size === seen.add(file).size);
  if (duplicate !== undefined) throw new Error(`${duplicate} reported twice`);
  const missing = expected.filter((file) => !seen.delete(file));
  if (missing.length || seen.size) {
    const names = (list) => list.slice(0, 5).join(', ') || 'none';
    throw new Error(`linted another file set (missing: ${names(missing)}; unexpected: ${names([...seen])})`);
  }
}

/** Normalize one tool's JSON output to its linted file count and diagnostics, throwing on incomplete runs. */
function readLintOutput(tool, run, { files, dir, declarations }) {
  const output = JSON.parse(run.stdout);
  const list = (value) => {
    if (!Array.isArray(value)) throw new Error('unexpected JSON shape');
    return value;
  };
  if (tool === 'pulsec') {
    const line = run.stderr.trim().split('\n').at(-1);
    if (!line.startsWith('{')) throw new Error('missing PULSEC_NATIVE_STATS statistics');
    const stats = JSON.parse(line);
    if (stats.Unsupported !== 0) throw new Error(`${stats.Unsupported} unsupported files: ${stats.DeclineReasons}`);
    if (stats.Diagnostics !== list(output).length) {
      throw new Error(`printed ${output.length} of ${stats.Diagnostics} diagnostics`);
    }
    return {
      // Declaration roots supply ambient types. pulsec counts them, the other tools never receive them.
      files: stats.TypedLint - declarations,
      diagnostics: output.map((d) => ({ rule: d.ruleId ?? `TS${d.code}`, message: d.message, error: true })),
    };
  }
  if (tool === 'biome') {
    const { changed, unchanged, skipped, diagnosticsNotPrinted } = output.summary ?? {};
    if (skipped) throw new Error(`${skipped} files skipped`);
    if (diagnosticsNotPrinted) throw new Error(`${diagnosticsNotPrinted} diagnostics not printed`);
    return {
      files: changed + unchanged,
      diagnostics: list(output.diagnostics).map((d) => ({
        rule: d.category, message: d.message, error: d.severity === 'error' || d.severity === 'fatal',
      })),
    };
  }
  if (tool === 'oxlint' || tool === 'oxlint-tsrs') {
    const diagnostics = list(output.diagnostics).map((d) => ({
      rule: d.code,
      message: [d.filename, d.message, d.help].filter(Boolean).join(': '),
      // A tsconfig error skips type checking for its files, whatever its severity.
      error: d.severity === 'error' || /tsconfig/.test(d.code),
    }));
    if (output.number_of_rules !== 2) throw new Error(`ran ${output.number_of_rules} rules instead of 2`);
    return { files: output.number_of_files, diagnostics };
  }
  if (list(output).length === files.length) {
    assertSameFiles(output.map((file) => posix(path.relative(dir, path.resolve(dir, file.filePath)))), files.map(posix));
  }
  return {
    files: output.length,
    diagnostics: output.flatMap((file) => file.messages.map((m) => ({
      rule: m.ruleId, text: m.message, message: `${file.filePath}: ${m.message}`,
      error: m.severity === 2 || m.fatal === true || /^File ignored/.test(m.message),
    }))),
  };
}

/**
 * Prove that a lint run linted every expected file and reported nothing but the two compared rules.
 * `expected.files` lists the paths relative to `expected.dir`. Only ESLint names clean files, so the other tools are held to the count.
 * Exit code 1 alone means "findings" as well as "gave up on the tsconfig", so it is never sufficient.
 */
export function validateLintRun(tool, run, expected) {
  const fail = (reason) => {
    throw new Error(`${tool}: ${reason}\n${(run.stderr || run.stdout).slice(0, 2000)}`);
  };
  if (run.status !== 0 && run.status !== 1) fail(`failed with rc=${run.status}`);
  let result;
  try {
    result = readLintOutput(tool, run, expected);
  } catch (cause) {
    fail(`incomplete or unparsable output (${cause.message})`);
  }
  const rules = { 'no-debugger': 0, 'no-floating-promises': 0 };
  for (const diagnostic of result.diagnostics) {
    const { rule, message, error } = diagnostic;
    const known = Object.hasOwn(LINT_RULES[tool], rule ?? '') ? LINT_RULES[tool][rule] : null;
    if (known) rules[known]++;
    else if (error || !ALLOWED_WARNINGS[tool]?.(diagnostic)) fail(`unexpected diagnostic ${rule ?? '(no rule)'}: ${message}`);
  }
  if (!(result.files > 0) || result.files !== expected.files.length) {
    fail(`linted ${result.files} files, expected ${expected.files.length}`);
  }
  const findings = rules['no-debugger'] + rules['no-floating-promises'];
  if ((run.status === 1) !== findings > 0) fail(`rc=${run.status} contradicts ${findings} findings`);
  return { files: result.files, findings, rules };
}

/** Merge the compilerOptions of an `extends` chain. Bases must share the directory so relative paths keep their meaning. */
function flattenCompilerOptions(ts, configPath, seen = []) {
  if (seen.includes(configPath)) throw new Error(`Circular tsconfig extends: ${configPath}`);
  const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
  if (error) throw new Error(`Cannot read tsconfig ${configPath}: ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`);
  const options = {};
  for (const base of [config.extends ?? []].flat()) {
    if (!/^\.\.?\//.test(base)) throw new Error(`Unsupported tsconfig extends '${base}' in ${configPath}`);
    const file = path.resolve(path.dirname(configPath), base.endsWith('.json') ? base : `${base}.json`);
    if (path.dirname(file) !== path.dirname(configPath)) {
      throw new Error(`tsconfig ${configPath} extends '${base}' from another directory`);
    }
    Object.assign(options, flattenCompilerOptions(ts, file, [...seen, configPath]));
  }
  return Object.assign(options, config.compilerOptions);
}

function parseTsconfig(ts, configPath) {
  const { config } = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, path.dirname(configPath), { noEmit: true }, configPath);
  const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
  const errors = [...parsed.errors, ...program.getOptionsDiagnostics()]
    .filter((d) => d.category === ts.DiagnosticCategory.Error)
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
  if (errors.length) throw new Error(`Invalid tsconfig ${configPath}: ${errors.join('; ')}`);
  return { fileNames: parsed.fileNames, options: parsed.options, program };
}

/**
 * Copy the program of `dir/tsconfig` into `target` with a single flattened tsconfig.json that lists the exact roots.
 * Returns the paths of the lintable roots and of the tsconfig, relative to `target`.
 */
export function prepareLintStage(ts, { name, dir, tsconfig, target, dropBiomeSuppressions = false }) {
  const configPath = path.join(dir, tsconfig);
  const configDir = path.dirname(configPath);
  // Like `tsc --noEmit` in the check benchmark. Output layout settings are irrelevant to every tool here.
  const compilerOptions = { ...flattenCompilerOptions(ts, configPath), noEmit: true };
  const { fileNames, options, program } = parseTsconfig(ts, configPath);
  const isDeclaration = (file) => /\.d\.(?:[^./]+\.)?[mc]?ts$/.test(file);
  const files = fileNames.filter((file) => /\.(?:[mc]?ts|tsx)$/.test(file) && !isDeclaration(file));
  if (!files.length) throw new Error(`${name}: ${tsconfig} selects no lintable files`);

  const relative = (file) => {
    const rel = path.relative(dir, file);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`${name}: ${file} is outside the fixture`);
    return rel;
  };
  const copied = new Set();
  const copy = (rel) => {
    if (copied.has(rel) || !fs.existsSync(path.join(dir, rel))) return;
    copied.add(rel);
    fs.mkdirSync(path.dirname(path.join(target, rel)), { recursive: true });
    fs.copyFileSync(path.join(dir, rel), path.join(target, rel), fs.constants.COPYFILE_FICLONE);
  };
  for (const source of program.getSourceFiles()) {
    if (program.isSourceFileDefaultLibrary(source)) continue;
    const rel = relative(source.fileName);
    copy(rel);
    // Module format and package entry points depend on the enclosing package.json files.
    for (let parent = path.dirname(rel); ; parent = path.dirname(parent)) {
      copy(path.join(parent, 'package.json'));
      if (parent === '.') break;
    }
  }

  if (dropBiomeSuppressions) {
    for (const rel of files.map(relative)) {
      const file = path.join(target, rel);
      const source = fs.readFileSync(file, 'utf8');
      if (source.includes('biome-ignore')) fs.writeFileSync(file, source.replaceAll('biome-ignore', 'biome-former'));
    }
  }

  const stagedConfig = path.join(path.dirname(path.join(target, tsconfig)), 'tsconfig.json');
  const roots = fileNames.map((file) => `./${path.relative(configDir, file).split(path.sep).join('/')}`);
  fs.writeFileSync(stagedConfig, JSON.stringify({ compilerOptions, files: roots }, null, 2));

  // The staged project must resolve to the same options, roots and program as the original.
  const staged = parseTsconfig(ts, stagedConfig);
  const describe = (base, project) => {
    const basePosix = base.split(path.sep).join('/');
    return JSON.parse(JSON.stringify({
      options: { ...project.options, configFilePath: undefined },
      roots: [...project.fileNames].sort(),
      program: project.program.getSourceFiles().map((source) => source.fileName).sort(),
    }).replaceAll(`${basePosix}/`, '<root>/').replaceAll(`"${basePosix}"`, '"<root>"'));
  };
  if (!isDeepStrictEqual(describe(dir, { fileNames, options, program }), describe(target, staged))) {
    throw new Error(`${name}: the staged project differs from ${tsconfig}`);
  }
  return {
    files: files.map((file) => relative(file).split(path.sep).join('/')),
    declarations: fileNames.length - files.length,
    tsconfig: path.relative(target, stagedConfig).split(path.sep).join('/'),
  };
}

function runTimed(cmd, args, opts = {}) {
  const t0 = process.hrtime.bigint();
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    ...opts,
  });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return { ms, status: res.status ?? -1, stdout: res.stdout || '', stderr: res.stderr || res.error?.message || '' };
}

function ensureFixture(spec, canonicalFixturesDir) {
  const dir = path.join(canonicalFixturesDir, spec.name);
  if (!fs.existsSync(path.join(dir, 'package.json'))) {
    fs.mkdirSync(dir, { recursive: true });
    const runGit = (args) => {
      const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
        cwd: dir,
        encoding: 'utf8',
      });
      if (r.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed for ${spec.name}: ${r.stderr || r.stdout}`);
      }
    };
    runGit(['init', '-q']);
    runGit(['remote', 'add', 'origin', spec.repo]);
    runGit(['fetch', '--depth', '1', '-q', 'origin', spec.sha]);
    runGit(['checkout', '-q', '--detach', 'FETCH_HEAD']);
    for (const rel of ['.git/hooks', '.claude', '.codex', '.cursor', '.husky', 'AGENTS.md', 'CLAUDE.md']) {
      fs.rmSync(path.join(dir, rel), { recursive: true, force: true });
    }
  }
  if (spec.extraFiles) {
    for (const [rel, content] of Object.entries(spec.extraFiles)) {
      const dst = path.join(dir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (!fs.existsSync(dst) || fs.readFileSync(dst, 'utf8') !== content) {
        fs.writeFileSync(dst, content);
      }
    }
  }
  if (spec.npmPackages?.length) {
    const nmDir = path.join(dir, 'node_modules');
    if (!fs.existsSync(nmDir)) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `pulsec-bench-npm-${spec.name}-`));
      try {
        const r = spawnSync(
          'npm',
          ['install', '--no-audit', '--no-fund', '--ignore-scripts', ...spec.npmPackages],
          { cwd: tmp, encoding: 'utf8' },
        );
        if (r.status !== 0) {
          throw new Error(`npm install failed for ${spec.name}: ${r.stderr || r.stdout}`);
        }
        fs.cpSync(path.join(tmp, 'node_modules'), nmDir, { recursive: true });
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  }
  return dir;
}

function binPath(name) {
  if (!competitorsDir) return null;
  const p = path.join(path.resolve(competitorsDir), 'node_modules', '.bin', name);
  return fs.existsSync(p) ? p : null;
}

function pkgVersion(pkgName) {
  if (!competitorsDir) return null;
  try {
    const p = path.join(competitorsDir, 'node_modules', pkgName, 'package.json');
    return JSON.parse(fs.readFileSync(p, 'utf8')).version;
  } catch {
    return null;
  }
}

/** TypeScript 7 ships no JavaScript API, so the project files are resolved with TypeScript 5 or 6. */
function loadTypeScriptApi() {
  for (const base of [competitorsDir, rootDir]) {
    if (!base) continue;
    try {
      const ts = createRequire(path.resolve(base, 'package.json'))('typescript');
      if (typeof ts.parseJsonConfigFileContent === 'function') return ts;
    } catch {
      // Try the next location.
    }
  }
  throw new Error('Install typescript@6 in --competitors-dir or in the repository to resolve the linted files');
}

function writeLintConfigs(cfgDir) {
  fs.writeFileSync(
    path.join(cfgDir, 'biome.json'),
    JSON.stringify(
      {
        linter: {
          enabled: true,
          rules: {
            preset: 'none',
            suspicious: { noDebugger: 'error' },
            nursery: { noFloatingPromises: 'error' },
          },
        },
        formatter: { enabled: false },
        assist: { enabled: false },
      },
      null,
      2,
    ),
  );

  const oxlintCfg = path.join(cfgDir, 'oxlint.json');
  fs.writeFileSync(
    oxlintCfg,
    JSON.stringify(
      {
        categories: {
          correctness: 'off',
          suspicious: 'off',
          pedantic: 'off',
          perf: 'off',
          style: 'off',
          restriction: 'off',
          nursery: 'off',
        },
        plugins: ['typescript'],
        rules: {
          'no-debugger': 'error',
          'typescript/no-floating-promises': 'error',
        },
      },
      null,
      2,
    ),
  );

  const eslintCfg = path.join(cfgDir, 'eslint.config.mjs');
  if (competitorsDir) {
    const tsEslintEntry = path.resolve(competitorsDir, 'node_modules/typescript-eslint/dist/index.js');
    fs.writeFileSync(
      eslintCfg,
      `import tseslint from ${JSON.stringify(tsEslintEntry)};
export default [
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: process.env.PULSEC_ESLINT_TSCONFIG || './tsconfig.json',
        tsconfigRootDir: process.cwd(),
      },
    },
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules: {
      'no-debugger': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
    },
  },
];
`,
    );
  }
  return { cfgDir, oxlintCfg, eslintCfg };
}

/**
 * The environment of every spawned tool. An inherited PULSEC_C_V2 would pick the pulsec engine behind the benchmark's back:
 * `pulsecV2Only` compares an explicit --v2 run with the timed one, so the timed one has to use the default engine.
 */
export function benchEnv(env = process.env) {
  // Windows treats variable names without regard to case.
  return Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== 'PULSEC_C_V2'));
}

/** Build the runners for one staged project. Each call runs the tool once, validates its output and returns timing. */
function lintRunners(stageDir, stage, configs) {
  // Run the npm launchers of every competitor, including the tsgolint one, on the current Node executable.
  const env = { ...benchEnv(), PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}` };
  const runner = (tool, cmd, args, extraEnv = {}) => () => {
    const run = runTimed(cmd, args, { cwd: stageDir, env: { ...env, ...extraEnv } });
    return { ms: run.ms, ...validateLintRun(tool, run, { files: stage.files, dir: stageDir, declarations: stage.declarations }) };
  };
  const runners = {};
  const pulsec = (...flags) => runner('pulsec', lintBinary, ['lint', ...flags, '-p', stage.tsconfig, '--json'], { PULSEC_NATIVE_STATS: '1' });
  runners.pulsec = pulsec();
  const biome = binPath('biome');
  if (biome) {
    runners.biome = runner('biome', biome, [
      'lint', '--config-path', configs.cfgDir, '--reporter=json', '--max-diagnostics=none', ...stage.files,
    ]);
  }
  const oxlint = binPath('oxlint');
  if (oxlint) {
    const tsgolint = binPath('tsgolint');
    if (!tsgolint) throw new Error('oxlint --type-aware needs oxlint-tsgolint in --competitors-dir');
    // oxlint looks for tsgolint from the working directory, which is not the directory it was installed in.
    runners.oxlint = runner('oxlint', oxlint, ['--type-aware', '-c', configs.oxlintCfg, '--format=json', ...stage.files], {
      OXLINT_TSGOLINT_PATH: tsgolint,
    });
    const tsrsLint = binPath('tsrs-lint');
    if (tsrsLint) {
      runners['oxlint-tsrs'] = runner('oxlint-tsrs', oxlint, ['--type-aware', '-c', configs.oxlintCfg, '--format=json', ...stage.files], {
        OXLINT_TSGOLINT_PATH: tsrsLint,
      });
    }
  }
  const eslintBin = binPath('eslint');
  const eslint = eslintBin && runner('eslint', eslintBin, [
    '--config', configs.eslintCfg, '--no-ignore', '--format', 'json', ...stage.files,
  ], { PULSEC_ESLINT_TSCONFIG: `./${stage.tsconfig}` });
  // An explicit --v2 disables the fallback to the v1 engine.
  return { runners, eslint, pulsecV2: pulsec('--v2') };
}

/** Positive control: every tool must report a known debugger statement and a promise that needs type information. */
function verifyLintersDetectFindings(ts, cfgDir, configs) {
  const dir = path.join(cfgDir, 'canary');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'dep.ts'), 'export async function work(): Promise<void> {}\n');
  fs.writeFileSync(path.join(dir, 'main.ts'), "import { work } from './dep';\nwork();\ndebugger;\n");
  fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true, noEmit: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', types: [] },
  }));
  const target = path.join(cfgDir, 'canary-stage');
  const stage = prepareLintStage(ts, { name: 'canary', dir, tsconfig: 'tsconfig.json', target });
  const { runners, eslint } = lintRunners(target, stage, configs);
  for (const [tool, run] of Object.entries({ ...runners, ...(eslint ? { eslint } : {}) })) {
    const { rules } = run();
    if (rules['no-debugger'] !== 1 || rules['no-floating-promises'] !== 1) {
      throw new Error(`${tool} missed the positive control: ${JSON.stringify(rules)}`);
    }
  }
}

function main() {
  const tsgo = resolveCompiler(argValue('--tsgo'), argValue('--ts7-dir', rootDir));
  if (!fs.existsSync(tsgo)) throw new Error(`Pass --tsgo <path> (missing ${tsgo})`);
  const tsrs = binPath('tsrs');
  const referenceVersion = compilerVersion(tsgo);
  if (!fs.existsSync(binary)) {
    throw new Error(`pulsec-check-c binary not found at ${binary}`);
  }
  if (!fs.existsSync(lintBinary)) {
    throw new Error(`pulsec lint binary not found at ${lintBinary}`);
  }
  const ts = loadTypeScriptApi();
  const names = argValue('--projects')?.split(',');
  const specs = (process.argv.includes('--wave1') ? wave1 : FIXTURES).filter((spec) => !names || names.includes(spec.name));
  const unknown = names?.filter((name) => !specs.some((spec) => spec.name === name)) ?? [];
  if (unknown.length || !specs.length) throw new Error(`Unknown --projects: ${unknown.join(', ')}`);

  fs.mkdirSync(fixturesDir, { recursive: true });
  const canonicalFixturesDir = fs.realpathSync(fixturesDir);

  const results = {
    meta: {
      platform: `${process.platform}-${process.arch}`,
      cpus: os.cpus().length,
      rounds,
      eslintRounds,
      versions: {
        typescript: referenceVersion,
        tsrs: pkgVersion('tsrs'),
        biome: pkgVersion('@biomejs/biome'),
        oxlint: pkgVersion('oxlint'),
        'oxlint-tsgolint': pkgVersion('oxlint-tsgolint'),
        eslint: pkgVersion('eslint'),
        'typescript-eslint': pkgVersion('typescript-eslint'),
      },
    },
    projects: [],
  };

  // Shared linter configs and the staged lint projects. tsconfig discovery needs the path without symlinks.
  const cfgDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-check-bench-cfg-')));
  try {
    const configs = writeLintConfigs(cfgDir);
    verifyLintersDetectFindings(ts, cfgDir, configs);

    for (const spec of specs) {
      const dir = ensureFixture(spec, canonicalFixturesDir);
      const tsconfigPath = path.join(dir, spec.tsconfig);

      function measure(cmd, args) {
        const run = runTimed(cmd, args, { env: benchEnv() });
        if (run.status !== 0) {
          throw new Error(`${cmd} failed on ${spec.name} (rc=${run.status}): ${run.stderr || run.stdout}`);
        }
        return run.ms;
      }
      const checkRunners = {
        pulsec: () => measure(binary, ['check', '-p', tsconfigPath]),
        tsgo: () => measure(tsgo, ['--noEmit', '-p', tsconfigPath]),
      };
      if (tsrs) {
        const tsrsRun = () => measure(tsrs, ['--noEmit', '-p', tsconfigPath]);
        try {
          tsrsRun(); // warmup + clean-exit check
          checkRunners.tsrs = tsrsRun;
        } catch (error) {
          console.warn(`[check-bench] ${spec.name}: tsrs failed check (skipping tsrs for this fixture): ${error.message.slice(0, 300)}`);
        }
      }
      checkRunners.pulsec();
      checkRunners.tsgo();
      // Interleaved check benchmark
      const checkTimes = Object.fromEntries(Object.keys(checkRunners).map((k) => [k, []]));
      const checkTools = Object.keys(checkRunners);
      for (let i = 0; i < rounds; i++) {
        for (const tool of rotated(checkTools, i)) {
          checkTimes[tool].push(checkRunners[tool]());
        }
      }
      const checkPulsec = checkTimes.pulsec;
      const checkTsgo = checkTimes.tsgo;
      const checkTsrs = checkTimes.tsrs ?? null;

      const stageDir = path.join(cfgDir, 'projects', spec.name);
      const stage = prepareLintStage(ts, {
        name: spec.name, dir, tsconfig: spec.lintTsconfig ?? spec.tsconfig, target: stageDir,
        dropBiomeSuppressions: spec.dropBiomeSuppressions,
      });
      const { runners, eslint, pulsecV2 } = lintRunners(stageDir, stage, configs);
      const findings = {};
      const times = {};
      const runLint = (tool, run) => {
        let result;
        try {
          result = run();
        } catch (cause) {
          throw new Error(`Lint failed on ${spec.name}: ${cause.message}`);
        }
        findings[tool] ??= result.findings;
        if (findings[tool] !== result.findings) {
          throw new Error(`${tool} is unstable on ${spec.name}: ${findings[tool]} then ${result.findings} findings`);
        }
        return result.ms;
      };
      const tools = [];
      for (const tool of Object.keys(runners)) {
        if (tool === 'oxlint-tsrs') {
          try {
            runLint(tool, runners[tool]); // warmup
            times[tool] = [];
            tools.push(tool);
          } catch (error) {
            console.warn(`[check-bench] ${spec.name}: oxlint-tsrs failed lint (skipping oxlint-tsrs for this fixture): ${error.message.slice(0, 300)}`);
          }
          continue;
        }
        runLint(tool, runners[tool]); // warmup
        times[tool] = [];
        tools.push(tool);
      }
      let pulsecV2Only = true;
      try {
        pulsecV2Only = pulsecV2().findings === findings.pulsec;
      } catch (error) {
        pulsecV2Only = false;
        console.warn(`[check-bench] ${spec.name}: pulsec needs the v1 lint engine: ${error.message.slice(0, 500)}`);
      }
      for (let i = 0; i < rounds; i++) {
        for (const tool of rotated(tools, i)) times[tool].push(runLint(tool, runners[tool]));
      }

      // Optional ESLint + typescript-eslint benchmark on representative projects
      if (eslint && spec.eslint) {
        runLint('eslint', eslint);
        times.eslint = Array.from({ length: eslintRounds }, () => runLint('eslint', eslint));
      }
      fs.rmSync(stageDir, { recursive: true, force: true });

      const lintMs = (tool) => (times[tool]?.length ? median(times[tool]) : null);
      const entry = {
        name: spec.name,
        checkPulsecMs: median(checkPulsec),
        checkTsgoMs: median(checkTsgo),
        checkTsrsMs: checkTsrs ? median(checkTsrs) : null,
        lintFiles: stage.files.length,
        lintPulsecMs: lintMs('pulsec'),
        lintBiomeMs: lintMs('biome'),
        lintOxlintMs: lintMs('oxlint'),
        lintOxlintTsrsMs: lintMs('oxlint-tsrs'),
        lintEslintMs: lintMs('eslint'),
        findings,
        pulsecV2Only,
      };
      results.projects.push(entry);
      const lintLog = (label, tool, ms) => (ms == null ? '' : ` ${label}=${ms.toFixed(1)}ms/${findings[tool]}`);
      const tsrsCheckLog = entry.checkTsrsMs == null ? '' : ` vs tsrs=${entry.checkTsrsMs.toFixed(1)}ms (${(entry.checkTsrsMs / entry.checkPulsecMs).toFixed(2)}x)`;
      console.log(
        `[check-bench] ${spec.name}: check=${entry.checkPulsecMs.toFixed(1)}ms vs tsc ${referenceVersion}=${entry.checkTsgoMs.toFixed(1)}ms (${(entry.checkTsgoMs / entry.checkPulsecMs).toFixed(2)}x)${tsrsCheckLog} | ` +
          `lint (${entry.lintFiles} files, ms/findings)` +
          lintLog('pulsec', 'pulsec', entry.lintPulsecMs) +
          lintLog('biome', 'biome', entry.lintBiomeMs) +
          lintLog('oxlint-TA', 'oxlint', entry.lintOxlintMs) +
          lintLog('oxlint-tsrs', 'oxlint-tsrs', entry.lintOxlintTsrsMs) +
          lintLog('eslint', 'eslint', entry.lintEslintMs) +
          (pulsecV2Only ? '' : ' (pulsec used v1)'),
      );
    }

    const md = [];
    md.push(`## @pulsec/check & Type-Aware Lint Benchmarks (${results.meta.platform}, ${results.meta.cpus} CPUs, ${rounds} rounds median)`);
    md.push('');
    const v = results.meta.versions;
    const verParts = Object.entries(v)
      .filter(([, val]) => val)
      .map(([k, val]) => `\`${k}@${val}\``);
    if (verParts.length) {
      md.push(`Competitors: ${verParts.join(', ')} (same 2 rules: \`no-debugger\` + \`no-floating-promises\`).`);
      md.push('');
    }

    const tsLabel = v.typescript ? `tsc ${v.typescript}` : 'tsgo';
    const hasTsrs = results.projects.some((p) => p.checkTsrsMs != null);
    const hasOxlintTsrs = results.projects.some((p) => p.lintOxlintTsrsMs != null);
    md.push(`### Type Check (\`pulsec-check-c check\` vs \`${tsLabel}\`${hasTsrs ? ` / \`tsrs ${v.tsrs ?? ''}\`` : ''}, zero errors required)`);
    md.push('');
    if (hasTsrs) {
      md.push(`| Project | \`pulsec\` (ms) | \`${tsLabel}\` (ms) | \`tsrs\` (ms) | vs \`${tsLabel}\` | vs \`tsrs\` |`);
      md.push('| --- | ---: | ---: | ---: | ---: | ---: |');
      for (const p of results.projects) {
        const tsrsCell = p.checkTsrsMs == null ? '-' : p.checkTsrsMs.toFixed(1);
        const tsrsRatio = p.checkTsrsMs == null ? '-' : `**${(p.checkTsrsMs / p.checkPulsecMs).toFixed(2)}x**`;
        md.push(
          `| \`${p.name}\` | **${p.checkPulsecMs.toFixed(1)}** | ${p.checkTsgoMs.toFixed(1)} | ${tsrsCell} | **${(p.checkTsgoMs / p.checkPulsecMs).toFixed(2)}x** | ${tsrsRatio} |`,
        );
      }
    } else {
      md.push(`| Project | \`pulsec\` (ms) | \`${tsLabel}\` (ms) | Speedup |`);
      md.push('| --- | ---: | ---: | ---: |');
      for (const p of results.projects) {
        md.push(
          `| \`${p.name}\` | **${p.checkPulsecMs.toFixed(1)}** | ${p.checkTsgoMs.toFixed(1)} | **${(p.checkTsgoMs / p.checkPulsecMs).toFixed(2)}x** |`,
        );
      }
    }
    md.push('');

    md.push('### Type-Aware Lint (`no-debugger` + `no-floating-promises`)');
    md.push('');
    md.push('Every tool lints the same files under the same tsconfig, and every run is checked for completeness. Each cell shows milliseconds / reported findings. `v2 only` tells whether pulsec finished without its v1 engine.');
    md.push('');
    if (hasOxlintTsrs) {
      md.push('| Project | Files | `pulsec` | `Biome` | `oxlint-TA` | `oxlint-tsrs` | `ESLint` | vs `Biome` | vs `oxlint-TA` | vs `oxlint-tsrs` | vs `ESLint` | v2 only |');
      md.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |');
      for (const p of results.projects) {
        const fmt = (val, tool) => (val == null ? '-' : `${val.toFixed(1)} / ${p.findings[tool]}`);
        const ratio = (val) => (val == null ? '-' : `**${(val / p.lintPulsecMs).toFixed(2)}x**`);
        md.push(
          `| \`${p.name}\` | ${p.lintFiles} | **${p.lintPulsecMs.toFixed(1)}** / ${p.findings.pulsec} | ${fmt(p.lintBiomeMs, 'biome')} | ${fmt(p.lintOxlintMs, 'oxlint')} | ${fmt(p.lintOxlintTsrsMs, 'oxlint-tsrs')} | ${fmt(p.lintEslintMs, 'eslint')} | ${ratio(p.lintBiomeMs)} | ${ratio(p.lintOxlintMs)} | ${ratio(p.lintOxlintTsrsMs)} | ${ratio(p.lintEslintMs)} | ${p.pulsecV2Only ? 'yes' : 'no'} |`,
        );
      }
    } else {
      md.push('| Project | Files | `pulsec` | `Biome` | `oxlint-TA` | `ESLint` | vs `Biome` | vs `oxlint-TA` | vs `ESLint` | v2 only |');
      md.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |');
      for (const p of results.projects) {
        const fmt = (val, tool) => (val == null ? '-' : `${val.toFixed(1)} / ${p.findings[tool]}`);
        const ratio = (val) => (val == null ? '-' : `**${(val / p.lintPulsecMs).toFixed(2)}x**`);
        md.push(
          `| \`${p.name}\` | ${p.lintFiles} | **${p.lintPulsecMs.toFixed(1)}** / ${p.findings.pulsec} | ${fmt(p.lintBiomeMs, 'biome')} | ${fmt(p.lintOxlintMs, 'oxlint')} | ${fmt(p.lintEslintMs, 'eslint')} | ${ratio(p.lintBiomeMs)} | ${ratio(p.lintOxlintMs)} | ${ratio(p.lintEslintMs)} | ${p.pulsecV2Only ? 'yes' : 'no'} |`,
        );
      }
    }
    md.push('');

    const mdText = md.join('\n');
    if (summaryPath) {
      fs.appendFileSync(summaryPath, mdText);
    }
    if (jsonPath) {
      fs.writeFileSync(jsonPath, JSON.stringify(results, null, 2) + '\n');
    }
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) main();
