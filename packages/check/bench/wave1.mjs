// Pinned inputs shared by the benchmark and the native checker smoke gate.
export const wave1 = [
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
