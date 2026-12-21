#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
node --test packages/css/test/*.test.mts packages/bundler/test/css-bundle.test.mts
