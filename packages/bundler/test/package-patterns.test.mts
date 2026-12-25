// Module shapes of widely used packages (zod, express, pino, axios, winston, cheerio), reduced to a few files. Each one
// ran into an undefined or uninitialized name in the bundle.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { bundle } = require('../dist/index.cjs');

/** Runs `main.mjs` from the bundle in every format, and checks what it hands to `out`. */
async function assertOut(files: Record<string, string>, expected: unknown, formats = ['esm', 'cjs', 'iife']): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-patterns-'));
  const holder = globalThis as { out?: (value: unknown) => void };
  try {
    let serial = 0;
    for (const format of formats) {
      for (const minify of [false, true]) {
        for (const treeshake of [true, false]) {
          for (const splitting of format === 'esm' ? [false, true] : [false]) {
            const label = JSON.stringify({ format, minify, treeshake, splitting });
            const res = bundle({ entry: 'main.mjs', files, format, minify, treeshake, splitting });
            const seen: unknown[] = [];
            const out = (value: unknown) => { seen.push(JSON.parse(JSON.stringify(value))); };
            if (format === 'esm') {
              const to = path.join(dir, String(serial++));
              fs.mkdirSync(to);
              fs.writeFileSync(path.join(to, 'package.json'), '{"type":"module"}');
              for (const chunk of res.chunks) fs.writeFileSync(path.join(to, chunk.fileName), chunk.code);
              holder.out = out;
              await import(pathToFileURL(path.join(to, res.chunks.find((c: { isEntry: boolean }) => c.isEntry).fileName)).href);
            } else {
              vm.runInNewContext(res.code, { out, module: { exports: {} }, exports: {} });
            }
            assert.deepEqual(seen, [expected], `${label}:\n${res.code}`);
          }
        }
      }
    }
  } finally {
    delete holder.out;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('zod: a namespace that is re-exported under a name, by itself and through more barrels', async () => {
  const impl = 'export const string = () => "s";\nexport class ZodError extends Error {}\nexport const n = 1;\n';
  await assertOut({
    'impl.mjs': impl,
    'zod.mjs': 'import * as z from "./impl.mjs";\nexport * from "./impl.mjs";\nexport { z };\nexport default z;\n',
    'main.mjs': 'import { z, string } from "./zod.mjs";\nimport def, * as all from "./zod.mjs";\nout([z.string(), string(), z === all.z, def === z, typeof z.ZodError, Object.keys(z)]);\n',
  }, ['s', 's', true, true, 'function', ['ZodError', 'n', 'string']]);
  await assertOut({
    'impl.mjs': impl,
    'a.mjs': 'export * as z from "./impl.mjs";\n',
    'b.mjs': 'export * from "./a.mjs";\nexport { z as renamed } from "./a.mjs";\n',
    'c.mjs': 'export * as inner from "./b.mjs";\n',
    'main.mjs': 'import { z, renamed } from "./b.mjs";\nimport { inner } from "./c.mjs";\nconst use = () => z.string();\nout([use(), renamed.n, inner.z.n, inner.renamed === z, z["n"]]);\n',
  }, ['s', 1, 1, true, 1]);
});

test('cheerio: a namespace import that another module exports by its local name', async () => {
  await assertOut({
    'html.mjs': 'export const NS = { HTML: "h" };\nexport let mode = "quirks";\nexport function setMode(m) { mode = m; }\n',
    'index.mjs': 'import * as html from "./html.mjs";\nexport { html };\nexport { setMode } from "./html.mjs";\n',
    'main.mjs': 'import { html, setMode } from "./index.mjs";\nsetMode("no-quirks");\nout([html.NS.HTML, html.mode, "NS" in html]);\n',
  }, ['h', 'no-quirks', true]);
});

test('a namespace of a module that is also loaded with import()', async () => {
  await assertOut({
    'impl.mjs': 'export const n = 1;\nexport { n as other };\n',
    'barrel.mjs': 'export * as ns from "./impl.mjs";\nexport { other as renamed } from "./impl.mjs";\n',
    'main.mjs': 'import { ns, renamed } from "./barrel.mjs";\nexport const later = () => import("./barrel.mjs");\nexport const more = () => import("./impl.mjs");\nout([ns.n, ns.other, renamed]);\n',
  }, [1, 1, 1]);
});

test('express and axios: a JSON file that is required behind several CommonJS modules', async () => {
  const chain = { 'codes.json': '{"200":"OK","404":"Not Found"}', 'version.json': '{"version":"1.2.3"}' };
  await assertOut({
    ...chain,
    'statuses.cjs': "'use strict'\nvar codes = require('./codes.json')\nmodule.exports = status\nstatus.codes = Object.keys(codes)\nfunction status (c) { return codes[c] }\n",
    'errors.cjs': "var statuses = require('./statuses.cjs')\nmodule.exports.first = statuses.codes[0]\nmodule.exports.text = statuses(404)\n",
    'app.cjs': "var errors = require('./errors.cjs')\nexports = module.exports = create\nfunction create () { return errors.text }\nexports.first = errors.first\n",
    'main.mjs': "import create, { first } from './app.cjs';\nout([create(), first]);\n",
  }, ['Not Found', '200']);
  // The chain starts at a module in the middle, and two of them share a file.
  await assertOut({
    ...chain,
    'meta.cjs': "const { version } = require('./version.json')\nmodule.exports = { version }\n",
    'tools.cjs': "const { version } = require('./meta.cjs')\nmodule.exports = { version, again: require('./version.json').version }\n",
    'pino.cjs': "module.exports = () => require('./tools.cjs')\nmodule.exports.version = require('./tools.cjs').version\n",
    'mid.mjs': "import pino from './pino.cjs';\nexport const version = pino.version + pino().again;\n",
    'main.mjs': "import { version } from './mid.mjs';\nout(version);\n",
  }, '1.2.31.2.3');
});

test('an ES module that is required behind several CommonJS modules, and a cycle of them', async () => {
  await assertOut({
    'leaf.mjs': 'export const v = 5;\n',
    'dep.mjs': 'import { v } from "./leaf.mjs";\nexport const w = v + 1;\n',
    'c.cjs': 'const b = require("./b.cjs");\nexports.sum = require("./dep.mjs").w + (b.early ? 0 : 1);\n',
    'b.cjs': 'exports.early = true;\nexports.c = require("./c.cjs");\n',
    'a.cjs': 'module.exports = require("./b.cjs").c.sum;\n',
    'main.mjs': 'import sum from "./a.cjs";\nout(sum);\n',
  }, 6);
});

test('winston: module["exports"] makes a file CommonJS', async () => {
  for (const key of ["module['exports']", 'module["exports"]']) {
    await assertOut({
      'styles.js': `var styles = {};\n${key} = styles;\nstyles.grey = 1;\nstyles.gray = styles.grey;\n`,
      'colors.js': `var colors = {};\n${key} = colors;\ncolors.styles = require('./styles.js');\n`,
      'main.mjs': 'import colors from "./colors.js";\nimport styles from "./styles.js";\nout([colors.styles.gray, colors.styles === styles]);\n',
    }, [1, true]);
  }
  // A local variable called `module` does not.
  await assertOut({
    'm.mjs': 'const module = { exports: 1 };\nexport const v = module["exports"];\n',
    'main.mjs': 'import { v } from "./m.mjs";\nout(v);\n',
  }, 1);
});

test('var that is declared again, in one module and across modules', async () => {
  await assertOut({
    'a.cjs': 'var util = 1;\nvar util;\nvar util = 1 + util;\nfunction f() { return util }\nvar f;\nexports.a = f();\n',
    'b.mjs': 'var util = 10;\nvar util;\nvar i = 0;\nfor (var i = 0; i < 3; i++);\nfor (var i of [7]);\nexport { util, i };\n',
    'c.mjs': 'var util = 100, util = 101;\nvar { util, i } = { util: 102, i: 3 };\nexport var both = [util, i];\n',
    'main.mjs': 'import { a } from "./a.cjs";\nimport { util, i } from "./b.mjs";\nimport { both } from "./c.mjs";\nvar x = 1;\nvar x;\nvar x = x + 1\nvar x = x * 5\nout([a, util, i, both, x]);\n',
  }, [2, 10, 7, [102, 3], 10]);
});

test('an exported var that is declared again in a module with top-level await', async () => {
  await assertOut({
    'late.mjs': 'var v = 1;\nawait 0;\nvar v = v + 1;\nvar w = 5, z = 1;\nvar w = w * 2;\nexport { v, w };\nexport var read = () => [v, w, z];\n',
    'main.mjs': 'const late = await import("./late.mjs");\nout([late.v, late.w, late.read()]);\n',
  }, [2, 10, [2, 10, 1]], ['esm']);
  await assertOut({
    'late.mjs': 'export var v = 1;\nawait 0;\nvar v = v + 1;\nexport const read = () => v;\n',
    'again.mjs': 'export * from "./late.mjs";\n',
    'main.mjs': 'import { v, read } from "./again.mjs";\nconst late = await import("./late.mjs");\nout([v, read(), late.v]);\n',
  }, [2, 2, 2], ['esm']);
});
