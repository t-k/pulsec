#!/bin/sh
# Installs the given tarballs into a fresh project with the node and npm on PATH, as a user would,
# and checks the result with scripts/smoke-installed.mjs. Usage: smoke-installed.sh <tarball>...
set -eu
smoke="$(cd "$(dirname "$0")" && pwd)/smoke-installed.mjs"
project="$(mktemp -d)"
trap 'rm -rf "$project"' EXIT
for tarball in "$@"; do
  set -- "$@" "$(cd "$(dirname "$tarball")" && pwd)/$(basename "$tarball")"
  shift
done
cd "$project"
npm init -y >/dev/null
npm install --no-audit --no-fund "$@" >/dev/null
node "$smoke" --prebuilt
