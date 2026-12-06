/**
 * Small declaration-graph generator for the dts three-way comparison. Targets:
 *   escape     identifier escapes in declared names, export specifiers and references
 *   global     a module-local declaration named like a global type (Date, Map, Promise, Event) beside a
 *              module that uses the global one
 *   merge      declaration merging (interface+interface, function+namespace, class+interface, enum+enum)
 *   comment    comments anywhere in import/export specifier lists
 * Each case's consumer imports "__MOD__" and uses every exported member, so a lost or captured
 * declaration shows up as a type error.
 */
import { createRng } from '../../verify-differential.mjs';

export const DTS_TARGETS = ['escape', 'global', 'merge', 'comment'];

const esc = (name, rng) => {
  const i = Math.floor(rng() * name.length);
  const cp = name.charCodeAt(i).toString(16);
  const e = rng() < 0.5 ? `\\u${cp.padStart(4, '0')}` : `\\u{${cp}}`;
  return name.slice(0, i) + e + name.slice(i + 1);
};

export function generateDtsCase(seed, target) {
  const rng = createRng(seed);
  const pick = (a) => a[Math.floor(rng() * a.length)];
  const chance = (p) => rng() < p;
  const name = `dts-${target}-${seed}`;
  if (target === 'escape') {
    const n = pick(['Foo', 'Bar', 'Value', 'Item']);
    const declared = chance(0.7) ? esc(n, rng) : n;
    const ref = chance(0.5) ? esc(n, rng) : n;
    const files = {
      'a.ts': `export interface ${declared} { a: string }\nexport type Use = ${ref};\n`,
      'b.ts': `export interface ${n} { b: number }\n`,
      'e.ts': pick([
        `export { ${ref} as A, Use } from "./a";\nexport { ${n} as B } from "./b";\n`,
        `import type { ${ref} as A0 } from "./a";\nimport type { ${n} as B0 } from "./b";\nexport type A = A0;\nexport type B = B0;\nexport type { Use } from "./a";\n`,
        `export * from "./a";\nexport { ${esc(n, rng)} as B } from "./b";\nexport type A = import("./a").${ref};\n`,
      ]),
    };
    return { name, target, files, entry: 'e.ts', consumer: 'import type { A, B, Use } from "__MOD__";\nconst a: A = { a: "x" }; const b: B = { b: 1 }; const u: Use = a;\nexport { a, b, u };\n' };
  }
  if (target === 'global') {
    const [g, use, check] = pick([
      ['Date', 'x: Date', 'v.x.getTime()'],
      ['Map', 'x: Map<string, number>', 'v.x.get("k")'],
      ['Promise', 'x: Promise<number>', 'v.x.then((n) => n + 1)'],
      ['Array', 'x: Array<number>', 'v.x.map((n) => n + 1)'],
    ]);
    const local = chance(0.5) ? esc(g, rng) : g;
    const localDecl = pick([
      `export interface ${local} { tag: string }`,
      `export type ${local} = { tag: string };`,
      `export declare class ${local} { tag: string }`,
      `interface ${local} { tag: string }\nexport type Local = ${local};`,
    ]);
    const exportsLocal = localDecl.startsWith('export') ? (chance(0.5) ? `export { ${g} as Local } from "./l";` : 'export * from "./l";') : 'export type { Local } from "./l";';
    const files = {
      'u.ts': `export interface Uses { ${use} }\n`,
      'l.ts': `${localDecl}\n`,
      'e.ts': pick([
        `export type { Uses } from "./u";\n${exportsLocal}\n`,
        `${exportsLocal}\nexport type { Uses } from "./u";\n`,
      ]),
    };
    return { name, target, files, entry: 'e.ts', consumer: `import type { Uses } from "__MOD__";\ndeclare const v: Uses;\nexport const r = ${check};\n` };
  }
  if (target === 'merge') {
    const kind = pick(['interface', 'fnns', 'classiface', 'enum']);
    let decl;
    let use;
    if (kind === 'interface') {
      decl = 'export interface M { a: string }\nexport interface M { b: number }\n';
      use = 'declare const m: M; export const r = [m.a.length, m.b.toFixed()];';
    } else if (kind === 'fnns') {
      decl = 'export declare function M(x: number): string;\nexport declare namespace M { const tag: number; }\n';
      use = 'export const r = [M(1).length, M.tag.toFixed()];';
    } else if (kind === 'classiface') {
      decl = 'export declare class M { a: string }\nexport interface M { b: number }\n';
      use = 'declare const m: M; export const r = [m.a.length, m.b.toFixed()];';
    } else {
      decl = 'export declare enum M { A = 1 }\nexport declare enum M { B = 2 }\n';
      use = 'export const r = [M.A, M.B];';
    }
    const viaReexport = chance(0.5);
    const files = viaReexport
      ? { 'm.ts': decl, 'e.ts': pick(['export { M } from "./m";\n', 'export * from "./m";\n', 'import { M } from "./m";\nexport { M };\n']) }
      : { 'e.ts': decl };
    const imp = kind === 'interface' ? 'import type { M } from "__MOD__";' : 'import { M } from "__MOD__";';
    return { name, target, files, entry: 'e.ts', consumer: `${imp}\n${use}\n` };
  }
  // comment
  const c = () => pick(['/* c */', '/* , */', '/* } */', '// line\n', '/** doc */']);
  const forms = [
    () => `export { A, ${c()} } from "./a";\nexport { B } from "./a";\n`,
    () => `export { A ${c()}, B } from "./a";\n`,
    () => `export { ${c()} A, B } from "./a";\n`,
    () => `export {\n  A, // first\n  B, // second\n} from "./a";\n`,
    () => `import { A ${c()} } from "./a";\nimport { B } from "./a";\nexport { A ${c()}, B };\n`,
    () => `export { A as ${c()} A2, B } from "./a";\nexport type A = import("./a").A;\n`,
    () => `import type { A, ${c()} } from "./a";\nimport type { B } from "./a";\nexport type { A, B };\n`,
    () => `export type { A, B, ${c()} } from "./a";\n`,
  ];
  const files = {
    'a.ts': 'export interface A { a: string }\nexport interface B { b: number }\n',
    'e.ts': pick(forms)(),
  };
  return { name, target, files, entry: 'e.ts', consumer: 'import type { A, B } from "__MOD__";\nconst a: A = { a: "x" }; const b: B = { b: 1 };\nexport { a, b };\n' };
}
