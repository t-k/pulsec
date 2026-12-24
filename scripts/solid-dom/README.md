# Solid DOM integration smoke test

Compile the fixture with the built CLI and run it with the Solid browser exports. The runtime test uses Solid 1.9.16 and jsdom 26.1.0 in a temporary directory. It checks reactive text and attribute updates, component identity, event delegation, refs, spread precedence and SVG namespaces.

```sh
set -eu
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
node dist/bin/pulsec.mjs --jsx solid scripts/solid-dom/App.tsx > "$work/App.mjs"
cp scripts/solid-dom/smoke.mts "$work/"
cd "$work"
npm install --ignore-scripts --no-audit --no-fund solid-js@1.9.16 jsdom@26.1.0
node --conditions=browser smoke.mts
```

## SVG namespaces against babel-preset-solid

`namespaces.mts` compiles the sources of `namespace-cases.mts` and of `verification/pict/compiler-solid-namespace.tsv` with Pulsec and with `babel-preset-solid`, runs both in jsdom and compares the trees: the namespace and the name of every element, and which element holds which. It prints every source that differs and then fails. No difference is intended.

The rule is that of the preset:

- An element written directly between the tags of a DOM element takes the namespace of its parent's content. `<g><a/></g>` has an SVG `a`, `<div><path/></div>` has an HTML `path`. `<svg>` is always an SVG element.
- The content of an SVG element is SVG, except in `foreignObject`, `desc` and `title`, where it is HTML.
- Any other element is a root of its own: returned alone, or in an expression, a fragment, an attribute or a component's children. Its name alone decides, whatever is around it. The names of the `SVGElements` set are SVG. `a`, `script`, `style`, `title`, custom elements and HTML names are HTML, also in `<svg>{on() && <a/>}</svg>`.

Markup that an HTML parser takes apart, such as `<svg><div/></svg>`, is left out, because the preset creates no usable element for it either.

`--write` records what Babel creates in `test/compiler-solid-namespace.babel.json`, which `test/compiler-solid.test.mts` reads. Run it after a change of the table or for a new version of the preset.

```sh
set -eu
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
npm install --prefix "$work" --ignore-scripts --no-audit --no-fund babel-preset-solid@1.9.19 @babel/core@7 solid-js@1.9.21 jsdom@29.1.1
node --conditions=browser scripts/solid-dom/namespaces.mts "$work"
```
