#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

fstar=${FSTAR_EXE:-fstar.exe}
krml=${KARAMEL_EXE:-krml}
cbmc=${CBMC_EXE:-cbmc}
out=native/check/generated
work=$(mktemp -d "${TMPDIR:-/tmp}/pulsec-type-flow.XXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/cache"

for module in PulsecTypeSets PulsecTypeFlow; do
  "$fstar" --report_assumes error --include proof/fstar --cache_checked_modules \
    --cache_dir "$work/cache" "proof/fstar/$module.fst"
done
"$fstar" --report_assumes error --include proof/fstar --cache_dir "$work/cache" \
  --codegen KrmlC --custard_entry PulsecTypeFlow.join_reachable \
  -o "$work/type-flow.krml" proof/fstar/PulsecTypeFlow.fst
"$krml" -minimal -drop Prims -ftail-calls -add-early-include '"tmt_krml_runtime.h"' \
  -skip-compilation -tmpdir "$work" "$work/type-flow.krml"

"${CC:-cc}" -std=c11 -Werror -Wall -Wextra -Inative/runtime -I"$work" \
  -c "$work/Custard.c" -o "$work/core.o"
# CBMC invokes gcc by name. Use the system compiler on macOS.
cbmc_path=$PATH
if [ "$(uname -s)" = Darwin ]; then
  cbmc_path=/usr/bin:$cbmc_path
fi
PATH=$cbmc_path "$cbmc" -I native/runtime -I "$work" --function proof_check_type_flow \
  --bounds-check --pointer-check --undefined-shift-check \
  "$work/Custard.c" verification/cbmc/verify_check_type_flow.c

case "${1:-}" in
  --update) mkdir -p "$out" ;;
  '') ;;
  *) echo 'Usage: scripts/verify-check-core.sh [--update]' >&2; exit 2 ;;
esac
for file in Custard.c Custard.h; do
  sed 's/[[:blank:]]*$//; /KaRaMeL invocation:/d; ${/^$/d;}' "$work/$file" >"$work/stable"
  if [ "${1:-}" = '--update' ]; then
    cp "$work/stable" "$out/$file"
  else
    diff -u "$out/$file" "$work/stable"
  fi
done
