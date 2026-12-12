# Mixed project checker coverage

Run a previous build and the current build with Node.js 24. Each argument can be a tsconfig path or a source directory. For a tsconfig, the harness uses that project in place. For a directory it copies only TypeScript source files and generates a strict ESNext bundler configuration with skipLibCheck, allowImportingTsExtensions and no ambient type packages.

```sh
node packages/check/bench/modules.mjs /path/to/previous /path/to/current 9 /path/to/hono/tsconfig.build.json
node packages/check/bench/modules.mjs /path/to/previous /path/to/current 7 build/benchmarks/realworld/{valibot,hono,zod,aws-sdk-s3,rxjs}/files
```

The harness checks the complete JSON diagnostics including order, messages and related locations against the current executable with `--reference`. It validates exit codes and alternates process order. Separate untimed runs collect counters. The reference submits all eligible files to the compiler for semantic diagnostics and acquires one checker per valid lint root. Counts measure direct submissions or checker acquisitions, not transitive type queries. The compiler still loads and binds mixed projects.

## Local results on 2026-12-12

Previous revision b537a04, Linux ARM64 VM, four CPUs, 4 GiB RAM, Go 1.27.4. Times are median wall milliseconds including startup, without persistent caches. Other host jobs were active. Fewer requests to the checker did not consistently reduce elapsed time.

The first two rows are nine runs of [Hono](https://github.com/honojs/hono/tree/f6e5ce1473781ffa1fa245c78c4767a78988515c) using its original tsconfig.build.json and the lockfile versions of @types/node 24.13.6 and undici-types 7.18.2. Remaining rows are seven runs of source extracts under the common configuration. Some extracts have unresolved dependencies and are distinct from the original projects.

| Input | Mode | Findings | Reference files | Current files | Previous ms | Current ms |
|---|---|---:|---:|---:|---:|---:|
| Hono build | check | 0 | 157 | 146 | 424.3 | 425.1 |
| Hono build | lint | 16 | 157 | 96 | 218.4 | 219.1 |
| valibot | check | 0 | 577 | 345 | 283.8 | 286.6 |
| valibot | lint | 0 | 577 | 182 | 113.2 | 105.8 |
| hono | check | 17 | 189 | 170 | 358.3 | 348.2 |
| hono | lint | 16 | 189 | 101 | 218.9 | 216.2 |
| zod | check | 22 | 136 | 135 | 591.4 | 620.2 |
| zod | lint | 1 | 136 | 36 | 232.4 | 219.3 |
| aws-sdk-s3 | check | 296 | 149 | 146 | 326.6 | 320.6 |
| aws-sdk-s3 | lint | 0 | 149 | 9 | 55.8 | 51.3 |
| rxjs | check | 3 | 250 | 250 | 93.2 | 89.1 |
| rxjs | lint | 3 | 250 | 128 | 71.7 | 74.3 |
