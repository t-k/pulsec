// The sources behind verification/pict/compiler-solid-namespace.tsv, shared by the unit test and by namespaces.mts.
import { readFileSync } from 'node:fs';

type Row = Record<'TAG' | 'PLACE' | 'FORM' | 'OUTER' | 'CHILD', string>;

export function readTable(url: URL): Row[] {
  const [head, ...lines] = readFileSync(url, 'utf8').trim().split(/\r?\n/);
  const names = head.split('\t');
  return lines.map(line => {
    const cells = line.split('\t');
    return Object.fromEntries(names.map((name, i) => [name, cells[i]])) as Row;
  });
}

/** One row as a module. `on`, `Box` and `Icon` are free names, given by whoever runs the module. */
export function rowSource({ TAG, PLACE, FORM, OUTER, CHILD }: Row): string {
  const child = { none: '', svg_only: '<path/>', overlap: '<title/>' }[CHILD];
  const element = child ? `<${TAG}>${child}</${TAG}>` : `<${TAG}/>`;
  const value = { direct: element, logical: `on() && ${element}`, ternary: `on() ? ${element} : null` }[FORM];
  const inside = FORM === 'direct' ? element : `{${value}}`;
  let markup = {
    root: value,
    fragment: `<>${inside}</>`,
    div: `<div>${inside}</div>`,
    svg: `<svg>${inside}</svg>`,
    g: `<g>${inside}</g>`,
    foreignObject: `<foreignObject>${inside}</foreignObject>`,
    desc: `<desc>${inside}</desc>`,
    title: `<title>${inside}</title>`,
    component: `<Box>${inside}</Box>`,
    attribute: `<Icon art={${value}}/>`,
  }[PLACE];
  // Babel refuses a fragment written directly under an element, so it stands in an expression.
  if (OUTER !== 'none') markup = `<${OUTER}>${PLACE === 'fragment' ? `{${markup}}` : markup}</${OUTER}>`;
  return `export default () => ${markup};`;
}

/** Hand-written shapes: the reported one, and boundaries that the table does not name. */
export const shapes: string[] = [
  'export default () => <><circle cx="11" cy="11" r="6"/><path d="m20 20-4-4"/></>;',
  'export default () => <path d="M0 0"/>;',
  'export default () => on() ? <circle r="1"/> : <div/>;',
  'export default () => on() && <g><a/><path/></g>;',
  'export default () => <svg>{(() => <><circle/><path/></>)()}</svg>;',
  'export default () => <><div/><path/><a/><my-svg/></>;',
  'export default () => <defs><linearGradient><stop/></linearGradient><clipPath/><filter><feGaussianBlur/></filter></defs>;',
  'export default () => <foreignObject><div><path/></div>{on() && <path/>}</foreignObject>;',
  'export default () => <svg><foreignObject><svg><a/><path/></svg><a/></foreignObject><a/></svg>;',
  'export default () => <div><svg/><path/></div>;',
  'export default () => <div><Box><path/><b/></Box>{<circle/>}</div>;',
  'export default () => <Icon art={<><path/><a/></>}/>;',
  // An expression and a component's child are roots of their own, whatever is around them.
  'export default () => <g><Box><div/></Box></g>;',
  'export default () => <g>{on() && <div/>}</g>;',
  'export default () => <text>{on() && <span/>}</text>;',
  'export default () => <g>{on() && <path/>}</g>;',
  'export default () => <g><Box><path/></Box></g>;',
  'export default () => <svg><Box><div/></Box></svg>;',
  'export default () => <svg>{on() && <a/>}</svg>;',
  'export default () => <div><Box a={<path/>}><path/></Box><path/></div>;',
  'export default () => <div><path data-node={<path/>}/><path/>{<path/>}</div>;',
  // desc and title hold HTML, and what follows them is SVG again.
  'export default () => <desc><span>text</span></desc>;',
  'export default () => <desc><a/></desc>;',
  'export default () => <g><title><span>text</span></title><path/></g>;',
  'export default () => <svg><desc><svg><a/></svg><path/></desc><a/></svg>;',
  'export default () => <div><desc><path/></desc><title/></div>;',
];
