#!/usr/bin/env node
/**
 * TypeScript conformance soundness gate for `@pulsec/check` (`pulsec-check-c`).
 *
 * The installed `typescript` package is the oracle for every case. The native
 * checker may report diagnostics (exit 1) or decline (exit 2, tsc fallback) on
 * a program tsc rejects, but it must never accept it (exit 0).
 *
 * The run fails on:
 *   - a false negative: tsc reports an error and the native checker exits 0;
 *   - a crash: a signal, a timeout, an unknown exit status, or exit 1 without diagnostics;
 *   - a clean regression: a `mustAccept` case the native checker no longer accepts.
 *     Bad CLI usage also exits 2, so without this a broken binary would look sound.
 *
 * Usage:
 *   node scripts/conformance-gate.mts [--binary packages/check/build/pulsec-check-c]
 *     [--json report.json] [--filter types/mapped]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DEFAULT_BINARY = path.join(rootDir, 'packages/check/build/pulsec-check-c');

type CompilerOptionsJson = Record<string, unknown>;
/** A single `main.ts`, or several files keyed by name. Every file must be a module. */
type Source = string | Record<string, string>;
/** [name, expected tsc code (ANY_ERROR when the exact code does not matter), source, extra options] */
type RejectedRow = readonly [string, number, Source, CompilerOptionsJson?];
/** [name, source, extra options] */
type CleanRow = readonly [string, Source, CompilerOptionsJson?];

export type ConformanceCase = {
  id: string;
  category: string;
  files: Record<string, string>;
  options: CompilerOptionsJson;
  /** null: the program is expected to be clean. */
  expectedCode: number | null;
  mustAccept: boolean;
};

type OracleDiagnostic = { code: number; message: string };
type NativeResult = { status: number | null; signal: string | null; output: string; crash: string | null };

export type CaseResult = {
  id: string;
  category: string;
  tsc: OracleDiagnostic[];
  native: NativeResult;
};

export type CategorySummary = { total: number; tscErrors: number; falseNegatives: number };

export type ConformanceSummary = {
  total: number;
  tscErrors: number;
  nativeRejected: number;
  nativeDeclined: number;
  falseNegatives: number;
  tscClean: number;
  nativeAccepted: number;
  cleanDeclined: number;
  falsePositives: number;
  crashes: number;
  cleanRegressions: number;
  oracleMismatches: number;
  tscMs: number;
  nativeMs: number;
  categories: Record<string, CategorySummary>;
};

export type ConformanceReport = {
  ok: boolean;
  summary: ConformanceSummary;
  /** Human-readable findings; the first three kinds fail the run. */
  falseNegatives: string[];
  crashes: string[];
  cleanRegressions: string[];
  falsePositives: string[];
  oracleMismatches: string[];
  cases: CaseResult[];
};

const ANY_ERROR = 0;

const BASE_OPTIONS: CompilerOptionsJson = {
  strict: true,
  target: 'ES2022',
  module: 'ESNext',
  moduleResolution: 'bundler',
  noEmit: true,
  skipLibCheck: true,
  lib: ['ES2023'],
  types: [],
};

const UNCHECKED: CompilerOptionsJson = { noUncheckedIndexedAccess: true };
const EXACT: CompilerOptionsJson = { exactOptionalPropertyTypes: true };
const RETURNS: CompilerOptionsJson = { noImplicitReturns: true };
const FALLTHROUGH: CompilerOptionsJson = { noFallthroughCasesInSwitch: true };

const REJECTED: Record<string, readonly RejectedRow[]> = {
  'types/primitives': [
    ['string to number', 2322, "export const n: number = 'x';"],
    ['number to string', 2322, "export const s: string = 1;"],
    ['boolean to number', 2322, "export const n: number = true;"],
    ['null to string', 2322, "export const s: string = null;"],
    ['undefined to number', 2322, "export const n: number = undefined;"],
    ['bigint to number', 2322, "export const n: number = 1n;"],
    ['number to bigint', 2322, "export const b: bigint = 1;"],
    ['symbol to string', 2322, "export const s: string = Symbol('s');"],
    ['wrapper object to primitive', 2322, "export const f = (s: String): string => s;"],
    ['unknown to string', 2322, "export const f = (u: unknown): string => u;"],
    ['void to undefined', 2322, "export const f = (g: () => void): undefined => g();"],
    ['value to never', 2322, "export const f = (s: string): never => s;"],
    ['missing member on string', 2339, "export const n = 'abc'.quux;"],
  ],
  'types/literal': [
    ['string literal mismatch', 2322, "export const a: 'a' = 'b';"],
    ['numeric literal mismatch', 2322, "export const n: 1 = 2;"],
    ['boolean literal mismatch', 2322, "export const t: true = false;"],
    ['bigint literal mismatch', 2322, "export const b: 1n = 2n;"],
    ['widened let', 2322, "let w = 'a'; export const a: 'a' = w;"],
    ['widened property', 2322, "const o = { kind: 'a' }; export const k: 'a' = o.kind;"],
    ['template literal pattern', 2322, "export const id: `id-${number}` = 'id-x';"],
    ['comparison without overlap', 2367, "export const f = (a: 'a' | 'b'): boolean => a === 'c';"],
    ['member of another enum', 2322, "enum A { X } enum B { X } export const a: A = B.X;"],
    ['string to string enum', 2322, "enum E { A = 'a' } export const e: E = 'a';"],
    ['number outside a numeric enum', 2322, "enum E { A, B } export const e: E = 7;"],
  ],
  'types/union': [
    ['union to one member', 2322, "export const f = (v: string | number): string => v;"],
    ['value outside the union', 2322, "export const v: string | number = true;"],
    ['property on one arm only', 2339, "export const f = (v: { a: number } | { b: number }): number => v.a;"],
    ['method on one arm only', 2339, "export const f = (v: string | number): string => v.toUpperCase();"],
    ['optional chain adds undefined', 2322, "export const f = (v?: { a: number }): number => v?.a;"],
    ['call of incompatible signatures', 2345, "export const f = (g: ((x: string) => void) | ((x: number) => void)): void => g('a');"],
    ['discriminated arm left incomplete', 2322, "type S = { k: 'a'; a: number } | { k: 'b'; b: string }; export const s: S = { k: 'a' };"],
    ['assignment outside a literal union', 2322, "let v: 'a' | 'b' = 'a'; v = 'c'; export { v };"],
    ['array of union to union of arrays', 2322, "export const f = (v: (string | number)[]): string[] | number[] => v;"],
  ],
  'types/intersection': [
    ['one half missing', 2322, "type AB = { a: number } & { b: string }; export const v: AB = { a: 1 };"],
    ['conflicting property is never', 2322, "type C = { a: string } & { a: number }; export const v: C = { a: 'x' };"],
    ['disjoint primitives', 2322, "export const v: string & number = 'x';"],
    ['conflicting discriminants', 2322, "type N = { k: 'a' } & { k: 'b' }; export const v: N = { k: 'a' };"],
    ['unbranded string', 2322, "type Id = string & { readonly __brand: 'id' }; export const id: Id = 'x';"],
    ['excess property', 2353, "type AB = { a: number } & { b: string }; export const v: AB = { a: 1, b: 'x', c: 2 };"],
    ['member in neither half', 2339, "export const f = (v: { a: number } & { b: string }): unknown => v.c;"],
    ['call matching no signature', 2769, "export const f = (g: ((x: string) => string) & ((x: number) => number)): unknown => g(true);"],
    ['nested half missing', 2322, "type T = { p: { x: string } } & { p: { y: number } }; export const v: T = { p: { x: 'a' } };"],
  ],
  'types/tuple': [
    ['too few elements', 2322, "export const t: [number, string] = [1];"],
    ['too many elements', 2322, "export const t: [number] = [1, 2];"],
    ['wrong element', 2322, "export const t: [number, string] = [1, 2];"],
    ['index out of bounds', 2493, "const t: [number, string] = [1, 'a']; export const x = t[2];"],
    ['array to tuple', 2322, "export const f = (a: number[]): [number, number] => a;"],
    ['readonly to mutable', 4104, "export const f = (t: readonly [number]): [number] => t;"],
    ['write to a readonly element', 2540, "export const f = (t: readonly [number, string]): void => { t[0] = 1; };"],
    ['push on a readonly tuple', 2339, "export const f = (t: readonly [number]): void => { t.push(1); };"],
    ['rest element', 2322, "export const t: [string, ...number[]] = ['a', 1, 'b'];"],
    ['optional element', 2322, "export const f = (t: [number, string?]): string => t[1];"],
    ['length literal', 2322, "export const f = (t: [number, number]): 3 => t.length;"],
    ['destructuring past the end', 2493, "const t: [number] = [1]; export const [a, b] = t;"],
    ['array spread into a tuple', 2322, "const xs: number[] = []; export const t: [number, number] = [...xs];"],
    ['tuple spread into arguments', 2345, "const args: [string, number] = ['a', 1]; const g = (a: string, b: string): string => a + b; export const r = g(...args);"],
  ],
  'types/objectTypeLiteral': [
    ['one property missing', 2741, "export const o: { a: number; b: string } = { a: 1 };"],
    ['several properties missing', 2739, "export const o: { a: number; b: string; c: boolean } = { a: 1 };"],
    ['wrong property type', 2322, "export const o: { a: number } = { a: 'x' };"],
    ['wrong nested property type', 2322, "export const o: { a: { b: { c: number } } } = { a: { b: { c: 'x' } } };"],
    ['unknown property read', 2339, "const o = { first: 1 }; export const x = o.quux;"],
    ['misspelled property', 2551, "const o = { colour: 1, weight: 2 }; export const x = o.wieght;"],
    ['index signature value', 2322, "export const o: { [k: string]: number } = { a: 'x' };"],
    ['property against the index signature', 2411, "export interface I { [k: string]: number; name: string }"],
    ['duplicate literal property', 1117, "export const o = { a: 1, a: 2 };"],
    ['duplicate type member', 2300, "export type T = { a: number; a: string };"],
    ['method parameter', 2322, "export const o: { f(x: number): void } = { f: (x: string) => { void x; } };"],
    ['optional to required', 2322, "export const f = (o: { a?: number }): { a: number } => o;"],
    ['object is not callable', 2349, "const o = { a: 1 }; o(); export {};"],
    ['string key without an index signature', 7053, "export const f = (o: { a: number }, k: string): unknown => o[k];"],
    ['interface extension conflict', 2430, "interface A { x: number } export interface B extends A { x: string }"],
  ],
  'types/generics': [
    ['argument against the constraint', 2345, "const g = <T extends string>(x: T): T => x; export const v = g(1);"],
    ['type argument against the constraint', 2344, "type Box<T extends string> = { v: T }; export type B = Box<number>;"],
    ['missing type argument', 2314, "interface Box<T> { v: T } export type B = Box;"],
    ['too many type arguments', 2314, "interface Box<T> { v: T } export type B = Box<string, number>;"],
    ['literal returned as T', 2322, "export function g<T>(x: T): T { void x; return 'a'; }"],
    ['T returned as string', 2322, "export function g<T>(x: T): string { return x; }"],
    ['constraint returned as T', 2322, "export function g<T extends { a: number }>(): T { return { a: 1 }; }"],
    ['unrelated type parameters', 2322, "export function g<T, U>(t: T): U { return t; }"],
    ['property of an unconstrained T', 2339, "export function g<T>(x: T): unknown { return x.name; }"],
    ['covariant position', 2322, "interface Box<T> { get(): T } export const f = (b: Box<string>): Box<number> => b;"],
    ['contravariant position', 2322, "type Sink<T> = (v: T) => void; export const f = (s: Sink<string>): Sink<string | number> => s;"],
    ['invariant position', 2322, "interface Cell<T> { get: () => T; set: (v: T) => void } export const f = (c: Cell<string>): Cell<string | number> => c;"],
    ['wrong variance annotation', 2636, "export interface P<out T> { set: (v: T) => void }"],
    ['default type argument', 2322, "interface Box<T = string> { v: T } export const b: Box = { v: 1 };"],
    ['required parameter after a default', 2706, "export interface P<A = string, B> { a: A; b: B }"],
    ['default against the constraint', 2344, "export interface P<T extends string = number> { v: T }"],
    ['circular constraint', 2313, "export interface P<T extends T> { v: T }"],
    ['keyof constraint', 2345, "const get = <T, K extends keyof T>(o: T, k: K): T[K] => o[k]; export const v = get({ a: 1 }, 'b');"],
    ['conflicting inference candidates', 2345, "const same = <T>(a: T, b: T): boolean => a === b; export const v = same(1, 'a');"],
    ['inferred result', 2322, "const id = <T>(x: T): T => x; export const s: string = id(1);"],
    ['higher-order callback result', 2322, "const map = <T, U>(xs: T[], f: (x: T) => U): U[] => xs.map(f); export const r: string[] = map([1], (x) => x + 1);"],
    ['composition mismatch', 2345, "const compose = <A, B, C>(f: (a: A) => B, g: (b: B) => C) => (a: A): C => g(f(a)); const len = (s: string): number => s.length; const up = (s: string): string => s; export const h = compose(len, up);"],
    ['base class type argument', 2344, "class Base<T extends object> { v?: T } export class D extends Base<string> {}"],
    ['const type parameter', ANY_ERROR, "const g = <const T extends readonly unknown[]>(x: T): T => x; export const v: readonly ['a'] = g(['b']);"],
    ['type parameter in a static member', 2302, "export class C<T> { static v: T | undefined; }"],
  ],
  'types/conditional': [
    ['false branch', 2322, "type IsStr<T> = T extends string ? 'y' : 'n'; export const v: IsStr<number> = 'y';"],
    ['naked parameter distributes', 2322, "type Arr<T> = T extends unknown ? T[] : never; export const f = (v: (string | number)[]): Arr<string | number> => v;"],
    ['wrapped parameter does not distribute', 2322, "type All<T> = [T] extends [string] ? 'all' : 'some'; export const v: All<string | number> = 'all';"],
    ['naked never', 2322, "type D<T> = T extends string ? 1 : 2; export const v: D<never> = 1;"],
    ['wrapped never', 2322, "type IsNever<T> = [T] extends [never] ? true : false; export const v: IsNever<string> = true;"],
    ['infer element', 2322, "type El<T> = T extends (infer U)[] ? U : never; export const v: El<string[]> = 1;"],
    ['infer with a constraint', 2322, "type Head<T> = T extends [infer H extends string, ...unknown[]] ? H : never; export const v: Head<[1, 2]> = 1;"],
    ['infer from a template literal', 2322, "type Tail<S> = S extends `${string}-${infer R}` ? R : never; export const v: Tail<'a-b'> = 'a';"],
    ['recursive alias', 2322, "type Flat<T> = T extends readonly (infer U)[] ? Flat<U> : T; export const v: Flat<number[][]> = 'x';"],
    ['deferred branch', 2322, "export function f<T>(x: T): T extends string ? 1 : 2 { void x; return 1; }"],
    ['ReturnType', 2322, "const f = (): number => 1; export const v: ReturnType<typeof f> = 'x';"],
    ['Parameters', 2322, "type P = Parameters<(a: string, b: number) => void>; export const v: P = ['a', 'b'];"],
    ['Exclude', 2322, "export const v: Exclude<'a' | 'b', 'a'> = 'a';"],
    ['Extract', 2322, "export const v: Extract<'a' | 1, string> = 1;"],
    ['NonNullable', 2322, "export const v: NonNullable<string | null> = null;"],
    ['Awaited', 2322, "export const v: Awaited<Promise<Promise<number>>> = 'x';"],
    ['InstanceType constraint', 2344, "export type I = InstanceType<string>;"],
  ],
  'types/mapped': [
    ['Readonly write', 2540, "export const f = (o: Readonly<{ a: number }>): void => { o.a = 1; };"],
    ['custom readonly write', 2540, "type RO<T> = { readonly [K in keyof T]: T[K] }; export const f = (o: RO<{ a: number }>): void => { o.a = 1; };"],
    ['homomorphic map keeps readonly', 2540, "type Id<T> = { [K in keyof T]: T[K] }; export const f = (o: Id<{ readonly a: number }>): void => { o.a = 1; };"],
    ['-readonly keeps the value type', 2322, "type Mut<T> = { -readonly [K in keyof T]: T[K] }; export const f = (o: Mut<{ readonly a: number }>): void => { o.a = 'x'; };"],
    ['Partial read', 2322, "export const f = (o: Partial<{ a: number }>): number => o.a;"],
    ['Required property missing', 2741, "export const o: Required<{ a?: number; b?: string }> = { a: 1 };"],
    ['-? property missing', 2741, "type Req<T> = { [K in keyof T]-?: T[K] }; export const o: Req<{ a?: number }> = {};"],
    ['remapped getter type', 2322, "type G<T> = { [K in keyof T & string as `get${Capitalize<K>}`]: () => T[K] }; export const g: G<{ a: number }> = { getA: () => 'x' };"],
    ['original name after a remap', 2339, "type G<T> = { [K in keyof T & string as `get${Capitalize<K>}`]: () => T[K] }; export const f = (g: G<{ first: number }>): unknown => g.first;"],
    ['key filtered by never', 2339, "type NoA<T> = { [K in keyof T as Exclude<K, 'a'>]: T[K] }; export const f = (o: NoA<{ a: number; second: number }>): number => o.a;"],
    ['Uppercase key', ANY_ERROR, "type U = { [K in 'a' as Uppercase<K>]: 1 }; export const u: U = { a: 1 };"],
    ['template literal keys', 2322, "type H = { [K in `x-${string}`]: number }; export const h: H = { 'x-a': 'v' };"],
    ['Record key missing', 2741, "export const r: Record<'a' | 'b', number> = { a: 1 };"],
    ['Record excess key', 2353, "export const r: Record<'first', number> = { first: 1, quux: 2 };"],
    ['Pick drops a key', 2339, "export const f = (o: Pick<{ a: number; second: number }, 'a'>): number => o.second;"],
    ['Pick of an unknown key', 2344, "export type P = Pick<{ a: number }, 'z'>;"],
    ['Omit drops a key', 2339, "export const f = (o: Omit<{ first: number; b: number }, 'first'>): number => o.first;"],
    ['map over a tuple', 2322, "type Box<T> = { [K in keyof T]: { v: T[K] } }; export const b: Box<[number, string]> = [{ v: 1 }, { v: 2 }];"],
    ['replaced value type', 2322, "type Flags<T> = { [K in keyof T]: boolean }; export const f: Flags<{ a: string }> = { a: 'x' };"],
  ],
  'types/indexedAccess': [
    ['property type', 2322, "type O = { a: number }; export const v: O['a'] = 'x';"],
    ['nested property type', 2322, "type O = { a: { b: string } }; export const v: O['a']['b'] = 1;"],
    ['union of keys', 2322, "type O = { a: number; b: string }; export const v: O['a' | 'b'] = true;"],
    ['unknown property type', 2339, "type O = { a: number }; export type B = O['b'];"],
    ['T[number] of a const array', 2322, "const xs = ['a', 'b'] as const; export const v: (typeof xs)[number] = 'c';"],
    ['tuple index type out of bounds', 2493, "export type T = [number, string][5];"],
    ['write through T[K]', 2322, "export function set<T, K extends keyof T>(o: T, k: K): void { o[k] = 1; }"],
    ['K not constrained to keyof T', 2536, "export type G<T, K> = T[K];"],
    ['object used as an index', 2538, "export const f = (xs: number[], k: object): unknown => xs[k];"],
    ['keyof value', 2322, "export const k: keyof { a: 1; b: 2 } = 'c';"],
    ['unknown string literal key', 7053, "const o = { a: 1 }; export const v = o['b'];"],
    ['numeric key on an object', 7053, "export const f = (o: { a: 1 }): unknown => o[0];"],
    ['unchecked array element', 2322, "export const f = (xs: number[]): number => xs[0];", UNCHECKED],
    ['unchecked record property', 2322, "export const f = (r: Record<string, number>): number => r.a;", UNCHECKED],
    ['unchecked element member', 2532, "export const f = (xs: string[]): number => xs[0].length;", UNCHECKED],
    ['unchecked destructuring', 2322, "export const f = ([x]: number[]): number => x;", UNCHECKED],
  ],
  controlFlow: [
    ['typeof branch', 2322, "export function f(v: string | number): string { if (typeof v === 'number') { return v; } return v; }"],
    ['falsy branch keeps undefined', 2322, "export function f(v: string | undefined): string { if (v) { return 'a'; } return v; }"],
    ['possibly null', 18047, "export const f = (v: string | null): number => v.length;"],
    ['possibly undefined', 18048, "export const f = (v: string | undefined): number => v.length;"],
    ['member of unknown', 18046, "export const f = (v: unknown): unknown => v.a;"],
    ['member of a caught value', 18046, "export function f(): string { try { return ''; } catch (e) { return e.message; } }"],
    ['instanceof branch', 2339, "class A { first = 1 } class B { second = 1 } export function f(v: A | B): number { if (v instanceof A) { return v.second; } return v.second; }"],
    ['in branch', 2339, "export function f(v: { first: number } | { second: number }): number { if ('first' in v) { return v.second; } return 0; }"],
    ['discriminated union arm', 2339, "type S = { k: 'c'; radius: number } | { k: 's'; width: number }; export function f(s: S): number { switch (s.k) { case 'c': return s.width; case 's': return s.width; } }"],
    ['exhaustiveness check', 2322, "type S = 'a' | 'b' | 'c'; export function f(s: S): number { switch (s) { case 'a': return 1; case 'b': return 2; default: { const n: never = s; return n; } } }"],
    ['equality branch', 2322, "export function f(a: 'x' | 'y'): 'y' { if (a === 'x') { return a; } return a; }"],
    ['comparison after narrowing', 2367, "export function f(a: 'x' | 'y'): boolean { if (a === 'x') { return a === 'y'; } return false; }"],
    ['user-defined type guard', 2322, "const isS = (v: unknown): v is string => typeof v === 'string'; export function f(v: string | number): number { if (isS(v)) { return v; } return v; }"],
    ['invalid type predicate', 2677, "export const g = (v: string): v is number => v === 'a';"],
    ['assertion function', 2322, "function assertS(v: unknown): asserts v is string { if (typeof v !== 'string') { throw new Error('s'); } } export function f(v: string | number): number { assertS(v); return v; }"],
    ['assignment resets narrowing', 2322, "export function f(v: string | number): string { if (typeof v === 'string') { v = 1; return v; } return ''; }"],
    ['loop back edge', 2322, "export function f(): number { let v: string | number = 'a'; let n = 0; for (let i = 0; i < 2; i++) { const s: string = v; n += s.length; v = i; } return n; }"],
    ['closure over a mutated variable', 18047, "export function f(v: string | null): () => number { let w = v; if (w === null) { return () => 0; } const g = (): number => w.length; w = null; return g; }"],
    ['switch fallthrough', 7029, "export function f(k: number): number { let r = 0; switch (k) { case 1: r = 1; case 2: r = 2; break; } return r; }", FALLTHROUGH],
    ['use before assignment after if', 2454, "export function f(b: boolean): number { let r: number; if (b) { r = 1; } return r; }"],
    ['use before assignment after a loop', 2454, "export function f(xs: string[]): string { let r: string; for (const x of xs) { r = x; } return r; }"],
    ['use before assignment after switch', 2454, "export function f(k: 1 | 2 | 3): number { let r: number; switch (k) { case 1: r = 1; break; case 2: r = 2; break; } return r; }"],
    ['missing final return', 2366, "export function f(b: boolean): number { if (b) { return 1; } }"],
    ['missing return value', 2355, "export function f(): number { }"],
    ['unreachable code', 7027, "export function f(): number { return 1; const x = 2; }", { allowUnreachableCode: false }],
    ['assignment to const', 2588, "const k = 1; k = 2; export { k };"],
    ['block-scoped use before declaration', 2448, "export const a = b; const b = 1;"],
  ],
  classes: [
    ['uninitialized field', 2564, "export class C { x: number }"],
    ['field assigned on one constructor path', 2564, "export class C { x: string; constructor(b: boolean) { if (b) { this.x = 'a'; } } }"],
    ['new of an abstract class', 2511, "abstract class A { a = 1 } export const a = new A();"],
    ['abstract member not implemented', 2515, "abstract class A { abstract f(): void } export class B extends A {}"],
    ['abstract member through super', 2513, "abstract class A { abstract f(): void } export class B extends A { f(): void { super.f(); } }"],
    ['private member', 2341, "class C { private x = 1; g(): number { return this.x; } } export const n = new C().x;"],
    ['private static member', 2341, "class C { private static s = 1; g(): number { return C.s; } } export const n = C.s;"],
    ['protected member', 2445, "class C { protected x = 1 } export const n = new C().x;"],
    ['private constructor', 2673, "class C { private constructor() {} } export const c = new C();"],
    ['#private outside the class', 18013, "class C { #x = 1; g(): number { return this.#x; } } export const n = new C().#x;"],
    ['undeclared #private', 2339, "export class C { f(): unknown { return this.#x; } }"],
    ['classes with private members are nominal', 2322, "class A { private x = 1; g(): number { return this.x; } } class B { private x = 1; g(): number { return this.x; } } export const a: A = new B();"],
    ['readonly field', 2540, "class C { readonly x: number = 1 } new C().x = 2; export {};"],
    ['getter without a setter', 2540, "class C { get v(): number { return 1; } } new C().v = 2; export {};"],
    ['getter return type', 2322, "export class C { get v(): number { return 'x'; } }"],
    ['incompatible override', 2416, "class A { f(): number { return 1; } } export class B extends A { f(): string { return ''; } }"],
    ['incompatible static override', 2417, "class A { static s(): number { return 1; } } export class B extends A { static s(): string { return ''; } }"],
    ['narrowed visibility', 2415, "class A { a = 1 } export class B extends A { private a = 2; }"],
    ['override without a base member', 4113, "class A { first = 1 } export class B extends A { override quux = 1 }"],
    ['override without a base class', 4112, "export class B { override b = 1 }"],
    ['missing override modifier', 4114, "class A { f(): void {} } export class B extends A { f(): void {} }", { noImplicitOverride: true }],
    ['missing super call', 2377, "class A { a = 1 } export class B extends A { constructor() { } }"],
    ['this before super', 17009, "class A { a = 1 } export class B extends A { b: number; constructor() { this.b = 1; super(); } }"],
    ['super argument', 2345, "class A { constructor(public x: number) {} } export class B extends A { constructor() { super('x'); } }"],
    ['unknown super member', 2339, "class A { a(): void {} } export class B extends A { b(): void { super.quux(); } }"],
    ['this parameter', 2684, "function f(this: { a: number }): number { return this.a; } export const n = f();"],
    ['class before declaration', 2449, "export const c = new C(); class C { a = 1 }"],
    ['property before initialization', 2729, "export class C { a = this.b; b = 1 }"],
    ['class extends itself', 2506, "export class C extends C {}"],
    ['interface extends itself', 2310, "export interface I extends I { x: number }"],
    ['static member through an instance', 2576, "class C { static s = 1 } export const n = new C().s;"],
    ['instance member through the class', 2339, "class C { inst = 1 } export const n = C.inst;"],
    ['static field type', 2322, "export class C { static s: number = 'x' }"],
    ['interface member not implemented', 2420, "interface I { f(): void } export class C implements I {}"],
    ['interface member type', 2416, "interface I { a: number } export class C implements I { a = 'x' }"],
    ['missing constructor argument', 2554, "class C { constructor(public x: number) {} } export const c = new C();"],
    ['duplicate member', 2300, "export class C { a = 1; a = 2 }"],
    ['structurally different instance', 2741, "class A { a = 1 } class B { b = 1 } export const a: A = new B();"],
    ['extends a non-constructor', 2507, "const v = 1; export class C extends v {}"],
  ],
  functions: [
    ['argument type', 2345, "const g = (n: number): number => n; export const v = g('x');"],
    ['too few arguments', 2554, "const g = (a: number, b: number): number => a + b; export const v = g(1);"],
    ['too many arguments', 2554, "const g = (a: number): number => a; export const v = g(1, 2);"],
    ['too few arguments before rest', 2555, "const g = (a: number, ...r: number[]): number => a + r.length; export const v = g();"],
    ['rest argument type', 2345, "const g = (...r: number[]): number => r.length; export const v = g(1, 'x');"],
    ['return type', 2322, "export function f(): number { return 'x'; }"],
    ['no matching overload', 2769, "function g(a: string): string; function g(a: number): number; function g(a: string | number): string | number { return a; } export const v = g(true);"],
    ['incompatible overload implementation', 2394, "export function f(a: string): string; export function f(a: number): number; export function f(a: string): string { return a; }"],
    ['missing implementation', 2391, "export function f(a: string): void;"],
    ['optional parameter use', 18048, "export const f = (a?: string): number => a.length;"],
    ['default parameter value', 2322, "export const f = (a: number = 'x'): number => a;"],
    ['destructured parameter', 2339, "export const f = ({ quux }: { first: number }): unknown => quux;"],
    ['contextually typed parameter', 2322, "export const f: (s: string) => number = (s) => s;"],
    ['implicit any parameter', 7006, "export const f = (a) => a;"],
    ['narrower parameter', 2322, "export const f: (v: string | number) => void = (v: string) => { void v; };"],
    ['more parameters than the target', 2322, "export const f: () => void = (a: number) => { void a; };"],
    ['callback return type', 2322, "export const r = [1].map((x): string => x);"],
    ['callback parameter type', 2345, "[1].forEach((x: string) => { void x; }); export {};"],
    ['strict call', 2345, "const g = (a: number): number => a; export const v = g.call(undefined, 'x');"],
    ['implicit this', 2683, "export function f(): unknown { return this.a; }"],
    ['call of a number', 2349, "const n = 1; n(); export {};"],
    ['new of a function', 7009, "function g(): number { return 1; } export const x = new g();"],
    ['void result as a condition', 1345, "const v = (): void => {}; if (v()) { } export {};"],
    ['async return value', 2322, "export async function f(): Promise<number> { return 'x'; }"],
    ['async return annotation', 1064, "export async function f(): number { return 1; }"],
    ['missing await', 2322, "export async function f(p: Promise<number>): Promise<string> { const n: number = p; return String(n); }"],
    ['promise chain result', 2322, "export const p: Promise<string> = Promise.resolve(1).then((n) => n + 1);"],
    ['generator yield type', 2322, "export function* g(): Generator<number, void, unknown> { yield 'x'; }"],
    ['generator return type', 2322, "export function* g(): Generator<number, string, unknown> { yield 1; return 2; }"],
    ['iterated generator element', 2322, "function* g(): Generator<number> { yield 1; } export function f(): string { for (const x of g()) { return x; } return ''; }"],
    ['for-of over a number', 2488, "export function f(n: number): void { for (const x of n) { void x; } }"],
    ['for-await over a number', 2504, "export async function f(n: number): Promise<void> { for await (const x of n) { void x; } }"],
  ],
  expressions: [
    ['excess property', 2353, "export const o: { first: number } = { first: 1, quux: 2 };"],
    ['nested excess property', 2353, "export const o: { a: { first: number } } = { a: { first: 1, quux: 2 } };"],
    ['excess property in an argument', 2353, "const g = (o: { first: number }): number => o.first; export const v = g({ first: 1, quux: 2 });"],
    ['object spread missing a property', 2741, "const a = { x: 1 }; export const o: { x: number; y: number } = { ...a };"],
    ['object spread property type', 2322, "const a = { x: 'a' }; export const o: { x: number } = { ...a };"],
    ['spread of a number', 2698, "export const f = (n: number): object => ({ ...n });"],
    ['array spread', 2322, "export const xs: number[] = [...['a']];"],
    ['destructuring an unknown property', 2339, "const { quux } = { first: 1 }; export { quux };"],
    ['destructuring default', 2322, "const { a = 'x' }: { a?: number } = {}; export { a };"],
    ['unrelated assertion', 2352, "export const n = 'a' as number;"],
    ['satisfies property', 2322, "export const o = { a: 'x' } satisfies { a: number };"],
    ['satisfies excess property', 2353, "export const o = { first: 1, quux: 2 } satisfies { first: number };"],
    ['satisfies expression', 1360, "export const f = (s: string): string => s satisfies number;"],
    ['write to an as const property', 2540, "const o = { a: 1 } as const; o.a = 1; export {};"],
    ['push to an as const array', 2339, "const xs = [1] as const; xs.push(2); export {};"],
    ['readonly index signature', 2542, "export const f = (r: { readonly [k: string]: number }, k: string): void => { r[k] = 1; };"],
    ['readonly array element', 2542, "export const f = (r: readonly number[]): void => { r[0] = 1; };"],
    ['delete a readonly property', 2704, "export const f = (o: { readonly a?: number }): boolean => delete o.a;"],
    ['delete a required property', 2790, "export const f = (o: { a: number }): boolean => delete o.a;"],
    ['property assignment', 2322, "export const f = (o: { a: number }): void => { o.a = 'x'; };"],
    ['optional call', 2322, "export const f = (g?: () => number): number => g?.();"],
    ['nullish coalescing', 2322, "export const f = (a: string | null): string => a ?? 1;"],
    ['nullish assignment', 2322, "export function f(a: string | undefined): void { a ??= 1; }"],
    ['non-null assertion', 2322, "export const f = (v: string | undefined): number => v!;"],
    ['template literal value', 2322, "export const f = (n: number): 'a' => `a${n}`;"],
    ['conditional operator', 2322, "export const f = (b: boolean): number => (b ? 1 : 'x');"],
    ['left operand of *', 2362, "export const n = 'a' * 2;"],
    ['right operand of -', 2363, "export const n = 2 - 'a';"],
    ['number plus object', 2365, "export const f = (a: number, b: object): unknown => a + b;"],
    ['bigint plus number', 2365, "export const f = (a: bigint, b: number): unknown => a + b;"],
    ['number less than string', 2365, "export const f = (a: number, b: string): boolean => a < b;"],
    ['compound assignment', 2322, "let n = 1; n += 'x'; export { n };"],
    ['unary plus on a symbol', 2469, "export const f = (s: symbol): number => +s;"],
    ['increment of a string', 2356, "let s = 'a'; s++; export { s };"],
    ['increment of a const', 2588, "const n = 1; n++; export { n };"],
    ['in with a primitive', 2322, "export const f = (n: number): boolean => 'a' in n;"],
    ['instanceof on a primitive', 2358, "export const f = (n: number): boolean => n instanceof Date;"],
    ['instanceof with a plain object', 2359, "export const f = (o: object): boolean => o instanceof {};"],
    ['write to an enum member', 2540, "enum E { A } E.A = 1; export {};"],
    ['unknown name', 2304, "export const v = quuxMissing;"],
    ['type used as a value', 2693, "interface I { a: number } export const v = I;"],
    ['value used as a type', 2749, "const v = 1; export type T = v;"],
    ['uncalled function in a condition', 2774, "const g = (): boolean => true; export function f(): number { if (g) { return 1; } return 2; }"],
  ],
  modules: [
    ['missing export', 2305, { 'a.ts': "export const present = 1;", 'main.ts': "import { quux } from './a'; export const x = quux;" }],
    ['missing default export', 1192, { 'a.ts': "export const n = 1;", 'main.ts': "import a from './a'; export const x = a;" }],
    ['missing module', 2307, "import { a } from './missing'; export const x = a;"],
    ['local that is not exported', 2459, { 'a.ts': "const hidden = 1; export const shown = hidden;", 'main.ts': "import { hidden } from './a'; export const x = hidden;" }],
    ['import type used as a value', 1361, { 'a.ts': "export class A { a = 1 }", 'main.ts': "import type { A } from './a'; export const a = new A();" }],
    ['inline type import used as a value', 1361, { 'a.ts': "export class A { a = 1 }", 'main.ts': "import { type A } from './a'; export const a = new A();" }],
    ['export type used as a value', 1362, { 'a.ts': "class A { a = 1 } export type { A };", 'main.ts': "import { A } from './a'; export const a = new A();" }],
    ['imported value type', 2322, { 'a.ts': "export const n = 1;", 'main.ts': "import { n } from './a'; export const s: string = n;" }],
    ['imported function argument', 2345, { 'a.ts': "export function g(n: number): number { return n; }", 'main.ts': "import { g } from './a'; export const v = g('x');" }],
    ['value through a star re-export', 2322, { 'a.ts': "export const n = 1;", 'b.ts': "export * from './a';", 'main.ts': "import { n } from './b'; export const s: string = n;" }],
    ['old name of a renamed re-export', 2305, { 'a.ts': "export const value = 1;", 'b.ts': "export { value as quux } from './a';", 'main.ts': "import { value } from './b'; export const x = value;" }],
    ['interface through a type re-export', 2741, { 'a.ts': "export interface T { a: number }", 'b.ts': "export type { T } from './a';", 'main.ts': "import type { T } from './b'; export const t: T = {};" }],
    ['circular type references', 2322, { 'a.ts': "import type { B } from './b'; export interface A { b?: B; n: number }", 'b.ts': "import type { A } from './a'; export interface B { a: A }", 'main.ts': "import type { B } from './b'; export const b: B = { a: { n: 'x' } };" }],
    ['circular interface bases', 2310, { 'a.ts': "import type { B } from './main'; export interface A extends B { a: number }", 'main.ts': "import type { A } from './a'; export interface B extends A { b: number }" }],
    ['unknown namespace member', 2339, { 'a.ts': "export const first = 1;", 'main.ts': "import * as ns from './a'; export const x = ns.quux;" }],
    ['write to a namespace member', 2540, { 'a.ts': "export let n = 1;", 'main.ts': "import * as ns from './a'; ns.n = 2; export {};" }],
    ['write to an import', 2632, { 'a.ts': "export let n = 1;", 'main.ts': "import { n } from './a'; n = 2; export {};" }],
    ['import conflicting with a local', 2440, { 'a.ts': "export const n = 1;", 'main.ts': "import { n } from './a'; const n = 2; export { n };" }],
    ['redeclared export', 2451, "export const a = 1; export const a = 2;"],
    ['export of an unknown name', 2304, "export { quuxMissing };"],
    ['default class instance', 2322, { 'a.ts': "export default class C { n = 1 }", 'main.ts': "import C from './a'; export const s: string = new C().n;" }],
    ['dynamic import', 2322, { 'a.ts': "export const n = 1;", 'main.ts': "export const f = async (): Promise<string> => (await import('./a')).n;" }],
    ['typeof import', 2322, { 'a.ts': "export const n: number = 1;", 'main.ts': "export const v: typeof import('./a').n = 'x';" }],
    ['imported generic without arguments', 2314, { 'a.ts': "export interface Box<T> { v: T }", 'main.ts': "import type { Box } from './a'; export type B = Box;" }],
    ['error in a dependency only', 2322, { 'a.ts': "export const n: number = 'x';", 'main.ts': "import { n } from './a'; export const m: number = n;" }],
  ],
  strictOptions: [
    ['exact optional literal', 2375, "export const o: { a?: number } = { a: undefined };", EXACT],
    ['exact optional shorthand', 2375, "export const f = (a: number | undefined): { a?: number } => ({ a });", EXACT],
    ['exact optional write', 2412, "export const f = (o: { a?: number }): void => { o.a = undefined; };", EXACT],
    ['exact optional argument', 2379, "const g = (o: { a?: number }): void => { void o; }; g({ a: undefined }); export {};", EXACT],
    ['exact optional Partial', 2375, "export const o: Partial<{ a: number }> = { a: undefined };", EXACT],
    ['unchecked index in a loop', 2322, "export function f(xs: string[]): string { for (let i = 0; i < xs.length; i++) { return xs[i]; } return ''; }", UNCHECKED],
    ['unchecked index as an argument', 2345, "const g = (n: number): number => n; export const f = (xs: number[]): number => g(xs[0]);", UNCHECKED],
    ['unchecked record member', 2532, "export const f = (m: Record<string, { a: number }>, k: string): number => m[k].a;", UNCHECKED],
    ['implicit return after if', 7030, "export function f(b: boolean) { if (b) { return 1; } }", RETURNS],
    ['implicit return in an arrow', 7030, "export const f = (b: boolean) => { if (b) { return 1; } };", RETURNS],
    ['implicit return in else branch', 7030, "export function f(b: boolean) { if (b) { return 1; } else { let x = 2; void x; } }", RETURNS],
    ['fallthrough into default', 7029, "export function f(k: string): number { let r = 0; switch (k) { case 'a': r = 1; default: r += 2; } return r; }", FALLTHROUGH],
    ['fallthrough on one path', 7029, "export function f(k: string, b: boolean): number { let r = 0; switch (k) { case 'a': if (b) { break; } r = 1; case 'b': r = 2; break; } return r; }", FALLTHROUGH],
    ['unused local', 6133, "const unused = 1; export {};", { noUnusedLocals: true }],
    ['unused parameter', 6133, "export function f(unused: number): number { return 1; }", { noUnusedParameters: true }],
    ['unused label', 7028, "export function f(): void { unused: for (;;) { break; } }", { allowUnusedLabels: false }],
    ['index signature by dot', 4111, "export const f = (r: Record<string, number>): number => r.a;", { noPropertyAccessFromIndexSignature: true }],
    ['enum under erasableSyntaxOnly', 1294, "export enum E { A }", { erasableSyntaxOnly: true }],
    ['type import under verbatimModuleSyntax', 1484, { 'a.ts': "export type T = number;", 'main.ts': "import { T } from './a'; export const v: T = 1;" }, { verbatimModuleSyntax: true }],
    ['type re-export under isolatedModules', 1205, { 'a.ts': "export type T = number;", 'main.ts': "export { T } from './a';" }, { isolatedModules: true }],
  ],
};

/**
 * Clean programs the native checker is known to accept without falling back
 * (the same sources as `accepted` in packages/check/test/v2-soundness.test.mts).
 */
const MUST_ACCEPT: Record<string, readonly CleanRow[]> = {
  controlFlow: [
    ['variable assigned on both branches', "export function f(b: boolean): string { let r: string; if (b) { r = 'x' } else { r = 'y' } return r }"],
    ['variable assigned before use', "export function f(): number { let r: number; r = 1; return r }"],
    ['definite variable', "export function f(): number { let r!: number; return r }"],
    ['variable including undefined', "export function f(): number | undefined { let r: number | undefined; return r }"],
    ['variable assigned in try with a returning catch', "export function f(g: () => number): number { let r: number; try { r = g() } catch { return 0 } return r }"],
    ['early return before the assignment', "export function f(b: boolean): number { let r: number; if (b) { return 0 } r = 1; return r }"],
    ['switch with a throwing default clause', "export function f(k: string): number { let r: number; switch (k) { case 'a': r = 1; break; default: throw new Error('k') } return r }"],
    ['else branch calling an explicit never function', "function fail(): never { throw new Error() } export function f(b: boolean): number { let r: number; if (b) { r = 1 } else { fail() } return r }"],
  ],
  classes: [
    ['field without strictPropertyInitialization', "export class Q { x: number }", { strictPropertyInitialization: false }],
    ['initialized field', "export class Q { x: number = 1 }"],
    ['optional field', "export class Q { x?: number }"],
    ['definite field', "export class Q { x!: number }"],
    ['field assigned in the constructor', "export class Q { x: number; constructor(x: number) { this.x = x } }"],
    ['class used after its declaration', "class C {} export const c = new C();"],
    ['class used in a deferred body', "export function f(): C { return new C() } class C {}"],
    ['earlier field in an initializer', "export class C { b = 1; a = this.b }"],
    ['private name inside its class', "export class C { #x = 1; f(): number { return this.#x } }"],
    ['class chain', "class A { a = 1 } class B extends A { b = 2 } export class C extends B { c = 3 }"],
    ['interface chain', "export interface C extends B { c: number } export interface B extends A { b: number } export interface A { a: number }"],
  ],
  expressions: [
    ['mutable index signature', "export function f(r: { [k: string]: number }, k: string): void { r[k] = 1; r.foo = 2 }"],
    ['mutable array element', "export function f(r: number[]): void { r[0] = 1 }"],
  ],
};

/** Clean programs that are reported but do not fail the run: the native checker may still decline them. */
const CLEAN: Record<string, readonly CleanRow[]> = {
  'types/literal': [['matching literals', "export const a: 'a' | 'b' = 'a'; export const id: `id-${number}` = 'id-1';"]],
  'types/union': [['narrowed union', "export const f = (v: string | number): string => (typeof v === 'string' ? v : v.toFixed());"]],
  'types/tuple': [['tuple with rest and optional elements', "export const t: [string, ...number[]] = ['a', 1, 2]; export const u: [number, string?] = [1];"]],
  'types/generics': [
    ['constrained identity', "const g = <T extends string>(x: T): T => x; export const v: 'a' = g('a');"],
    ['keyof getter', "const get = <T, K extends keyof T>(o: T, k: K): T[K] => o[k]; export const v: number = get({ a: 1 }, 'a');"],
  ],
  'types/conditional': [['infer element', "type El<T> = T extends (infer U)[] ? U : never; export const v: El<string[]> = 'x';"]],
  'types/mapped': [['Partial and Record', "export const p: Partial<{ a: number }> = {}; export const r: Record<'a' | 'b', number> = { a: 1, b: 2 };"]],
  'types/indexedAccess': [['checked element', "export const f = (xs: number[]): number => xs[0] ?? 0;", UNCHECKED]],
  controlFlow: [['exhaustive discriminated union', "type S = { k: 'c'; r: number } | { k: 's'; w: number }; export function f(s: S): number { switch (s.k) { case 'c': return s.r; case 's': return s.w; default: { const n: never = s; return n; } } }"]],
  functions: [
    ['overloads', "function g(a: string): string; function g(a: number): number; function g(a: string | number): string | number { return a; } export const v: number = g(1);"],
    ['async function', "export async function f(p: Promise<number>): Promise<number> { return (await p) + 1; }"],
    ['generator', "export function* g(): Generator<number, string, unknown> { yield 1; return 'a'; }"],
  ],
  expressions: [['satisfies and as const', "export const o = { a: 1 } satisfies { a: number }; export const xs = [1, 2] as const; export const x: 1 = xs[0];"]],
  modules: [
    ['circular type references', { 'a.ts': "import type { B } from './b'; export interface A { b?: B; n: number }", 'b.ts': "import type { A } from './a'; export interface B { a: A }", 'main.ts': "import type { B } from './b'; export const b: B = { a: { n: 1 } };" }],
    ['star re-export', { 'a.ts': "export const n: number = 1;", 'b.ts': "export * from './a';", 'main.ts': "import { n } from './b'; export const m: number = n;" }],
  ],
  strictOptions: [['exact optional property left out', "export const o: { a?: number } = {};", EXACT]],
};

function toCase(
  category: string,
  name: string,
  source: Source,
  options: CompilerOptionsJson | undefined,
  expectedCode: number | null,
  mustAccept: boolean,
): ConformanceCase {
  return {
    id: `${category}: ${expectedCode === null ? 'accepts' : 'rejects'} ${name}`,
    category,
    files: typeof source === 'string' ? { 'main.ts': source } : source,
    options: { ...BASE_OPTIONS, ...options },
    expectedCode,
    mustAccept,
  };
}

export function conformanceCases(): ConformanceCase[] {
  const cases: ConformanceCase[] = [];
  for (const [category, rows] of Object.entries(REJECTED)) {
    for (const [name, code, source, options] of rows) cases.push(toCase(category, name, source, options, code, false));
  }
  for (const [table, mustAccept] of [[MUST_ACCEPT, true], [CLEAN, false]] as const) {
    for (const [category, rows] of Object.entries(table)) {
      for (const [name, source, options] of rows) cases.push(toCase(category, name, source, options, null, mustAccept));
    }
  }
  const seen = new Set<string>();
  for (const { id } of cases) {
    if (seen.has(id)) throw new Error(`Duplicate conformance case: ${id}`);
    seen.add(id);
  }
  return cases;
}

const toPosix = (fileName: string): string => fileName.replaceAll('\\', '/');

/**
 * Runs tsc in memory. Cases that share compiler options share one program, so
 * the library is bound and its globals are merged once per option set. This
 * is only valid because every file is a module: scripts would share a scope.
 */
function runOracle(cases: readonly ConformanceCase[], caseDirs: readonly string[]): OracleDiagnostic[][] {
  const results: OracleDiagnostic[][] = cases.map(() => []);
  const libraryFiles = new Map<string, ts.SourceFile | undefined>();
  const groups = new Map<string, number[]>();
  cases.forEach((testCase, index) => {
    const key = JSON.stringify(testCase.options);
    const group = groups.get(key);
    if (group) group.push(index);
    else groups.set(key, [index]);
  });

  for (const indices of groups.values()) {
    const sources = new Map<string, string>();
    const owners = new Map<string, number>();
    const directories = new Set<string>();
    for (const index of indices) {
      const dir = toPosix(caseDirs[index]);
      directories.add(dir);
      for (const [name, text] of Object.entries(cases[index].files)) {
        sources.set(`${dir}/${name}`, text);
        owners.set(`${dir}/${name}`, index);
      }
    }

    const converted = ts.convertCompilerOptionsFromJson(cases[indices[0]].options, rootDir);
    if (converted.errors.length > 0) {
      const message = ts.flattenDiagnosticMessageText(converted.errors[0].messageText, '\n');
      throw new Error(`Invalid compiler options in ${cases[indices[0]].id}: ${message}`);
    }
    const host = ts.createCompilerHost(converted.options);
    const loadFromDisk = host.getSourceFile.bind(host);
    host.fileExists = (fileName) => sources.has(fileName) || ts.sys.fileExists(fileName);
    host.readFile = (fileName) => sources.get(fileName) ?? ts.sys.readFile(fileName);
    host.directoryExists = (dir) => directories.has(dir) || ts.sys.directoryExists(dir);
    host.getSourceFile = (fileName, languageVersionOrOptions, onError) => {
      const text = sources.get(fileName);
      if (text !== undefined) return ts.createSourceFile(fileName, text, languageVersionOrOptions);
      if (!libraryFiles.has(fileName)) {
        libraryFiles.set(fileName, loadFromDisk(fileName, languageVersionOrOptions, onError));
      }
      return libraryFiles.get(fileName);
    };

    const program = ts.createProgram([...sources.keys()], converted.options, host);
    for (const fileName of sources.keys()) {
      const file = program.getSourceFile(fileName);
      if (!file || !ts.isExternalModule(file)) {
        throw new Error(`${cases[owners.get(fileName) ?? 0].id}: ${path.basename(fileName)} must be a module`);
      }
    }
    for (const diagnostic of ts.getPreEmitDiagnostics(program)) {
      if (diagnostic.category !== ts.DiagnosticCategory.Error) continue;
      const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
      const owner = diagnostic.file ? owners.get(diagnostic.file.fileName) : undefined;
      if (owner === undefined) throw new Error(`tsc reported TS${diagnostic.code} outside the cases: ${message}`);
      results[owner].push({ code: diagnostic.code, message });
    }
  }
  return results;
}

const NATIVE_TIMEOUT_MS = 30_000;

/** Exit 1 must come with diagnostics; an aborting runtime can use the same status. */
function reportsDiagnostics(stdout: string): boolean {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return Array.isArray(parsed) && parsed.length > 0;
  } catch {
    return false;
  }
}

function runNative(binary: string, configPath: string): Promise<NativeResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ['check', '-p', configPath, '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: NATIVE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status, signal) => {
      let crash: string | null = null;
      if (signal !== null) crash = `killed by ${signal} (a crash, or the ${NATIVE_TIMEOUT_MS}ms timeout)`;
      else if (status !== 0 && status !== 1 && status !== 2) crash = `unexpected exit status ${status}`;
      else if (status === 1 && !reportsDiagnostics(stdout)) crash = 'exit status 1 without diagnostics';
      resolve({ status, signal, output: `${stdout}${stderr}`.trim(), crash });
    });
  });
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
  return results;
}

function describe(testCase: ConformanceCase, result: CaseResult, reason: string): string {
  const lines = [`${testCase.id} — ${reason}`];
  for (const { code, message } of result.tsc) lines.push(`  tsc: TS${code}: ${message.replaceAll('\n', '\n    ')}`);
  if (result.native.output) lines.push(`  native: ${result.native.output.slice(0, 1000)}`);
  for (const [name, text] of Object.entries(testCase.files)) lines.push(`  ${name}: ${text}`);
  return lines.join('\n');
}

function evaluate(
  cases: readonly ConformanceCase[],
  results: CaseResult[],
  timing: { tscMs: number; nativeMs: number },
): ConformanceReport {
  const falseNegatives: string[] = [];
  const crashes: string[] = [];
  const cleanRegressions: string[] = [];
  const falsePositives: string[] = [];
  const oracleMismatches: string[] = [];
  const categories: Record<string, CategorySummary> = {};
  let tscErrors = 0;
  let nativeRejected = 0;
  let nativeDeclined = 0;
  let nativeAccepted = 0;
  let cleanDeclined = 0;

  cases.forEach((testCase, index) => {
    const result = results[index];
    const { tsc, native } = result;
    const rejectedByTsc = tsc.length > 0;
    const category = (categories[testCase.category] ??= { total: 0, tscErrors: 0, falseNegatives: 0 });
    category.total++;
    if (rejectedByTsc) {
      tscErrors++;
      category.tscErrors++;
    }

    const { expectedCode } = testCase;
    const asExpected = expectedCode === null
      ? !rejectedByTsc
      : expectedCode === ANY_ERROR ? rejectedByTsc : tsc.some(({ code }) => code === expectedCode);
    if (!asExpected) {
      const expected = expectedCode === null ? 'no error' : expectedCode === ANY_ERROR ? 'an error' : `TS${expectedCode}`;
      const actual = tsc.map(({ code }) => `TS${code}`).join(', ') || 'no error';
      oracleMismatches.push(`${testCase.id} — expected ${expected} from tsc, got ${actual}`);
    }

    if (native.crash !== null) {
      crashes.push(describe(testCase, result, native.crash));
    } else if (rejectedByTsc) {
      if (native.status === 0) {
        category.falseNegatives++;
        falseNegatives.push(describe(testCase, result, 'tsc reports an error but native exits 0'));
      } else if (native.status === 1) nativeRejected++;
      else nativeDeclined++;
    } else {
      if (native.status === 0) nativeAccepted++;
      else if (native.status === 1) falsePositives.push(describe(testCase, result, 'tsc is clean but native reports an error'));
      else cleanDeclined++;
      if (testCase.mustAccept && native.status !== 0) {
        cleanRegressions.push(describe(testCase, result, `native must accept this program, got exit ${native.status}`));
      }
    }
  });

  return {
    ok: falseNegatives.length === 0 && crashes.length === 0 && cleanRegressions.length === 0 && oracleMismatches.length === 0,
    summary: {
      total: cases.length,
      tscErrors,
      nativeRejected,
      nativeDeclined,
      falseNegatives: falseNegatives.length,
      tscClean: cases.length - tscErrors,
      nativeAccepted,
      cleanDeclined,
      falsePositives: falsePositives.length,
      crashes: crashes.length,
      cleanRegressions: cleanRegressions.length,
      oracleMismatches: oracleMismatches.length,
      ...timing,
      categories,
    },
    falseNegatives,
    crashes,
    cleanRegressions,
    falsePositives,
    oracleMismatches,
    cases: results,
  };
}

export async function runConformance(
  { binary = DEFAULT_BINARY, filter = '', concurrency = os.cpus().length }: {
    binary?: string;
    filter?: string;
    concurrency?: number;
  } = {},
): Promise<ConformanceReport> {
  const cases = conformanceCases().filter(({ id }) => id.includes(filter));
  if (cases.length === 0) throw new Error(`No conformance case matches "${filter}"`);

  const workDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pulsec-conformance-'));
  try {
    const caseDirs = cases.map((_, index) => path.join(workDir, String(index).padStart(4, '0')));
    cases.forEach(({ files, options }, index) => {
      fs.mkdirSync(caseDirs[index]);
      const config = { compilerOptions: options, include: ['*.ts'] };
      fs.writeFileSync(path.join(caseDirs[index], 'tsconfig.json'), JSON.stringify(config));
      for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(caseDirs[index], name), text);
    });

    const tscStart = performance.now();
    const tsc = runOracle(cases, caseDirs);
    const nativeStart = performance.now();
    const native = await mapWithConcurrency(caseDirs, concurrency, (dir) =>
      runNative(path.resolve(binary), path.join(dir, 'tsconfig.json')));
    const timing = { tscMs: nativeStart - tscStart, nativeMs: performance.now() - nativeStart };

    const results = cases.map(({ id, category }, index) => ({ id, category, tsc: tsc[index], native: native[index] }));
    return evaluate(cases, results, timing);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

type CliOptions = { binary: string; json: string | null; filter: string; help: boolean };

function parseArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = { binary: DEFAULT_BINARY, json: null, filter: '', help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--binary' && i + 1 < argv.length) {
      opts.binary = argv[++i];
    } else if (arg === '--json' && i + 1 < argv.length) {
      opts.json = argv[++i];
    } else if (arg === '--filter' && i + 1 < argv.length) {
      opts.filter = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printReport({ summary, ...report }: ConformanceReport): void {
  for (const [category, { total, tscErrors, falseNegatives }] of Object.entries(summary.categories)) {
    console.log(`[conformance] ${category}: ${total} cases, ${tscErrors} rejected by tsc, ${falseNegatives} missed`);
  }
  for (const item of report.oracleMismatches) console.warn(`[conformance] WARN oracle mismatch: ${item}`);
  for (const item of report.falsePositives) console.warn(`[conformance] WARN false positive: ${item}`);
  for (const item of report.cleanRegressions) console.error(`[conformance] FAIL clean regression: ${item}`);
  for (const item of report.crashes) console.error(`[conformance] FAIL crash: ${item}`);
  for (const item of report.falseNegatives) console.error(`[conformance] FAIL FALSE NEGATIVE: ${item}`);
  console.log(
    `[conformance] total=${summary.total} tscErrors=${summary.tscErrors} nativeRejected=${summary.nativeRejected} ` +
      `nativeDeclined=${summary.nativeDeclined} falseNegatives=${summary.falseNegatives} crashes=${summary.crashes}`,
  );
  console.log(
    `[conformance] tscClean=${summary.tscClean} nativeAccepted=${summary.nativeAccepted} ` +
      `cleanDeclined=${summary.cleanDeclined} falsePositives=${summary.falsePositives} ` +
      `cleanRegressions=${summary.cleanRegressions} oracleMismatches=${summary.oracleMismatches}`,
  );
  console.log(
    `[conformance] ${report.ok ? 'PASS' : 'FAIL'} (typescript ${ts.version}, ` +
      `tsc ${summary.tscMs.toFixed(0)}ms, native ${summary.nativeMs.toFixed(0)}ms)`,
  );
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        'Usage: node scripts/conformance-gate.mts [options]',
        '',
        'Options:',
        '  --binary <path>        Path to pulsec-check-c binary',
        '  --json <path>          Write JSON summary to file',
        '  --filter <substring>   Run only the cases whose "category: name" contains the substring',
        '  -h, --help             Show this help message',
      ].join('\n'),
    );
    return;
  }
  if (!fs.existsSync(opts.binary)) {
    throw new Error(`pulsec-check-c binary not found at ${opts.binary}. Build it with: (cd packages/check/c-native && node build.mjs)`);
  }

  const report = await runConformance({ binary: opts.binary, filter: opts.filter });
  printReport(report);
  if (opts.json) {
    const outPath = path.resolve(opts.json);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify({ typescript: ts.version, ...report }, null, 2)}\n`);
  }
  if (!report.ok) process.exitCode = 1;
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err: unknown) => {
    console.error(`[conformance] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  });
}
