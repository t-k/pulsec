#!/usr/bin/env node
/**
 * CI benchmark comparing `@pulsec/check` (`pulsec-native`) against:
 *   - `tsgo` (`pulsec-native --reference`) on `check` and `lint`, with byte-for-byte parity checks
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

const binary = path.resolve(argValue('--binary', path.join(rootDir, 'packages/check/build/pulsec-native')));
const lintBinary = path.resolve(argValue('--lint-binary', binary));
const competitorsDir = argValue('--competitors-dir');
const fixturesDir = path.resolve(argValue('--fixtures-dir', path.join(os.tmpdir(), 'pulsec-check-bench-fixtures')));
const rounds = Number.parseInt(argValue('--rounds', '5'), 10);
const eslintRounds = Number.parseInt(argValue('--eslint-rounds', '3'), 10);
const summaryPath = argValue('--summary');
const jsonPath = argValue('--json');

const FIXTURES = [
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
        exclude: ['src/dialect/postgres/**', 'src/dialect/mysql/**', 'src/dialect/sqlite/**', 'src/dialect/mssql/**', 'src/migration/file-migration-provider.ts'],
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
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      if (r.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed for ${spec.name}: ${r.stderr || r.stdout}`);
      }
    };
    runGit(['init', '-q']);
    runGit(['remote', 'add', 'origin', spec.repo]);
    runGit(['fetch', '--depth', '1', '-q', 'origin', spec.sha]);
    runGit(['checkout', '-q', '--detach', 'FETCH_HEAD']);
  }
  if (spec.extraFiles) {
    for (const [rel, content] of Object.entries(spec.extraFiles)) {
      const dst = path.join(dir, rel);
      if (!fs.existsSync(dst)) {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, content);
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

if (!fs.existsSync(binary)) {
  throw new Error(`pulsec-native binary not found at ${binary}`);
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

const results = {
  meta: {
    platform: `${process.platform}-${process.arch}`,
    cpus: os.cpus().length,
    rounds,
    eslintRounds,
    versions: {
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

    // 1. Check stats + parity verification
    const statsRun = runTimed(binary, ['check', '-p', tsconfigPath], {
      env: { ...process.env, PULSEC_NATIVE_STATS: '1' },
    });
    let stats = {};
    for (const line of statsRun.stderr.split(/\r?\n/)) {
      if (line.trim().startsWith('{')) {
        try {
          stats = JSON.parse(line.trim());
        } catch {
          // ignore non-JSON stderr lines
        }
      }
    }

    const refCheckRun = runTimed(binary, ['check', '--reference', '-p', tsconfigPath]);
    const checkRun = runTimed(binary, ['check', '-p', tsconfigPath]);
    const checkParity = checkRun.status === refCheckRun.status && checkRun.stdout === refCheckRun.stdout;
    if (!checkParity) {
      throw new Error(
        `Check parity mismatch on ${spec.name}: pulsec rc=${checkRun.status} vs tsgo rc=${refCheckRun.status}`,
      );
    }

    // Interleaved check benchmark
    const checkPulsec = [];
    const checkTsgo = [];
    for (let i = 0; i < rounds; i++) {
      if (i % 2 === 0) {
        checkPulsec.push(runTimed(binary, ['check', '-p', tsconfigPath]).ms);
        checkTsgo.push(runTimed(binary, ['check', '--reference', '-p', tsconfigPath]).ms);
      } else {
        checkTsgo.push(runTimed(binary, ['check', '--reference', '-p', tsconfigPath]).ms);
        checkPulsec.push(runTimed(binary, ['check', '-p', tsconfigPath]).ms);
      }
    }

    // 2. Lint parity verification + interleaved benchmark
    const refLintRun = runTimed(binary, ['lint', '--reference', '-p', tsconfigPath]);
    const lintRun = runTimed(lintBinary, ['lint', '-p', tsconfigPath], {
      env: { ...process.env, PULSEC_NATIVE_STATS: '1' },
    });
    const lintParity = lintRun.status === refLintRun.status && lintRun.stdout === refLintRun.stdout;
    if (!lintParity) {
      throw new Error(
        `Lint parity mismatch on ${spec.name}: pulsec rc=${lintRun.status} vs tsgo rc=${refLintRun.status}`,
      );
    }

    // Warmup external linters once
    if (biomeBin) {
      runTimed(biomeBin, ['lint', '--config-path', cfgDir, spec.lintTarget], { cwd: dir });
    }
    if (oxlintBin) {
      runTimed(oxlintBin, ['--type-aware', '-c', oxlintCfg, spec.lintTarget], { cwd: dir });
    }

    const lintPulsec = [];
    const lintTsgo = [];
    const lintBiome = [];
    const lintOxlint = [];
    for (let i = 0; i < rounds; i++) {
      lintPulsec.push(runTimed(lintBinary, ['lint', '-p', tsconfigPath]).ms);
      lintTsgo.push(runTimed(binary, ['lint', '--reference', '-p', tsconfigPath]).ms);
      if (biomeBin) {
        lintBiome.push(runTimed(biomeBin, ['lint', '--config-path', cfgDir, spec.lintTarget], { cwd: dir }).ms);
      }
      if (oxlintBin) {
        lintOxlint.push(runTimed(oxlintBin, ['--type-aware', '-c', oxlintCfg, spec.lintTarget], { cwd: dir }).ms);
      }
    }

    // 3. Optional ESLint + typescript-eslint benchmark on representative projects
    let eslintMs = null;
    if (eslintBin && spec.eslint) {
      const eslintEnv = { ...process.env, PULSEC_ESLINT_TSCONFIG: './' + spec.tsconfig };
      const warm = runTimed(eslintBin, ['--config', eslintCfg, '--no-ignore', spec.lintTarget], { cwd: dir, env: eslintEnv });
      if (warm.status === 2) {
        throw new Error(`ESLint failed (rc=2) on ${spec.name}: ${warm.stderr || warm.stdout}`);
      }
      const esTimes = [];
      for (let i = 0; i < eslintRounds; i++) {
        esTimes.push(runTimed(eslintBin, ['--config', eslintCfg, '--no-ignore', spec.lintTarget], { cwd: dir, env: eslintEnv }).ms);
      }
      eslintMs = median(esTimes);
    }

    const entry = {
      name: spec.name,
      shared: stats.Shared ?? null,
      fullFallback: stats.FullFallback ?? null,
      checkPulsecMs: median(checkPulsec),
      checkTsgoMs: median(checkTsgo),
      lintPulsecMs: median(lintPulsec),
      lintTsgoMs: median(lintTsgo),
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

  md.push('### Type Check (`pulsec-native check` vs `tsgo`, 100% diagnostic parity)');
  md.push('');
  md.push('| Project | `pulsec` (ms) | `tsgo` (ms) | Speedup | Shared | FullFallback |');
  md.push('| --- | ---: | ---: | ---: | ---: | ---: |');
  for (const p of results.projects) {
    md.push(
      `| \`${p.name}\` | **${p.checkPulsecMs.toFixed(1)}** | ${p.checkTsgoMs.toFixed(1)} | **${(p.checkTsgoMs / p.checkPulsecMs).toFixed(2)}x** | ${p.shared ?? '-'} | ${p.fullFallback ?? '-'} |`,
    );
  }
  md.push('');

  md.push('### Type-Aware Lint (`no-debugger` + `no-floating-promises`)');
  md.push('');
  md.push('| Project | `pulsec` (ms) | `tsgo` (ms) | `Biome` (ms) | `oxlint-TA` (ms) | `ESLint` (ms) | vs `Biome` | vs `oxlint-TA` | vs `ESLint` |');
  md.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const p of results.projects) {
    const fmt = (val) => (val == null ? '-' : val.toFixed(1));
    const ratio = (val) => (val == null ? '-' : `**${(val / p.lintPulsecMs).toFixed(2)}x**`);
    md.push(
      `| \`${p.name}\` | **${p.lintPulsecMs.toFixed(1)}** | ${fmt(p.lintTsgoMs)} | ${fmt(p.lintBiomeMs)} | ${fmt(p.lintOxlintMs)} | ${fmt(p.lintEslintMs)} | ${ratio(p.lintBiomeMs)} | ${ratio(p.lintOxlintMs)} | ${ratio(p.lintEslintMs)} |`,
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
