#!/usr/bin/env node
/**
 * Real-world corpus smoke gate for `@pulsec/check` (`pulsec-check-c`).
 *
 * Runs a single `pulsec-check-c check -p <tsconfig>` pass (exit 0 required)
 * across pinned real-world TypeScript repositories with concurrent workers
 * and reusable fixture clones.
 *
 * Usage:
 *   node scripts/corpus-smoke.mts [--all] [--projects mitt,ufo,superjson]
 *     [--concurrency 4] [--fixtures-dir /tmp/pulsec-corpus-smoke]
 *     [--binary packages/check/build/pulsec-check-c] [--json report.json]
 */
import { spawn } from 'node:child_process';
import { wave1 } from '../packages/check/bench/wave1.mts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const PROJECTS = [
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
  },
  {
    name: 'ts-pattern',
    repo: 'https://github.com/gvergnaud/ts-pattern.git',
    sha: '05e20b6698228090ed3d86039db75a81eca2a673',
    tsconfig: 'tsconfig.json',
  },
  {
    name: 'jose',
    repo: 'https://github.com/panva/jose.git',
    sha: '58bb92ae61193d83eb6cb7dc4a538b435d9eb822',
    tsconfig: 'tsconfig.json',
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
  },
  {
    name: 'hono',
    repo: 'https://github.com/honojs/hono.git',
    sha: 'f6e5ce1473781ffa1fa245c78c4767a78988515c',
    tsconfig: 'tsconfig.build.json',
    npmPackages: ['@types/node@24.13.6', 'undici-types@7.18.2'],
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
  },
  {
    name: 'zustand',
    repo: 'https://github.com/pmndrs/zustand.git',
    sha: 'e76346b36c1e29e4de747996748fda3b22cda6d9',
    tsconfig: 'tsconfig.pulsec.json',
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
    },
  },
  ...wave1,
];

// Fast representative default subset covering small/medium/large, JSX/TSX,
// strict narrowing, node16/bundler module resolution, and path aliases.
export const DEFAULT_PROJECT_NAMES = [
  'mitt',
  'ufo',
  'ts-pattern',
  'immer',
  'preact',
  'superjson',
  'zustand',
  'zod',
];

const UNTRUSTED_REPO_PATHS = [
  '.git/hooks',
  '.claude',
  '.codex',
  '.cursor',
  '.husky',
  'AGENTS.md',
  'CLAUDE.md',
];

export function selectProjects({ all = false, projects = null } = {}) {
  if (projects && projects.length > 0) {
    const byName = new Map(PROJECTS.map((p) => [p.name, p]));
    const selected = [];
    for (const name of projects) {
      const spec = byName.get(name);
      if (!spec) {
        throw new Error(
          `Unknown project "${name}". Available: ${PROJECTS.map((p) => p.name).join(', ')}`,
        );
      }
      selected.push(spec);
    }
    return selected;
  }
  if (all) {
    return [...PROJECTS];
  }
  const defaultSet = new Set(DEFAULT_PROJECT_NAMES);
  return PROJECTS.filter((p) => defaultSet.has(p.name));
}

function spawnAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const t0 = process.hrtime.bigint();
    const child = spawn(cmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...opts,
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      resolve({
        status: code ?? -1,
        ms,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

async function runGit(args, cwd, projectName) {
  const res = await spawnAsync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
    { cwd },
  );
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed for ${projectName}: ${(res.stderr || res.stdout).trim()}`);
  }
  return res;
}

async function ensureFixture(spec, canonicalFixturesDir) {
  const dir = path.join(canonicalFixturesDir, spec.name);
  const shaMarker = path.join(dir, '.pulsec-corpus-sha');
  const alreadyPinned =
    fs.existsSync(path.join(dir, 'package.json')) &&
    fs.existsSync(shaMarker) &&
    fs.readFileSync(shaMarker, 'utf8').trim() === spec.sha;

  if (!alreadyPinned) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    await runGit(['init', '-q'], dir, spec.name);
    await runGit(['remote', 'add', 'origin', spec.repo], dir, spec.name);
    await runGit(['fetch', '--depth', '1', '-q', 'origin', spec.sha], dir, spec.name);
    await runGit(['checkout', '-q', '--detach', 'FETCH_HEAD'], dir, spec.name);
    for (const rel of UNTRUSTED_REPO_PATHS) {
      fs.rmSync(path.join(dir, rel), { recursive: true, force: true });
    }
    fs.writeFileSync(shaMarker, `${spec.sha}\n`);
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
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `pulsec-smoke-npm-${spec.name}-`));
      try {
        const res = await spawnAsync(
          'npm',
          ['install', '--no-audit', '--no-fund', '--ignore-scripts', ...spec.npmPackages],
          { cwd: tmp },
        );
        if (res.status !== 0) {
          throw new Error(`npm install failed for ${spec.name}: ${(res.stderr || res.stdout).trim()}`);
        }
        fs.cpSync(path.join(tmp, 'node_modules'), nmDir, { recursive: true });
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  }

  return dir;
}

async function runProject(spec, { binary, canonicalFixturesDir }) {
  const dir = await ensureFixture(spec, canonicalFixturesDir);
  const tsconfigPath = path.join(dir, spec.tsconfig);
  const res = await spawnAsync(binary, ['check', '-p', tsconfigPath]);
  return {
    name: spec.name,
    sha: spec.sha,
    ok: res.status === 0,
    status: res.status,
    ms: res.ms,
    output: (res.stderr || res.stdout || '').trim(),
  };
}

async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  }

  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

function parseArgs(argv) {
  const opts = {
    all: false,
    projects: null,
    concurrency: 4,
    fixturesDir: path.join(os.tmpdir(), 'pulsec-corpus-smoke-fixtures'),
    binary: path.join(rootDir, 'packages/check/build/pulsec-check-c'),
    json: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--all') {
      opts.all = true;
    } else if (arg === '--projects' && i + 1 < argv.length) {
      opts.projects = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg === '--concurrency' && i + 1 < argv.length) {
      opts.concurrency = Number.parseInt(argv[++i], 10);
      if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1) {
        throw new Error(`Invalid --concurrency value: ${argv[i]}`);
      }
    } else if (arg === '--fixtures-dir' && i + 1 < argv.length) {
      opts.fixturesDir = argv[++i];
    } else if (arg === '--binary' && i + 1 < argv.length) {
      opts.binary = argv[++i];
    } else if (arg === '--json' && i + 1 < argv.length) {
      opts.json = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        'Usage: node scripts/corpus-smoke.mts [options]',
        '',
        'Options:',
        `  --all                  Run all ${PROJECTS.length} pinned real-world projects`,
        '  --projects <a,b,c>     Run specific comma-separated projects',
        '  --concurrency <n>      Number of concurrent workers (default: 4)',
        '  --fixtures-dir <dir>   Directory to cache cloned fixtures',
        '  --binary <path>        Path to pulsec-check-c binary',
        '  --json <path>          Write JSON summary to file',
        '  -h, --help             Show this help message',
      ].join('\n'),
    );
    return;
  }

  const binary = path.resolve(opts.binary);
  if (!fs.existsSync(binary)) {
    throw new Error(`pulsec-check-c binary not found at ${binary}. Build it with: (cd packages/check/c-native && node build.mjs)`);
  }

  const selected = selectProjects({ all: opts.all, projects: opts.projects });
  fs.mkdirSync(opts.fixturesDir, { recursive: true });
  const canonicalFixturesDir = fs.realpathSync(opts.fixturesDir);

  const wallStart = process.hrtime.bigint();
  const results = await mapWithConcurrency(selected, opts.concurrency, async (spec) => {
    const r = await runProject(spec, { binary, canonicalFixturesDir });
    const statusLabel = r.ok ? 'PASS' : `FAIL (rc=${r.status})`;
    console.log(`[corpus-smoke] ${r.name}: ${statusLabel} (${r.ms.toFixed(1)}ms)`);
    if (!r.ok && r.output) {
      console.error(r.output.slice(0, 2000));
    }
    return r;
  });
  const wallMs = Number(process.hrtime.bigint() - wallStart) / 1e6;

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;

  if (opts.json) {
    const outPath = path.resolve(opts.json);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(
      outPath,
      JSON.stringify({ wallMs, passed, failed, total: results.length, projects: results }, null, 2),
    );
  }

  console.log(
    `[corpus-smoke] Summary: ${passed}/${results.length} passed in ${(wallMs / 1000).toFixed(2)}s ` +
      `(concurrency=${opts.concurrency})`,
  );

  if (failed > 0) {
    process.exit(1);
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    console.error(`[corpus-smoke] ERROR: ${err.message}`);
    process.exit(2);
  });
}
