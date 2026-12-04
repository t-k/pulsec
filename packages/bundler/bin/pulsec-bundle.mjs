#!/usr/bin/env node
import { bundle } from '../src/index.mjs';

const args = process.argv.slice(2);
const entries = [];
const opts = { write: false };

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--outdir' || a === '--out-dir' || a === '-o') {
    opts.outDir = args[++i];
    opts.write = true;
  } else if (a === '--format' || a === '-f') {
    opts.format = args[++i];
  } else if (a === '--minify' || a === '-m') {
    opts.minify = true;
  } else if (a === '--splitting') {
    opts.splitting = true;
  } else if (a === '--sourcemap') {
    opts.sourceMap = true;
  } else if (a === '--no-treeshake') {
    opts.treeshake = false;
  } else if (a === '--global-name') {
    opts.globalName = args[++i];
  } else if (a.startsWith('--external:')) {
    opts.external = opts.external || [];
    opts.external.push(a.slice('--external:'.length));
  } else if (a.startsWith('--define:')) {
    const rest = a.slice('--define:'.length);
    const eq = rest.indexOf('=');
    if (eq > 0) {
      opts.define = opts.define || {};
      opts.define[rest.slice(0, eq)] = rest.slice(eq + 1);
    }
  } else if (!a.startsWith('-')) {
    entries.push(a);
  }
}

opts.entries = entries;
const res = bundle(opts);
if (!opts.write) {
  process.stdout.write(res.code);
}
