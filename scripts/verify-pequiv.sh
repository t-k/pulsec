#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
PEQUIV_ROOT=${PULSE_EQUIV_ROOT:-"$HOME/work/pulse-equiv"}

if [ ! -f "$PEQUIV_ROOT/tools/pequiv-suite.py" ]; then
  echo "verify-pequiv: PULSE_EQUIV_ROOT not found at $PEQUIV_ROOT" >&2
  exit 1
fi

node "$ROOT/scripts/slice-custard-patches.mts" "$ROOT" "$ROOT/build/pequiv-gen"

python3 "$PEQUIV_ROOT/tools/pequiv-suite.py" \
  "$ROOT/verification/pequiv.json" \
  --jobs 2 \
  --cache-dir "$ROOT/build/pequiv-cache" \
  --report "$ROOT/build/pequiv-report.json" \
  --markdown "$ROOT/build/pequiv-summary.md"
