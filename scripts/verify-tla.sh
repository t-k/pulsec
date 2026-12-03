#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

tla=${TLA2TOOLS_EXE:-$(command -v tla2tools 2>/dev/null || echo "$HOME/.local/bin/tla2tools")}
if [ ! -x "$tla" ]; then
  echo "tla2tools not found (set TLA2TOOLS_EXE or install ~/.local/bin/tla2tools)" >&2
  exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

run_tlc() {
  name=$1
  cfg=$2
  spec=$3
  printf '[tlc] %s (%s) ... ' "$name" "$cfg"
  "$tla" -workers auto -deadlock -metadir "$tmp/$name" \
    -config "verification/tla/$cfg" "verification/tla/$spec" >/dev/null
  echo "OK"
}

run_tlc "DtsBatchPool" "DtsBatchPool.cfg" "DtsBatchPool.tla"
run_tlc "PublishPrebuilt" "PublishPrebuilt.cfg" "PublishPrebuilt.tla"
run_tlc "PublishPrebuiltRerun" "PublishPrebuiltRerun.cfg" "PublishPrebuilt.tla"

echo "All TLA+ models verified successfully."
