# @pulsec/css

Parse, minify and bundle CSS using the native pulsec addon.

```js
import { parseCss, minifyCss, bundleCss } from '@pulsec/css';

const { rules, diagnostics } = parseCss('a { color: red }', { filename: 'style.css' });
const compact = minifyCss('/*! license */ a { color: #aabbcc }', { legalComments: 'inline' });
const { code } = bundleCss({
  entries: ['src/main.css'],
  vfiles: { 'src/main.css': '@import "./theme.css";', 'src/theme.css': 'a { margin: 0px }' },
  outdir: 'dist',
  minify: true,
});
```

Each rule contains nested rules and declarations in its `rules` array. The minifier shortens colors and zero lengths by default. Set `colors` or `zeroUnits` to false to disable either transformation. Pass a bitmask of `FLAG.COLORS`, `FLAG.ZERO_UNITS` and `FLAG.KEEP_LEGAL` to select transformations explicitly.

Bundling joins entries in order. Relative paths resolve from `cwd`, which defaults to the current directory. When `vfiles` is provided, imports resolve exclusively within that map and never read the host filesystem. Relative asset URLs use `outdir` as their base, defaulting to `cwd`. The API returns the CSS without writing files. Only bundle trusted stylesheets because imports can read files from disk.

A media query on a local `@import` becomes an `@media` block. Local imports with `layer`, `layer()` or `supports()` are not supported and make bundling fail. External imports are kept as written, and must precede all style rules of the bundle.

An `@import` is only accepted where browsers accept it: before every rule except `@charset` and `@layer` statements, and with its closing `;`. A misplaced `@import` makes bundling fail instead of being inlined. Constructs that a file leaves open (comments, strings, brackets, blocks, a final statement without `;`) are closed at the end of that file, so they never reach into the next one.

A file imported several times under the same condition is emitted once, at its last position, which leaves the cascade unchanged. Files with `@layer` or external imports are repeated instead, because their first position fixes the layer order. Bundling fails when such repeats exceed 64 MiB of source or the output exceeds 256 MiB.

`minifyCss` keeps a stray `;` or `}` between top-level rules, because browsers drop the rule that follows it. `parseCss` reports it in `diagnostics`.

A failed bundle reports its cause: a circular `@import` with the chain of files, an unresolved or unreadable file with the file that imports it, unsupported `@import` syntax, condition or position, or a syntax error. The original error is available as `cause`.

```sh
pulsec-css --minify --keep-legal -o dist/site.css src/site.css
```

Omit `-o` to write to standard output.

## Vite

[`@pulsec/vite`](../vite/README.md#css-minification) minifies the `.css` assets of a Vite build with this package when you pass `cssMinify: true`. It works alongside `@tailwindcss/vite`: Tailwind generates the CSS, and this package minifies the emitted stylesheets.

```ts
export default defineConfig({
  plugins: [tailwindcss(), pulsec({ cssMinify: true })],
});
```
