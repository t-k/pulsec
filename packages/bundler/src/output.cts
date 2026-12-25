'use strict';

const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');

interface OutputFile {
  /** Relative to the output directory. */
  name: string;
  text: string;
}

function isInside(dir: string, target: string): boolean {
  const rel = path.relative(dir, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Refuse an output directory that is named inside `base` but leads out of it through a symbolic link. A repository can
 * carry such a link as `dist`, and the user who asks for `-o dist` does not see it. A directory that the caller names
 * outside `base` is the choice of the caller.
 */
function assertOutDirInside(outDir: string, base: string): void {
  if (!isInside(base, outDir) || !fs.existsSync(base)) return;
  const realBase = fs.realpathSync(base);
  let dir = base;
  for (const part of path.relative(base, outDir).split(path.sep).filter(Boolean)) {
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isSymbolicLink()) continue;
    let real: string | undefined;
    try {
      real = fs.realpathSync(dir);
    } catch {
      // The link leads nowhere, or in a circle.
    }
    if (real === undefined || !isInside(realBase, real)) {
      throw new Error(`Refusing to write to output directory ${outDir}: the symbolic link ${dir} leads outside ${base}`);
    }
  }
}

/**
 * The path of an output below the real output directory `root`. No directory on the way and not the file itself may be a
 * symbolic link. With `create`, the directories that are missing are made.
 */
function outputPath(root: string, name: string, create: boolean): string {
  const target = path.resolve(root, name);
  if (target === root || !isInside(root, target)) {
    throw new Error(`Refusing to write output ${name}: it is outside the output directory`);
  }
  const parts = path.relative(root, target).split(path.sep);
  let current = root;
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    const last = i === parts.length - 1;
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new Error(`Refusing to write output through the symbolic link ${current}`);
    if (stat && !(last ? stat.isFile() : stat.isDirectory())) {
      throw new Error(`Cannot write output ${name}: ${current} is not a ${last ? 'regular file' : 'directory'}`);
    }
    if (!stat && !last) {
      if (!create) break;
      fs.mkdirSync(current);
    }
  }
  return target;
}

function writeOutputFile(root: string, { name, text }: OutputFile): void {
  const target = outputPath(root, name, true);
  if (!isInside(root, fs.realpathSync(path.dirname(target)))) {
    throw new Error(`Refusing to write output ${name}: it is outside the output directory`);
  }
  // O_NOFOLLOW closes the gap between the check above and the open. Windows does not define it.
  const { O_WRONLY, O_CREAT, O_TRUNC, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(target, O_WRONLY | O_CREAT | O_TRUNC | (O_NOFOLLOW ?? 0), 0o666);
  try {
    fs.writeFileSync(fd, text, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Write the outputs below `outDir` without following a symbolic link inside it. All of them are checked before the first
 * one is written.
 */
function writeOutputs(outDir: string, bases: string[], files: OutputFile[]): void {
  for (const base of bases) assertOutDirInside(outDir, base);
  fs.mkdirSync(outDir, { recursive: true });
  const root = fs.realpathSync(outDir);
  for (const file of files) outputPath(root, file.name, false);
  for (const file of files) writeOutputFile(root, file);
}

module.exports = { writeOutputs };
