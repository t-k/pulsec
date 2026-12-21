# Solid DOM integration smoke test

Compile the fixture with the built CLI and run it with the Solid browser exports. The runtime test uses Solid 1.9.16 and jsdom 26.1.0 in a temporary directory. It checks reactive text and attribute updates, component identity, event delegation, refs, spread precedence and SVG namespaces.

```sh
set -eu
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
node bin/pulsec.mjs --jsx solid scripts/solid-dom/App.tsx > "$work/App.mjs"
cp scripts/solid-dom/smoke.mts "$work/"
cd "$work"
npm install --ignore-scripts --no-audit --no-fund solid-js@1.9.16 jsdom@26.1.0
node --conditions=browser smoke.mts
```
