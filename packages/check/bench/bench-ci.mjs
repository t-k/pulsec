#!/usr/bin/env node
/**
 * CI benchmark comparing `@pulsec/check` (`pulsec-check-c`) against:
 *   - standalone tsgo on clean check fixtures (both must exit successfully)
 *   - `@biomejs/biome` (`suspicious/noDebugger` + `nursery/noFloatingPromises`)
 *   - `oxlint --type-aware` (`oxlint-tsgolint`, `no-debugger` + `typescript/no-floating-promises`)
 *   - `eslint` + `typescript-eslint` (`no-debugger` + `@typescript-eslint/no-floating-promises`)
 *
 * Usage:
 *   node packages/check/bench/bench-ci.mjs \
 *     --competitors-dir /tmp/bench \
 *     --fixtures-dir /tmp/fixtures \
 *     --rounds 5 \
 *     --summary /tmp/summary.md \
 *     --json /tmp/results.json
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function argValue(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return fallback;
  return process.argv[idx + 1];
}

const binary = path.resolve(argValue('--binary', path.join(rootDir, 'packages/check/build/pulsec-check-c')));
const competitorsDir = argValue('--competitors-dir');
const lintBinary = path.resolve(argValue('--lint-binary', binary));
const tsgo = path.resolve(argValue('--tsgo', path.join(competitorsDir ?? rootDir, 'node_modules/.bin/tsc')));
const fixturesDir = path.resolve(argValue('--fixtures-dir', path.join(os.tmpdir(), 'pulsec-check-bench-fixtures')));
const rounds = Number.parseInt(argValue('--rounds', '5'), 10);
const eslintRounds = Number.parseInt(argValue('--eslint-rounds', '3'), 10);
const summaryPath = argValue('--summary');
const jsonPath = argValue('--json');

const FIXTURES = [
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
    lintTarget: 'src',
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
    lintTarget: 'src',
    eslint: false,
  },
  {
    name: 'ts-pattern',
    repo: 'https://github.com/gvergnaud/ts-pattern.git',
    sha: '05e20b6698228090ed3d86039db75a81eca2a673',
    tsconfig: 'tsconfig.json',
    lintTarget: 'src',
    eslint: false,
  },
  {
    name: 'jose',
    repo: 'https://github.com/panva/jose.git',
    sha: '58bb92ae61193d83eb6cb7dc4a538b435d9eb822',
    tsconfig: 'tsconfig.json',
    lintTarget: 'src',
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
    lintTarget: 'src',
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
    lintTarget: 'packages/zod/src',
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
    lintTarget: 'src',
    eslint: false,
  },
  {
    name: 'kysely',
    repo: 'https://github.com/kysely-org/kysely.git',
    sha: '5f4c40d288e083e2db6fd011ea859f0969671eaf',
    tsconfig: 'tsconfig.pulsec.json',
    lintTsconfig: 'tsconfig.lint.json',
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
      'tsconfig.lint.json': JSON.stringify({
        extends: './tsconfig.pulsec.json',
        exclude: [
          'src/dialect/mssql/mssql-adapter.ts',
          'src/dialect/mssql/mssql-driver.ts',
          'src/dialect/mssql/mssql-introspector.ts',
          'src/dialect/mssql/mssql-query-compiler.ts',
          'src/dialect/mysql/mysql-adapter.ts',
          'src/dialect/mysql/mysql-driver.ts',
          'src/dialect/mysql/mysql-introspector.ts',
          'src/dialect/postgres/postgres-adapter.ts',
          'src/dialect/postgres/postgres-driver.ts',
          'src/dialect/postgres/postgres-introspector.ts',
          'src/dialect/sqlite/sqlite-introspector.ts',
        ],
      }, null, 2),
    },
    lintTarget: 'src',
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
    lintTarget: 'src',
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
    lintTarget: 'src',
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
    lintTarget: 'src',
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
    lintTarget: 'src',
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
    lintTarget: 'src',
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
    lintTarget: 'test/ts',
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
    lintTarget: 'library/src',
    eslint: false,
  },
  {
    name: 'hono',
    repo: 'https://github.com/honojs/hono.git',
    sha: 'f6e5ce1473781ffa1fa245c78c4767a78988515c',
    tsconfig: 'tsconfig.build.json',
    npmPackages: ['@types/node@24.13.6', 'undici-types@7.18.2'],
    lintTarget: 'src',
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
    lintTarget: 'packages/server/src',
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
    lintTarget: 'src',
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
    lintTarget: 'src/vanilla.ts',
    eslint: false,
  },
  {
    name: 'p-queue',
    repo: 'https://github.com/sindresorhus/p-queue.git',
    sha: '7f272ab5ff2254c0dc2537b7977e88ede1cd55e8',
    npmPackages: ['@types/node@24.13.6'],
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
          types: ['node'],
        },
        include: ['source/**/*.ts'],
      }, null, 2),
    },
    lintTarget: 'source',
    eslint: false,
  },
  {
    name: 'ky',
    repo: 'https://github.com/sindresorhus/ky.git',
    sha: '1feef4d0774c3704a5bf1e36f3c9f4e10367b72a',
    npmPackages: ['@type-challenges/utils@0.1.1'],
    tsconfig: 'tsconfig.pulsec.json',
    extraFiles: {
      'tsconfig.pulsec.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          lib: ['ES2022', 'DOM', 'DOM.Iterable'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
        include: ['source/**/*.ts'],
      }, null, 2),
    },
    lintTarget: 'source',
    eslint: false,
  },
  {
    name: 'solid',
    repo: 'https://github.com/solidjs/solid.git',
    sha: '761f89fe2e71fdfdfef8ad16e2abf363f6e28775',
    tsconfig: 'tsconfig.pulsec.json',
    extraFiles: {
      'tsconfig.pulsec.json': JSON.stringify({
        compilerOptions: {
          target: 'ESNext',
          lib: ['ESNext', 'DOM'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
        files: ['packages/solid/src/reactive/scheduler.ts'],
      }, null, 2),
    },
    lintTarget: 'packages/solid/src/reactive/scheduler.ts',
    eslint: false,
  },
];

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function runTimed(cmd, args, opts = {}) {
  const t0 = process.hrtime.bigint();
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    ...opts,
  });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return { ms, status: res.status ?? -1, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function ensureFixture(spec) {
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
  const p = path.join(competitorsDir, 'node_modules', '.bin', name);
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

if (!fs.existsSync(tsgo)) throw new Error(`Pass --tsgo <path> (missing ${tsgo})`);
if (!fs.existsSync(binary)) {
  throw new Error(`pulsec-check-c binary not found at ${binary}`);
}
if (!fs.existsSync(lintBinary)) {
  throw new Error(`pulsec lint binary not found at ${lintBinary}`);
}

fs.mkdirSync(fixturesDir, { recursive: true });
const canonicalFixturesDir = fs.realpathSync(fixturesDir);

// Write shared linter configs into a temp directory.
const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-check-bench-cfg-'));
const biomeCfg = path.join(cfgDir, 'biome.json');
fs.writeFileSync(
  biomeCfg,
  JSON.stringify(
    {
      $schema: 'https://biomejs.dev/schemas/2.0.0/schema.json',
      linter: {
        enabled: true,
        rules: {
          recommended: false,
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
  const tsEslintEntry = path.join(competitorsDir, 'node_modules/typescript-eslint/dist/index.js');
  fs.writeFileSync(
    eslintCfg,
    `import tseslint from ${JSON.stringify(tsEslintEntry)};
export default [
  {
    files: ['**/*.ts', '**/*.tsx'],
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

const biomeBin = binPath('biome');
const oxlintBin = binPath('oxlint');
const eslintBin = binPath('eslint');

function tsgoVersion() {
  const pkgPath = path.resolve(path.dirname(tsgo), '..', 'typescript', 'package.json');
  try {
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
  } catch {
    return pkgVersion('typescript');
  }
}

const results = {
  meta: {
    platform: `${process.platform}-${process.arch}`,
    cpus: os.cpus().length,
    rounds,
    eslintRounds,
    versions: {
      typescript: tsgoVersion(),
      biome: pkgVersion('@biomejs/biome'),
      oxlint: pkgVersion('oxlint'),
      'oxlint-tsgolint': pkgVersion('oxlint-tsgolint'),
      eslint: pkgVersion('eslint'),
      'typescript-eslint': pkgVersion('typescript-eslint'),
    },
  },
  projects: [],
};

try {
  for (const spec of FIXTURES) {
    const dir = ensureFixture(spec);
    const tsconfigPath = path.join(dir, spec.tsconfig);
    const lintTsconfigPath = path.join(dir, spec.lintTsconfig ?? spec.tsconfig);

    function measure(cmd, args, allowed = [0]) {
      const run = runTimed(cmd, args);
      if (!allowed.includes(run.status)) {
        throw new Error(`${cmd} failed on ${spec.name} (rc=${run.status}): ${run.stderr || run.stdout}`);
      }
      return run.ms;
    }
    const check = () => measure(binary, ['check', '-p', tsconfigPath]);
    const reference = () => measure(tsgo, ['--noEmit', '-p', tsconfigPath]);
    const lint = () => measure(lintBinary, ['lint', '-p', lintTsconfigPath], [0, 1]);
    check();
    reference();
    // Interleaved check benchmark
    const checkPulsec = [];
    const checkTsgo = [];
    for (let i = 0; i < rounds; i++) {
      if (i % 2 === 0) {
        checkPulsec.push(check());
        checkTsgo.push(reference());
      } else {
        checkTsgo.push(reference());
        checkPulsec.push(check());
      }
    }

    lint();

    // Warmup external linters once (0 = clean, 1 = findings; any other exit code is a runner/config failure)
    function checkLinterRun(label, res) {
      if (res.status !== 0 && res.status !== 1) {
        throw new Error(`${label} failed (rc=${res.status}) on ${spec.name}: ${res.stderr || res.stdout}`);
      }
      return res.ms;
    }
    if (biomeBin) {
      checkLinterRun('Biome', runTimed(biomeBin, ['lint', '--config-path', cfgDir, spec.lintTarget], { cwd: dir }));
    }
    if (oxlintBin) {
      checkLinterRun('oxlint', runTimed(oxlintBin, ['--type-aware', '-c', oxlintCfg, spec.lintTarget], { cwd: dir }));
    }

    const lintPulsec = [];
    const lintBiome = [];
    const lintOxlint = [];
    for (let i = 0; i < rounds; i++) {
      lintPulsec.push(lint());
      if (biomeBin) {
        lintBiome.push(checkLinterRun('Biome', runTimed(biomeBin, ['lint', '--config-path', cfgDir, spec.lintTarget], { cwd: dir })));
      }
      if (oxlintBin) {
        lintOxlint.push(checkLinterRun('oxlint', runTimed(oxlintBin, ['--type-aware', '-c', oxlintCfg, spec.lintTarget], { cwd: dir })));
      }
    }

    // 3. Optional ESLint + typescript-eslint benchmark on representative projects
    let eslintMs = null;
    if (eslintBin && spec.eslint) {
      const eslintEnv = { ...process.env, PULSEC_ESLINT_TSCONFIG: './' + spec.tsconfig };
      checkLinterRun('ESLint', runTimed(eslintBin, ['--config', eslintCfg, '--no-ignore', spec.lintTarget], { cwd: dir, env: eslintEnv }));
      const esTimes = [];
      for (let i = 0; i < eslintRounds; i++) {
        esTimes.push(checkLinterRun('ESLint', runTimed(eslintBin, ['--config', eslintCfg, '--no-ignore', spec.lintTarget], { cwd: dir, env: eslintEnv })));
      }
      eslintMs = median(esTimes);
    }

    const entry = {
      name: spec.name,
      checkPulsecMs: median(checkPulsec),
      checkTsgoMs: median(checkTsgo),
      lintPulsecMs: median(lintPulsec),
      lintBiomeMs: lintBiome.length ? median(lintBiome) : null,
      lintOxlintMs: lintOxlint.length ? median(lintOxlint) : null,
      lintEslintMs: eslintMs,
    };
    results.projects.push(entry);
    console.log(
      `[check-bench] ${spec.name}: check=${entry.checkPulsecMs.toFixed(1)}ms vs tsgo=${entry.checkTsgoMs.toFixed(1)}ms (${(entry.checkTsgoMs / entry.checkPulsecMs).toFixed(2)}x) | ` +
        `lint=${entry.lintPulsecMs.toFixed(1)}ms` +
        (entry.lintBiomeMs ? ` biome=${entry.lintBiomeMs.toFixed(1)}ms` : '') +
        (entry.lintOxlintMs ? ` oxlint-TA=${entry.lintOxlintMs.toFixed(1)}ms` : '') +
        (entry.lintEslintMs ? ` eslint=${entry.lintEslintMs.toFixed(1)}ms` : ''),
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
  md.push(`### Type Check (\`pulsec-check-c check\` vs \`${tsLabel}\`, zero errors required)`);
  md.push('');
  md.push(`| Project | \`pulsec\` (ms) | \`${tsLabel}\` (ms) | Speedup |`);
  md.push('| --- | ---: | ---: | ---: |');
  for (const p of results.projects) {
    md.push(
      `| \`${p.name}\` | **${p.checkPulsecMs.toFixed(1)}** | ${p.checkTsgoMs.toFixed(1)} | **${(p.checkTsgoMs / p.checkPulsecMs).toFixed(2)}x** |`,
    );
  }
  md.push('');

  md.push('### Type-Aware Lint (`no-debugger` + `no-floating-promises`)');
  md.push('');
  md.push('| Project | `pulsec` (ms) | `Biome` (ms) | `oxlint-TA` (ms) | `ESLint` (ms) | vs `Biome` | vs `oxlint-TA` | vs `ESLint` |');
  md.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const p of results.projects) {
    const fmt = (val) => (val == null ? '-' : val.toFixed(1));
    const ratio = (val) => (val == null ? '-' : `**${(val / p.lintPulsecMs).toFixed(2)}x**`);
    md.push(
      `| \`${p.name}\` | **${p.lintPulsecMs.toFixed(1)}** | ${fmt(p.lintBiomeMs)} | ${fmt(p.lintOxlintMs)} | ${fmt(p.lintEslintMs)} | ${ratio(p.lintBiomeMs)} | ${ratio(p.lintOxlintMs)} | ${ratio(p.lintEslintMs)} |`,
    );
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
