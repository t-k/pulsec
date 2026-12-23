import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

// Found by bundling marked, wouter and tinybench with v0.13.3.

const bin = fileURLToPath(new URL('../dist/bin/pulsec-bundle.mjs', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-bundle-dogfood-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function bundleFile(name: string, source: string, args: string[] = []): { file: string; code: string } {
  const entry = path.join(dir, name);
  fs.writeFileSync(entry, source);
  const outdir = fs.mkdtempSync(path.join(dir, 'out-'));
  const built = spawnSync(process.execPath, [bin, entry, '--outdir', outdir, ...args], { encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const [output] = fs.readdirSync(outdir).filter(each => /\.m?js$/.test(each));
  // The output is read as a module, as a browser reads it.
  const file = path.join(outdir, 'bundle.mjs');
  fs.renameSync(path.join(outdir, output), file);
  const checked = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stderr);
  return { file, code: fs.readFileSync(file, 'utf8') };
}

function output(file: string): string {
  const run = spawnSync(process.execPath, [file], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

test('an instantiation expression in front of an operator is valid JavaScript in the bundle', () => {
  const { file, code } = bundleFile('instantiation.ts', `
    export function a<A, B = A>(x: A): A | B { return x; }
    const b = a; let c = true;
    interface Foo { x: number }
    const list = [
      c ? a<string> : b, c ? a<string, number> : b, a<string> ?? b, a<string> || b, a<string> && b,
      a<string> === b, a<string> !== b, a<string> as any, a<string> as unknown as Foo, a<string> satisfies unknown,
      a<string>?.("x"), a<string> ? 1 : 2,
    ];
    let p = 1, q = 2, r = 0;
    list.push(p < q && q > r, (p < q) ? 3 : 4, p < q > r);
    console.log(list.map(each => typeof each === "function" ? each.name : String(each)).join());
  `);
  assert.doesNotMatch(code, /<string|\bFoo\b|satisfies/);
  assert.equal(output(file), 'a,a,a,a,a,true,false,a,a,a,x,1,true,3,true');
});

const environment = `
  const E = () => { console.log("effect"); return "production"; };
  if (process.env.NODE_ENV === "production") { console.log("prod"); } else { console.log("dev-only"); }
  if (process.env.NODE_ENV !== "production") { console.log("dev-only"); }
  console.log(process.env.NODE_ENV === "production" ? "short" : "dev-only");
  console.log(process.env.NODE_ENV == "test" ? "dev-only" : "not test");
  if (E() === "production") { console.log("then"); } else { console.log("else"); }
  if ("x" === "y") { console.log("written"); }
`;

for (const args of [[], ['--minify']]) {
  test(`--define removes the branches that it rules out ${args.join('')}`, () => {
    const { file, code } = bundleFile('environment.ts', environment, ['--define:process.env.NODE_ENV="production"', ...args]);
    assert.doesNotMatch(code, /dev-only|NODE_ENV/);
    assert.match(code, /else/, 'a condition with an effect keeps both branches');
    // Without --minify only what the define decides goes.
    assert.equal(code.includes('written'), args.length === 0);
    assert.equal(output(file), 'prod\nshort\nnot test\neffect\nthen');
  });
}

test('without --define both branches stay', () => {
  const { code } = bundleFile('environment.ts', environment);
  assert.match(code, /dev-only/);
});
