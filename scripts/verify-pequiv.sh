#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

pequiv_root=${PULSE_EQUIV_ROOT:-$HOME/work/pulse-equiv}
compare="$pequiv_root/tools/pequiv-compare.py"
if [ ! -f "$compare" ]; then
  echo "pulse-equiv not found at $pequiv_root (set PULSE_EQUIV_ROOT)" >&2
  exit 1
fi

run_pair() {
  fn=$1
  bytes=$2
  fuel=$3
  printf '[pulse-equiv] %-28s ' "$fn"
  python3 "$compare" --mode checked --fuel "$fuel" -I native/runtime \
    --a verification/pequiv/simd_scan_ref.c "$fn" \
    --b verification/pequiv/simd_scan_neon.c "$fn" \
    --bytes "$bytes"
}

run_pair pequiv_tmt_simd_scan        16 64
run_pair pequiv_tmt_ascii_line_run   16 64
run_pair pequiv_tmt_ascii_line_count 16 256
run_pair pequiv_tmt_comment_run      17 256
run_pair pequiv_tmt_map_blank_count  32 64
