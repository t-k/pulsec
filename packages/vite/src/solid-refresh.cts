import type { Program, Node } from 'estree';

const { createHash } = require('node:crypto') as typeof import('node:crypto');

const refreshId = 'virtual:pulsec-solid-refresh';
const refreshRuntime = `
import { createSignal, createMemo, untrack, getOwner, onCleanup, batch } from "solid-js";

// "signature" identifies the module code outside of its components. "shared" tells that this code creates values (a
// context, a signal, a class) that the components of one module version have to have in common.
export function $$registry(previous, signature, shared) {
  return { components: new Map(), previous, exports: new Map(), signature, shared };
}

export function $$component(registry, name, fn) {
  const prior = registry.previous?.components.get(name);
  const sig = prior?.sig ?? createSignal(fn, { equals: false });
  const comp = prior?.comp ?? (props => {
    let active = true;
    if (getOwner()) onCleanup(() => { active = false; });
    return createMemo(() => {
      const render = sig[0]();
      return active ? untrack(() => render(props)) : undefined;
    });
  });
  const source = Function.prototype.toString.call(fn);
  registry.components.set(name, { sig, comp, fn, source });
  return comp;
}

export function $$accept(prev, next, mod, hot) {
  const invalidate = () => {
    if (prev) prev.previous = undefined;
    if (next) {
      next.previous = undefined;
      for (const entry of next.components.values()) {
        try { entry.sig[1](() => entry.fn); } catch {}
      }
    }
    if (hot?.data) hot.data.pulsecSolid = undefined;
    hot.invalidate();
  };
  try {
    if (!mod || next?.previous !== prev || !prev.exports || !next.exports ||
        prev.signature !== next.signature || prev.components.size !== next.components.size ||
        Object.keys(mod).length !== prev.exports.size) return invalidate();
    for (const [name, value] of prev.exports) {
      if (!Object.hasOwn(mod, name) || !Object.is(value, mod[name])) return invalidate();
    }
    for (const name of prev.components.keys()) {
      if (!next.components.has(name)) return invalidate();
    }
    next.previous = undefined;
    if (prev) prev.previous = undefined;
    const changed = [...next.components].filter(([name, entry]) => prev.components.get(name)?.source !== entry.source);
    // An unchanged component still reads the shared values of the previous module version.
    const updated = next.shared && changed.length > 0 ? [...next.components] : changed;
    batch(() => {
      for (const [, entry] of updated) entry.sig[1](() => entry.fn);
    });
  } catch {
    invalidate();
  }
}
`;

export interface SourceMapLike {
  version?: number;
  file?: string;
  sourceRoot?: string;
  sources?: string[];
  sourcesContent?: Array<string | null>;
  names?: string[];
  mappings: string;
}

export interface RefreshSolidResult {
  code: string;
  map: SourceMapLike | null;
}

type Positioned = Node & { start: number; end: number };
const start = (node: Node) => (node as Positioned).start;
const end = (node: Node) => (node as Positioned).end;

const { decodeVlqSegment, encodeVlq } = require('./source-map.cjs') as {
  decodeVlqSegment(segment: string): number[];
  encodeVlq(value: number): string;
};

function shiftSourceMapColumns(
  map: SourceMapLike,
  originalCode: string,
  appliedEdits: ReadonlyArray<readonly [number, string]>,
): SourceMapLike {
  if (!appliedEdits.length || !map.mappings) return map;
  const editsByLine = new Map<number, Array<[number, number]>>();
  let line = 0;
  let lineStart = 0;
  let scan = 0;
  for (const [pos, insert] of appliedEdits) {
    if (!insert.length) continue;
    while (scan < pos) {
      if (originalCode.charCodeAt(scan) === 10) {
        line++;
        lineStart = scan + 1;
      }
      scan++;
    }
    let list = editsByLine.get(line);
    if (!list) {
      list = [];
      editsByLine.set(line, list);
    }
    list.push([pos - lineStart, insert.length]);
  }
  if (!editsByLine.size) return map;

  const lines = map.mappings.split(';');
  for (const [lineIdx, lineEdits] of editsByLine) {
    if (lineIdx >= lines.length || !lines[lineIdx]) continue;
    const segments = lines[lineIdx].split(',');
    let origCol = 0;
    let prevShiftedCol = 0;
    for (let s = 0; s < segments.length; s++) {
      const seg = segments[s];
      if (!seg) continue;
      const fields = decodeVlqSegment(seg);
      if (!fields.length) continue;
      origCol += fields[0];
      let delta = 0;
      for (let e = 0; e < lineEdits.length; e++) {
        if (origCol >= lineEdits[e][0]) delta += lineEdits[e][1];
        else break;
      }
      const shiftedCol = origCol + delta;
      fields[0] = shiftedCol - prevShiftedCol;
      prevShiftedCol = shiftedCol;
      let encoded = '';
      for (let f = 0; f < fields.length; f++) encoded += encodeVlq(fields[f]);
      segments[s] = encoded;
    }
    lines[lineIdx] = segments.join(',');
  }
  return { ...map, mappings: lines.join(';') };
}

function isAstNode(value: unknown): value is Record<string, unknown> & { type: string } {
  return value !== null && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string';
}

function collectPatternNames(pattern: unknown, out: Set<string>): void {
  if (!isAstNode(pattern)) return;
  switch (pattern.type) {
    case 'Identifier':
      if (typeof pattern.name === 'string') out.add(pattern.name);
      return;
    case 'AssignmentPattern':
      collectPatternNames(pattern.left, out);
      return;
    case 'RestElement':
      collectPatternNames(pattern.argument, out);
      return;
    case 'ArrayPattern':
      if (Array.isArray(pattern.elements)) {
        for (const el of pattern.elements) collectPatternNames(el, out);
      }
      return;
    case 'ObjectPattern':
      if (Array.isArray(pattern.properties)) {
        for (const prop of pattern.properties) {
          if (!isAstNode(prop)) continue;
          if (prop.type === 'RestElement') collectPatternNames(prop.argument, out);
          else if (prop.type === 'Property') collectPatternNames(prop.value, out);
        }
      }
      return;
  }
}

function patternReferencesBinding(pattern: unknown, targets: ReadonlySet<string>, shadowed: ReadonlySet<string>): boolean {
  if (!isAstNode(pattern)) return false;
  switch (pattern.type) {
    case 'Identifier':
      return false;
    case 'AssignmentPattern':
      return patternReferencesBinding(pattern.left, targets, shadowed)
        || referencesBinding(pattern.right, targets, shadowed);
    case 'RestElement':
      return patternReferencesBinding(pattern.argument, targets, shadowed);
    case 'ArrayPattern':
      return Array.isArray(pattern.elements)
        && pattern.elements.some(el => patternReferencesBinding(el, targets, shadowed));
    case 'ObjectPattern':
      return Array.isArray(pattern.properties) && pattern.properties.some(prop => {
        if (!isAstNode(prop)) return false;
        if (prop.type === 'RestElement') return patternReferencesBinding(prop.argument, targets, shadowed);
        if (prop.type === 'Property') {
          return (Boolean(prop.computed) && referencesBinding(prop.key, targets, shadowed))
            || patternReferencesBinding(prop.value, targets, shadowed);
        }
        return false;
      });
    default:
      return false;
  }
}

function collectBlockDeclarations(stmts: readonly unknown[], out: Set<string>): void {
  for (const stmt of stmts) {
    if (!isAstNode(stmt)) continue;
    if (stmt.type === 'VariableDeclaration' && Array.isArray(stmt.declarations)) {
      for (const decl of stmt.declarations) {
        if (isAstNode(decl)) collectPatternNames(decl.id, out);
      }
    } else if ((stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') && isAstNode(stmt.id)) {
      if (typeof stmt.id.name === 'string') out.add(stmt.id.name);
    }
  }
}

function referencesBinding(node: unknown, targets: ReadonlySet<string>, shadowed: ReadonlySet<string>): boolean {
  if (!isAstNode(node)) return false;
  switch (node.type) {
    case 'Identifier':
      return typeof node.name === 'string' && targets.has(node.name) && !shadowed.has(node.name);
    case 'Literal':
    case 'MetaProperty':
    case 'BreakStatement':
    case 'ContinueStatement':
      return false;
    case 'LabeledStatement':
      return referencesBinding(node.body, targets, shadowed);
    case 'MemberExpression':
      return referencesBinding(node.object, targets, shadowed)
        || (Boolean(node.computed) && referencesBinding(node.property, targets, shadowed));
    case 'Property':
      return (Boolean(node.computed) && referencesBinding(node.key, targets, shadowed))
        || referencesBinding(node.value, targets, shadowed);
    case 'MethodDefinition':
    case 'PropertyDefinition':
      return (Boolean(node.computed) && referencesBinding(node.key, targets, shadowed))
        || referencesBinding(node.value, targets, shadowed);
    case 'VariableDeclarator':
      return patternReferencesBinding(node.id, targets, shadowed)
        || referencesBinding(node.init, targets, shadowed);
    case 'CatchClause': {
      if (patternReferencesBinding(node.param, targets, shadowed)) return true;
      const next = new Set(shadowed);
      collectPatternNames(node.param, next);
      return referencesBinding(node.body, targets, next);
    }
    case 'BlockStatement': {
      if (!Array.isArray(node.body)) return false;
      const next = new Set(shadowed);
      collectBlockDeclarations(node.body, next);
      return node.body.some(stmt => referencesBinding(stmt, targets, next));
    }
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement': {
      const next = new Set(shadowed);
      const head = node.type === 'ForStatement' ? node.init : node.left;
      if (isAstNode(head) && head.type === 'VariableDeclaration' && Array.isArray(head.declarations)) {
        for (const decl of head.declarations) {
          if (isAstNode(decl)) collectPatternNames(decl.id, next);
        }
      }
      if (referencesBinding(head, targets, next)) return true;
      if (node.type === 'ForStatement') {
        return referencesBinding(node.test, targets, next)
          || referencesBinding(node.update, targets, next)
          || referencesBinding(node.body, targets, next);
      }
      return referencesBinding(node.right, targets, next)
        || referencesBinding(node.body, targets, next);
    }
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression': {
      const params = Array.isArray(node.params) ? node.params : [];
      if (params.some(p => patternReferencesBinding(p, targets, shadowed))) return true;
      const next = new Set(shadowed);
      if (isAstNode(node.id) && typeof node.id.name === 'string') next.add(node.id.name);
      for (const p of params) collectPatternNames(p, next);
      return referencesBinding(node.body, targets, next);
    }
    default:
      for (const key of Object.keys(node)) {
        if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
        const val = node[key];
        if (Array.isArray(val)) {
          if (val.some(item => referencesBinding(item, targets, shadowed))) return true;
        } else if (isAstNode(val)) {
          if (referencesBinding(val, targets, shadowed)) return true;
        }
      }
      return false;
  }
}

type FunctionNode = Node & {
  async?: boolean;
  generator?: boolean;
  params: Node[];
};

function isSolidComponent(fn: FunctionNode, solidBindings: ReadonlySet<string>): boolean {
  if (fn.async || fn.generator || fn.params.length > 1) return false;
  return referencesBinding(fn, solidBindings, new Set());
}

const MOUNT_FUNCTIONS = new Set(['render', 'hydrate']);

// Whether the module mounts an application. Running it again would mount a second one next to the first.
function mountsApplication(body: Program['body']): boolean {
  const mounts = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of body) {
    if (statement.type !== 'ImportDeclaration' || statement.source.value !== 'solid-js/web') continue;
    for (const spec of statement.specifiers) {
      if (spec.type === 'ImportNamespaceSpecifier') namespaces.add(spec.local.name);
      else if (spec.type === 'ImportSpecifier') {
        const imported = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value;
        if (MOUNT_FUNCTIONS.has(String(imported))) mounts.add(spec.local.name);
      }
    }
  }
  const usesNamespaceMount = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(usesNamespaceMount);
    if (!isAstNode(value)) return false;
    if (value.type === 'MemberExpression' && isAstNode(value.object) && value.object.type === 'Identifier' &&
        namespaces.has(String(value.object.name)) && isAstNode(value.property)) {
      const { property } = value;
      if (MOUNT_FUNCTIONS.has(String(property.type === 'Literal' ? property.value : property.name))) return true;
    }
    return Object.values(value).some(usesNamespaceMount);
  };
  const statements = body.filter(statement => statement.type !== 'ImportDeclaration');
  return (mounts.size > 0 && statements.some(statement => referencesBinding(statement, mounts, new Set()))) ||
    (namespaces.size > 0 && usesNamespaceMount(statements));
}

// Runtime imports and helpers that the compiler puts in front of the module. They follow the JSX of the components.
function isGeneratedStatement(statement: Program['body'][number]): boolean {
  const isGenerated = (id: unknown): boolean =>
    isAstNode(id) && id.type === 'Identifier' && String(id.name).startsWith('_pSolid');
  if (statement.type === 'ImportDeclaration') {
    return statement.specifiers.length > 0 && statement.specifiers.every(spec => isGenerated(spec.local));
  }
  if (statement.type === 'FunctionDeclaration') return isGenerated(statement.id);
  return statement.type === 'VariableDeclaration' && statement.declarations.every(({ id }) => isGenerated(id));
}

function isStatelessValue(node: Node | null | undefined): boolean {
  switch (node?.type) {
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
    case 'Literal':
      return true;
    case 'UnaryExpression':
      return isStatelessValue(node.argument);
    case 'TemplateLiteral':
      return node.expressions.length === 0;
    default:
      return false;
  }
}

// Whether the statement creates a value with an identity or a state of its own.
function createsSharedValue(statement: Program['body'][number]): boolean {
  const node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
  if (node?.type === 'ClassDeclaration') return true;
  return node?.type === 'VariableDeclaration' &&
    node.declarations.some(({ init }) => node.kind !== 'const' || !isStatelessValue(init));
}

// The code that a component update does not replace, with a placeholder for each component.
function signModuleCode(code: string, body: Program['body'], components: ReadonlyArray<readonly [Node, string]>): string {
  const hash = createHash('sha256');
  for (const statement of body) {
    if (isGeneratedStatement(statement)) continue;
    let from = start(statement);
    for (const [node, name] of components) {
      if (start(node) < from || end(node) > end(statement)) continue;
      hash.update(code.slice(from, start(node))).update(`\0component ${name}\0`);
      from = end(node);
    }
    hash.update(code.slice(from, end(statement))).update('\0');
  }
  return hash.digest('base64url').slice(0, 22);
}

// Use Vite's own lexer/parser so regexp, template interpolation and ASI follow
// the same grammar as the module loader. Only visit direct program children.
function refreshSolid(
  code: string,
  parse?: (source: string) => unknown,
  map?: SourceMapLike | null,
): RefreshSolidResult {
  const inputMap = map ?? null;
  if (!code.includes('solid-js/web') && !code.includes('_pSolid')) return { code, map: inputMap };
  let body: Program['body'];
  try {
    body = ((parse ?? require('vite').parseAst)(code) as Program).body;
  } catch {
    return { code, map: inputMap };
  }
  const solidBindings = new Set<string>();
  for (const statement of body) {
    if (statement.type === 'ImportDeclaration' && statement.source.value === 'solid-js/web') {
      for (const spec of statement.specifiers) {
        if (spec.local.type === 'Identifier') solidBindings.add(spec.local.name);
      }
    }
  }
  if (!solidBindings.size) return { code, map: inputMap };
  // Without a self-accepting module, Vite reloads the page, which starts from an empty root.
  if (mountsApplication(body)) return { code, map: inputMap };
  // Native Solid JSX lowering wraps DOM creation in top-level `_pSolid*` helpers (e.g. `_pSolidDom`).
  for (const statement of body) {
    if (
      statement.type === 'FunctionDeclaration'
      && statement.id?.type === 'Identifier'
      && statement.id.name.startsWith('_pSolid')
      && referencesBinding(statement, solidBindings, new Set())
    ) {
      solidBindings.add(statement.id.name);
    }
  }

  let prefix = '$$pulsec';
  while (code.includes(prefix)) prefix += '_';
  const reg = prefix + 'Registry';
  const api = prefix + 'Refresh';
  const edits: [number, string][] = [];
  const bindings: string[] = [];
  const components: [Node, string][] = [];
  let safe = true;
  let header = '';
  let offset = code.startsWith('#!') ? code.indexOf('\n') + 1 : 0;
  const record = (name: string, local: string) => bindings.push(`${reg}.exports.set(${JSON.stringify(name)},${local});`);
  function wrap(node: Node, name: string) {
    components.push([node, name]);
    edits.push([start(node), `${api}.$$component(${reg},"${name}",`], [end(node), ')']);
  }
  for (const statement of body) {
    if (statement.type === 'ExpressionStatement' && 'directive' in statement && statement.directive) {
      offset = end(statement);
      continue;
    }
    const named = statement.type === 'ExportNamedDeclaration';
    const def = statement.type === 'ExportDefaultDeclaration';
    if (statement.type === 'ExportAllDeclaration') safe = false;
    if (named) {
      if (statement.source) safe = false;
      for (const spec of statement.specifiers) {
        if (spec.exported.type === 'Identifier' && spec.local.type === 'Identifier') record(spec.exported.name, spec.local.name);
        else safe = false;
      }
    }
    const node = named || def ? statement.declaration : statement;
    if (!node) continue;
    if (node.type === 'FunctionDeclaration' && node.id) {
      const name = node.id.name;
      if (named || def) record(def ? 'default' : name, name);
      if (/^[A-Z]/.test(name) && isSolidComponent(node as FunctionNode, solidBindings)) {
        // Keep function hoisting, including calls before the declaration.
        components.push([node as Node, name]);
        header += `${name}=${api}.$$component(${reg},"${name}",${name});`;
      }
    } else if (def && (node.type === 'FunctionDeclaration' || node.type === 'ArrowFunctionExpression')) {
      if (isSolidComponent(node as FunctionNode, solidBindings)) {
        wrap(node as Node, 'default');
        record('default', `${reg}.components.get("default").comp`);
      } else {
        safe = false;
      }
    } else if (node.type === 'VariableDeclaration') {
      for (const { id, init } of node.declarations) {
        if (id.type !== 'Identifier') {
          if (named) safe = false;
          continue;
        }
        if (named) record(id.name, id.name);
        if (node.kind === 'const' && /^[A-Z]/.test(id.name) &&
            (init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression') &&
            isSolidComponent(init as FunctionNode, solidBindings)) wrap(init, id.name);
      }
    } else if (def && node.type === 'Identifier') record('default', node.name);
    else if (named || def) safe = false;
  }
  if (!header && !edits.length) return { code, map: inputMap };
  const signature = signModuleCode(code, body, components);
  const shared = body.some(statement => !isGeneratedStatement(statement) && createsSharedValue(statement));
  // Insert without newlines to retain the compiler's generated line numbers.
  edits.push([offset, `;import * as ${api} from "${refreshId}";const ${reg}=${api}.$$registry(import.meta.hot?.data.pulsecSolid,"${signature}",${shared});${header}`]);
  const sortedEdits = edits.sort((a, b) => a[0] - b[0]);
  let cursor = 0;
  let output = '';
  for (const [pos, insert] of sortedEdits) {
    if (!Number.isInteger(pos) || pos < cursor || pos > code.length) return { code, map: inputMap };
    output += code.slice(cursor, pos) + insert;
    cursor = pos;
  }
  const shiftedMap = inputMap && typeof inputMap.mappings === 'string' && inputMap.mappings.length > 0
    ? shiftSourceMapColumns(inputMap, code, sortedEdits)
    : inputMap;
  return {
    code: output + code.slice(cursor) + `
if (import.meta.hot) {
  ${safe ? bindings.join('') : `${reg}.exports = null;`}
  import.meta.hot.data.pulsecSolid = ${reg};
  import.meta.hot.accept(mod => ${api}.$$accept(${reg}, import.meta.hot.data.pulsecSolid, mod, import.meta.hot));
}
`,
    map: shiftedMap,
  };
}

module.exports = { refreshId, refreshRuntime, refreshSolid };
