#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

tla=${TLA2TOOLS_EXE:-$(command -v tla2tools 2>/dev/null || echo "$HOME/.local/bin/tla2tools")}
tla_jar=${TLA2TOOLS_JAR:-}

if [ -z "$tla_jar" ] && [ ! -x "$tla" ]; then
  echo "tla2tools not found (set TLA2TOOLS_JAR, TLA2TOOLS_EXE, or install ~/.local/bin/tla2tools)" >&2
  exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

run_tlc() {
  name=$1
  cfg=$2
  spec=$3
  printf '[tlc] %s (%s) ... ' "$name" "$cfg"
  if [ -n "$tla_jar" ]; then
    java -XX:+UseParallelGC -cp "$tla_jar" tlc2.TLC -workers auto -deadlock -metadir "$tmp/$name" \
      -config "verification/tla/$cfg" "verification/tla/$spec" >/dev/null
  else
    "$tla" -workers auto -deadlock -metadir "$tmp/$name" \
      -config "verification/tla/$cfg" "verification/tla/$spec" >/dev/null
  fi
  echo "OK"
}

run_tlc_deadlock_checked() {
  name=$1
  cfg=$2
  spec=$3
  printf '[tlc] %s (%s, deadlock-checked) ... ' "$name" "$cfg"
  if [ -n "$tla_jar" ]; then
    java -XX:+UseParallelGC -cp "$tla_jar" tlc2.TLC -workers auto -metadir "$tmp/$name" \
      -config "verification/tla/$cfg" "verification/tla/$spec" >/dev/null
  else
    "$tla" -workers auto -metadir "$tmp/$name" \
      -config "verification/tla/$cfg" "verification/tla/$spec" >/dev/null
  fi
  echo "OK"
}

run_tlc "DtsBatchPool" "DtsBatchPool.cfg" "DtsBatchPool.tla"
run_tlc "PublishPrebuilt" "PublishPrebuilt.cfg" "PublishPrebuilt.tla"
run_tlc "PublishPrebuiltRerun" "PublishPrebuiltRerun.cfg" "PublishPrebuilt.tla"
run_tlc "AnalyzerIncrementalCache" "AnalyzerIncrementalCache.cfg" "AnalyzerIncrementalCache.tla"
run_tlc "BundlerHmrProtocol" "BundlerHmrProtocol.cfg" "BundlerHmrProtocol.tla"
run_tlc_deadlock_checked "BundlerWorkerPool" "BundlerWorkerPool.cfg" "BundlerWorkerPool.tla"
run_tlc "BundlerTreeShaking" "BundlerTreeShaking.cfg" "BundlerTreeShaking.tla"
run_tlc_deadlock_checked "BundlerModuleEval" "BundlerModuleEval.cfg" "BundlerModuleEval.tla"
run_tlc_deadlock_checked "BundlerAsyncSccEval" "BundlerAsyncSccEval.cfg" "BundlerAsyncSccEval.tla"
run_tlc "BundlerLazyDynamicImportNs" "BundlerLazyDynamicImportNs.cfg" "BundlerLazyDynamicImportNs.tla"

echo "All TLA+ models verified successfully."
