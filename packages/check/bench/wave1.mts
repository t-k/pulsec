// Pinned inputs shared by the benchmark and the native checker smoke gate.
// These projects have additional entry points outside the current checker coverage.
// Use identical root files for external linters and both type checkers.
function scopedProject(name, repo, sha, files, options = {}) {
  return {
    name, repo, sha,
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
          ...options,
        },
        files,
      }, null, 2),
    },
    lintTarget: files,
    eslint: false,
  };
}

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
  scopedProject('yaml', 'https://github.com/eemeli/yaml.git', '528ef30d6ded4bd9f2c3521b670eb2b29d503c5c', [
    'src/parse/line-counter.ts', 'src/stringify/foldFlowLines.ts',
  ], { target: 'ESNext', lib: ['ESNext', 'DOM'], allowImportingTsExtensions: true }),
  scopedProject('date-fns', 'https://github.com/date-fns/date-fns.git', '313b902b9a72c64501074db9bc2b9897d2db5140', [
    'isDate', 'isExists', 'daysToWeeks', 'hoursToMilliseconds', 'hoursToMinutes', 'hoursToSeconds',
    'millisecondsToHours', 'millisecondsToMinutes', 'millisecondsToSeconds', 'minutesToHours',
    'minutesToMilliseconds', 'minutesToSeconds', 'monthsToQuarters', 'monthsToYears', 'quartersToMonths',
    'quartersToYears', 'secondsToHours', 'secondsToMilliseconds', 'secondsToMinutes', 'weeksToDays',
    'yearsToDays', 'yearsToMonths', 'yearsToQuarters',
  ].map(name => `src/${name}/index.ts`)),
  scopedProject('rxjs', 'https://github.com/ReactiveX/rxjs.git', 'e5351d02e225e275ac0e497c7b66eaa5f0c88791', [
    'isFunction', 'isDate', 'isIterable', 'isPromise', 'isArrayLike', 'identity', 'noop', 'arrRemove',
    'Immediate', 'throwUnobservableError', 'not', 'applyMixins',
  ].map(name => `src/internal/util/${name}.ts`), { lib: ['ES2022', 'DOM', 'DOM.Iterable'] }),
  scopedProject('xstate', 'https://github.com/statelyai/xstate.git', '5710d306f4f24a32a894e4ddecdc54eefafb9cb0', [
    'packages/core/src/IndexedHeap.ts',
    'packages/core/src/constants.ts',
    'packages/core/src/delay.ts',
    'packages/core/src/false.ts',
    'packages/core/src/graph/traversalError.ts',
    'packages/core/src/memo.ts',
    'packages/core/src/reportUnhandledError.ts',
  ], { lib: ['ES2022', 'DOM', 'DOM.Iterable'] }),
  scopedProject('drizzle-orm', 'https://github.com/drizzle-team/drizzle-orm.git', '3bcb6a27ec1f4f1602aeeb0af2f5aec61010d72d', [
    'drizzle-orm/src/cache/core/types.ts',
    'drizzle-orm/src/gel/migrator.ts',
    'drizzle-orm/src/gel-core/view-common.ts',
    'drizzle-orm/src/mysql-core/view-common.ts',
    'drizzle-orm/src/pg-core/utils/array.ts',
    'drizzle-orm/src/pg-core/utils/index.ts',
    'drizzle-orm/src/pg-core/view-common.ts',
  ], { lib: ['ES2022', 'DOM', 'DOM.Iterable'], allowImportingTsExtensions: true }),
  scopedProject('effect', 'https://github.com/Effect-TS/effect.git', '023ac0493806727629df4f2d4379bff96988aa5d', [
    'packages/effect/src/Differ.ts',
    'packages/effect/src/JsonPointer.ts',
    'packages/effect/src/StandardSchema.ts',
    'packages/effect/src/cli/internal/ansi.ts',
    'packages/effect/src/cli/internal/lexer.ts',
    'packages/effect/src/cluster/internal/hash.ts',
    'packages/effect/src/http/HttpStatus.ts',
  ], { lib: ['ES2022', 'DOM', 'DOM.Iterable'] }),
  {
    name: 'colord',
    repo: 'https://github.com/omgovich/colord.git',
    sha: '77e6640c7ced97792838ca9d522cf69f4d6bfc18',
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
        include: ['src/**/*.ts'],
      }, null, 2),
    },
    lintTarget: 'src',
    eslint: false,
  },
];
