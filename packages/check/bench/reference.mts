import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

export function resolveCompiler(explicit, root) {
  if (explicit) return path.resolve(explicit);
  const require = createRequire(path.resolve(root, 'package.json'));
  try {
    const pkg = require.resolve(`@typescript/typescript-${process.platform}-${process.arch}/package.json`);
    return path.join(path.dirname(pkg), 'lib', process.platform === 'win32' ? 'tsc.exe' : 'tsc');
  } catch (cause) {
    throw new Error('Install TypeScript 7 in --ts7-dir or pass --tsgo <native executable>', { cause });
  }
}

export function compilerVersion(executable) {
  const result = spawnSync(executable, ['--version'], { encoding: 'utf8' });
  const version = /^Version (7\.\d+\.\d+(?:[-+][\w.-]+)?)$/.exec(result.stdout?.trim());
  if (result.status !== 0 || !version) {
    throw new Error(`Expected TypeScript 7 at ${executable}, got ${result.error?.message || result.stdout?.trim() || result.stderr}`);
  }
  return version[1];
}
