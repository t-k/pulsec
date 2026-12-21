import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { relative, resolve } from 'node:path';

const [engine, mode, count, competitors] = process.argv.slice(2);
const { files } = JSON.parse(readFileSync('tsconfig.json', 'utf8'));
const tsconfig = resolve('tsconfig.json');
const typed = mode === 'typed';
const targets = files.map(file => resolve(file));
let run;
let version;
if (engine === 'eslint') {
  const require = createRequire(resolve(competitors, 'package.json'));
  const { ESLint } = require('eslint');
  const ts = require('typescript-eslint');
  version = { eslint: ESLint.version, typescriptEslint: ts.plugin.meta.version };
  const ruleId = typed ? '@typescript-eslint/no-floating-promises' : 'no-debugger';
  const lint = new ESLint({
    overrideConfigFile: true,
    allowInlineConfig: false,
    overrideConfig: [{
      files: ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
      languageOptions: { parser: ts.parser, parserOptions: typed ? { project: tsconfig } : {} },
      plugins: { '@typescript-eslint': ts.plugin },
      rules: { [ruleId]: 'error' },
      linterOptions: { reportUnusedDisableDirectives: 'off' },
    }],
  });
  run = async () => (await lint.lintFiles(targets)).flatMap(result => result.messages.map(message => {
    assert.equal(message.ruleId, ruleId, message.message);
    return { fileName: result.filePath, ...message };
  }));
} else {
  const { lintFiles, noDebugger, noFloatingPromises, defineRule, createProject, nativeAvailable } = await import('../dist/index.mjs');
  version = { typescript: createRequire(import.meta.url)('typescript/package.json').version, nativeAvailable };
  const rule = typed ? noFloatingPromises : noDebugger;
  const custom = defineRule({
    name: 'benchmark', typed,
    create(ctx) {
      const report = node => ctx.report({ node, message: 'Benchmark diagnostic' });
      return typed ? {
        ExpressionStatement(node) {
          if (ctx.isFloatingPromise(node.expression)) report(node);
        },
      } : { DebuggerStatement: report };
    },
  });
  const options = { assumeValid: engine === 'prevalidated', rules: [engine === 'custom' ? custom : rule], ...(typed && { tsconfig }) };
  const project = engine === 'persisted' ? createProject({...options, cacheDir: resolve('.cache')}) : engine === 'reuse' && createProject(options);
  run = () => project ? project.lint(targets) : lintFiles(targets, options);
}

const wall = [];
const cpu = [];
let positions;
for (let i = 0; i <= Number(count); i++) {
  const before = process.cpuUsage();
  const start = performance.now();
  const messages = await run();
  const elapsed = performance.now() - start;
  const { user, system } = process.cpuUsage(before);
  if (i) {
    wall.push(elapsed);
    cpu.push((user + system) / 1000);
  }
  for (const d of messages) assert.notEqual(d.ruleId, 'parse-error', d.fileName + ' ' + d.message);
  const current = messages.map(({ fileName, line, column }) =>
    JSON.stringify([relative(process.cwd(), fileName), line, column])).sort();
  if (i) assert.deepEqual(current, positions, 'Non-deterministic diagnostics');
  positions = current;
}
console.log(JSON.stringify({ version, positions, wall, cpu, peakKiB: process.resourceUsage().maxRSS }));
