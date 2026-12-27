#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

# Validate before starting tools or entering the worker throttle.
JOBS=${PULSEC_VERIFY_JOBS-$(sysctl -n hw.ncpu 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}
case "$JOBS" in
  ''|*[!0-9]*) valid=0 ;;
  *) valid=1 ;;
esac
if [ "$valid" = 0 ] || ! [ "$JOBS" -gt 0 ] 2>/dev/null; then
  echo "PULSEC_VERIFY_JOBS must be a positive integer (got '$JOBS')" >&2
  exit 2
fi
if [ -z "${PULSEC_VERIFY_JOBS+x}" ] && [ "$JOBS" -gt 4 ]; then
  JOBS=4
fi

no_cache=${PULSEC_VERIFY_NOCACHE:-0}
for arg in "$@"; do
  case "$arg" in
    --no-cache|--force) no_cache=1 ;;
    *)
      echo "Unknown option: $arg (supported: --no-cache)" >&2
      exit 1
      ;;
  esac
done

tla=${TLA2TOOLS_EXE:-$(command -v tla2tools 2>/dev/null || echo "$HOME/.local/bin/tla2tools")}
tla_jar=${TLA2TOOLS_JAR:-}

if [ -z "$tla_jar" ] && [ ! -x "$tla" ]; then
  echo "tla2tools not found (set TLA2TOOLS_JAR, TLA2TOOLS_EXE, or install ~/.local/bin/tla2tools)" >&2
  exit 1
fi

sha256_stdin() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum | awk '{print $1}'
  else
    openssl dgst -sha256 | awk '{print $NF}'
  fi
}

CACHE_DIR="build/tla-cache"
mkdir -p "$CACHE_DIR"
tmp=$(mktemp -d "${CACHE_DIR}/run.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

run_one_tlc() {
  idx=$1
  name=$2
  cfg=$3
  spec=$4
  check_deadlock=$5
  # Set only for negative configs: the invariant that TLC must report as violated.
  expect_violation=${6:-}

  case "$cfg" in */*) cfg_path="$cfg" ;; *) cfg_path="verification/tla/$cfg" ;; esac
  case "$spec" in */*) spec_path="$spec" ;; *) spec_path="verification/tla/$spec" ;; esac
  cfg_label=$(basename "$cfg_path")

  digest=$(
    {
      printf 'name=%s\ncfg=%s\nspec=%s\ndeadlock=%s\n' "$name" "$cfg_path" "$spec_path" "$check_deadlock"
      if [ -n "$expect_violation" ]; then
        printf 'expect_violation=%s\n' "$expect_violation"
      fi
      cat "$cfg_path" "$spec_path"
    } | sha256_stdin
  )
  short_dig=$(printf '%.12s' "$digest")
  stamp="${CACHE_DIR}/${name}_${digest}.ok"
  logf="${tmp}/${idx}_${name}.log"
  rcf="${tmp}/${idx}_${name}.rc"
  dl_tag=""
  if [ "$check_deadlock" = "1" ]; then
    dl_tag=", deadlock-checked"
  fi
  if [ -n "$expect_violation" ]; then
    dl_tag=", must violate ${expect_violation}"
  fi

  if [ "$no_cache" = "0" ] && [ -f "$stamp" ]; then
    printf '[tlc %02d] %-44s CACHED (%s)\n' "$idx" "${name} (${cfg_label}${dl_tag})" "$short_dig" >"$logf"
    echo 0 >"$rcf"
    return 0
  fi

  # TLC extracts standard modules into java.io.tmpdir before parsing them.
  # Parallel JVMs need distinct copies even with separate -metadir paths.
  mkdir -p "$tmp/java_$idx"
  export JAVA_TOOL_OPTIONS="${JAVA_TOOL_OPTIONS:-} -Djava.io.tmpdir=$tmp/java_$idx"
  t0=$(date +%s)
  dl_flag="-deadlock"
  if [ "$check_deadlock" = "1" ]; then
    dl_flag=""
  fi
  te_flag=""

  # shellcheck disable=SC2086
  if [ -n "$tla_jar" ]; then
    java -XX:+UseParallelGC -cp "$tla_jar" tlc2.TLC -workers 2 $dl_flag $te_flag -metadir "$tmp/meta_$name" \
      -config "$cfg_path" "$spec_path" >"${logf}.raw" 2>&1 && status=0 || status=$?
  else
    "$tla" -workers 2 $dl_flag $te_flag -metadir "$tmp/meta_$name" \
      -config "$cfg_path" "$spec_path" >"${logf}.raw" 2>&1 && status=0 || status=$?
  fi

  # A negative config passes only if TLC fails with the named invariant. A clean run, a parse error,
  # a deadlock or a different invariant is a failure.
  if [ -n "$expect_violation" ]; then
    if [ "$status" -ne 0 ] && grep -q "Invariant ${expect_violation} is violated" "${logf}.raw"; then
      status=0
    else
      printf 'Expected a violation of %s, but TLC exited with %d without reporting it.\n' \
        "$expect_violation" "$status" >>"${logf}.raw"
      status=1
    fi
  fi

  if [ "$status" -eq 0 ]; then
    t1=$(date +%s)
    dt=$((t1 - t0))
    rm -f "${CACHE_DIR}/${name}_"*.ok
    printf 'ok\n' >"$stamp"
    printf '[tlc %02d] %-44s OK (%ss)\n' "$idx" "${name} (${cfg_label}${dl_tag})" "$dt" >"$logf"
    rm -f "${logf}.raw"
    echo 0 >"$rcf"
  else
    {
      printf '[tlc %02d] %-44s FAILED (exit=%d)\n' "$idx" "${name} (${cfg_label}${dl_tag})" "$status"
      tail -n 40 "${logf}.raw"
    } >"$logf"
    rm -f "${logf}.raw"
    echo "$status" >"$rcf"
  fi
}

MODEL_COUNT=0
PIDS=""
ACTIVE=0

wait_oldest_pid() {
  first_pid=$(printf '%s\n' "$PIDS" | awk '{print $1}')
  rest_pids=$(printf '%s\n' "$PIDS" | awk '{$1=""; sub(/^ /,""); print}')
  if [ -n "$first_pid" ]; then
    wait "$first_pid" || true
    PIDS="$rest_pids"
    ACTIVE=$((ACTIVE - 1))
  fi
}

launch_tlc() {
  name=$1
  cfg=$2
  spec=$3
  check_deadlock=$4
  expect_violation=${5:-}
  MODEL_COUNT=$((MODEL_COUNT + 1))
  while [ "$ACTIVE" -ge "$JOBS" ]; do
    wait_oldest_pid
  done
  run_one_tlc "$MODEL_COUNT" "$name" "$cfg" "$spec" "$check_deadlock" "$expect_violation" &
  PIDS="${PIDS:+$PIDS }$!"
  ACTIVE=$((ACTIVE + 1))
}

# Negative config: removes one protection and must violate the given invariant.
# Names must not start with "<other model>_", because a passing model deletes "<name>_*.ok" stamps.
schedule_tlc_negative() {
  schedule_tlc "$1" "$2" "$3" 1 "$4"
}

# Collect the actual schedule before starting any JVM.
schedule_tlc() {
  printf '%s %s %s %s %s\n' "$1" "$2" "$3" "$4" "${5:-}" >>"$tmp/jobs"
  for file in "$2" "$3"; do
    case "$file" in
      */*) echo "$file" ;;
      *) echo "verification/tla/$file" ;;
    esac
  done >>"$tmp/files"
}

schedule_tlc "AsyncOverload" "AsyncOverload.cfg" "AsyncOverload.tla" 0
schedule_tlc "BodyFlow" "BodyFlow.cfg" "BodyFlow.tla" 0
schedule_tlc "BufferOps" "BufferOps.cfg" "BufferOps.tla" 0
schedule_tlc "ByteFlow" "ByteFlow.cfg" "ByteFlow.tla" 0
schedule_tlc "CallbackScope" "CallbackScope.cfg" "CallbackScope.tla" 0
schedule_tlc "CheckerOptions" "CheckerOptions.cfg" "CheckerOptions.tla" 0
schedule_tlc "ChunkFlow" "ChunkFlow.cfg" "ChunkFlow.tla" 0
schedule_tlc "ClassFlow" "ClassFlow.cfg" "ClassFlow.tla" 0
schedule_tlc "ComponentFlow" "ComponentFlow.cfg" "ComponentFlow.tla" 0
schedule_tlc "Dictionary" "Dictionary.cfg" "Dictionary.tla" 0
schedule_tlc "ErrorFamily" "ErrorFamily.cfg" "ErrorFamily.tla" 0
schedule_tlc "ErrorHierarchy" "ErrorHierarchy.cfg" "ErrorHierarchy.tla" 0
schedule_tlc "FactoryGuard" "FactoryGuard.cfg" "FactoryGuard.tla" 0
schedule_tlc "FactoryIterable" "FactoryIterable.cfg" "FactoryIterable.tla" 0
schedule_tlc "FactoryIteration" "FactoryIteration.cfg" "FactoryIteration.tla" 0
schedule_tlc "FormatFlow" "FormatFlow.cfg" "FormatFlow.tla" 0
schedule_tlc "GuardedParse" "GuardedParse.cfg" "GuardedParse.tla" 0
schedule_tlc "LazyProbe" "LazyProbe.cfg" "LazyProbe.tla" 0
schedule_tlc "LocalFlow" "LocalFlow.cfg" "LocalFlow.tla" 0
schedule_tlc "LocalProbe" "LocalProbe.cfg" "LocalProbe.tla" 0
schedule_tlc "Lookup" "Lookup.cfg" "Lookup.tla" 0
schedule_tlc "LookupMemo" "LookupMemo.cfg" "LookupMemo.tla" 0
schedule_tlc "MatchFlow" "MatchFlow.cfg" "MatchFlow.tla" 0
schedule_tlc "ParseOverload" "ParseOverload.cfg" "ParseOverload.tla" 0
schedule_tlc "PromiseRace" "PromiseRace.cfg" "PromiseRace.tla" 0
schedule_tlc "ProviderFlow" "ProviderFlow.cfg" "ProviderFlow.tla" 0
schedule_tlc "PublicTypes" "PublicTypes.cfg" "PublicTypes.tla" 0
schedule_tlc "RecursiveArray" "RecursiveArray.cfg" "RecursiveArray.tla" 0
schedule_tlc "ResponseFlow" "ResponseFlow.cfg" "ResponseFlow.tla" 0
schedule_tlc "StorageFlow" "StorageFlow.cfg" "StorageFlow.tla" 0
schedule_tlc "StreamFlow" "StreamFlow.cfg" "StreamFlow.tla" 0
schedule_tlc "TaskFlow" "TaskFlow.cfg" "TaskFlow.tla" 0
schedule_tlc "VariantClass" "VariantClass.cfg" "VariantClass.tla" 0
schedule_tlc "ViewFlow" "ViewFlow.cfg" "ViewFlow.tla" 0
schedule_tlc "ViewUnion" "ViewUnion.cfg" "ViewUnion.tla" 0
schedule_tlc "WalkFlow" "WalkFlow.cfg" "WalkFlow.tla" 0
schedule_tlc "BatchHistory" "BatchHistory.cfg" "BatchHistory.tla" 0
schedule_tlc "BenchmarkRounds" "BenchmarkRounds.cfg" "BenchmarkRounds.tla" 0
schedule_tlc "LintEdits" "LintEdits.cfg" "LintEdits.tla" 0
schedule_tlc "CheckSnapshot" "CheckSnapshot.cfg" "CheckSnapshot.tla" 0
schedule_tlc "NativeReports" "NativeReports.cfg" "NativeReports.tla" 0
schedule_tlc "LazyLint" "LazyLint.cfg" "LazyLint.tla" 0
schedule_tlc "AffectedModules" "AffectedModules.cfg" "AffectedModules.tla" 0
schedule_tlc "ColdPlan" "ColdPlan.cfg" "ColdPlan.tla" 0
schedule_tlc "ErrorBranches" "ErrorBranches.cfg" "ErrorBranches.tla" 0
schedule_tlc "SymbolicFacts" "SymbolicFacts.cfg" "SymbolicFacts.tla" 0
schedule_tlc "HmrReview" "HmrReview.cfg" "HmrReview.tla" 0
schedule_tlc "ProjectCache" "ProjectCache.cfg" "ProjectCache.tla" 0
schedule_tlc "DtsBatchPool" "DtsBatchPool.cfg" "DtsBatchPool.tla" 0
schedule_tlc "PublishPrebuilt" "PublishPrebuilt.cfg" "PublishPrebuilt.tla" 0
schedule_tlc "PublishPrebuiltRerun" "PublishPrebuiltRerun.cfg" "PublishPrebuilt.tla" 0
schedule_tlc "AnalyzerIncrementalCache" "AnalyzerIncrementalCache.cfg" "AnalyzerIncrementalCache.tla" 0
schedule_tlc "BundlerHmrProtocol" "BundlerHmrProtocol.cfg" "BundlerHmrProtocol.tla" 0
schedule_tlc_negative "BundlerHmrProtocolEpoch" "BundlerHmrProtocol.epoch.cfg" "BundlerHmrProtocol.tla" "PatchContinuity"
schedule_tlc_negative "BundlerHmrProtocolStale" "BundlerHmrProtocol.stale.cfg" "BundlerHmrProtocol.tla" "PatchContinuity"
schedule_tlc "BundlerWorkerPool" "BundlerWorkerPool.cfg" "BundlerWorkerPool.tla" 1
schedule_tlc "BundlerTreeShaking" "BundlerTreeShaking.cfg" "BundlerTreeShaking.tla" 0
schedule_tlc "BundlerModuleEval" "BundlerModuleEval.cfg" "BundlerModuleEval.tla" 1
schedule_tlc "BundlerAsyncSccEval" "BundlerAsyncSccEval.cfg" "BundlerAsyncSccEval.tla" 1
schedule_tlc "BundlerLazyDynamicImportNs" "BundlerLazyDynamicImportNs.cfg" "BundlerLazyDynamicImportNs.tla" 0
schedule_tlc "V2ParallelCheck" "V2ParallelCheck.cfg" "V2ParallelCheck.tla" 1
schedule_tlc_negative "V2ParallelCheckNegativeRace" "V2ParallelCheck_negative_race.cfg" "V2ParallelCheck.tla" "NoSharedDataRace"
schedule_tlc_negative "V2ParallelCheckNegativeDep" "V2ParallelCheck_negative_dep.cfg" "V2ParallelCheck.tla" "DependencySoundness"
schedule_tlc_negative "V2ParallelCheckNegativeOrder" "V2ParallelCheck_negative_order.cfg" "V2ParallelCheck.tla" "DeterministicOutput"
schedule_tlc "V2LintFastPath" "V2LintFastPath.cfg" "V2LintFastPath.tla" 1
schedule_tlc_negative "V2LintFastPathUnsafe" "V2LintFastPathUnsafe.cfg" "V2LintFastPath.tla" "Sound"
schedule_tlc_negative "V2LintFastPathUnsafeArray" "V2LintFastPathUnsafeArray.cfg" "V2LintFastPath.tla" "Sound"
schedule_tlc_negative "V2LintFastPathUnsafeGeneric" "V2LintFastPathUnsafeGeneric.cfg" "V2LintFastPath.tla" "Sound"
schedule_tlc_negative "V2LintFastPathUnsafeNever" "V2LintFastPathUnsafeNever.cfg" "V2LintFastPath.tla" "Sound"
schedule_tlc_negative "V2LintFastPathUnsafeAssert" "V2LintFastPathUnsafeAssert.cfg" "V2LintFastPath.tla" "Sound"
schedule_tlc_negative "V2LintFastPathUnsafeReplan" "V2LintFastPathUnsafeReplan.cfg" "V2LintFastPath.tla" "Sound"
schedule_tlc_negative "V2LintFastPathUnsafeRestore" "V2LintFastPathUnsafeRestore.cfg" "V2LintFastPath.tla" "Sound"
schedule_tlc "CNativeAstRollback" "packages/check/c-native/test/AstRollback.cfg" "packages/check/c-native/test/AstRollback.tla" 0
schedule_tlc "CNativeCoinductiveCache" "packages/check/c-native/test/CoinductiveCache.cfg" "packages/check/c-native/test/CoinductiveCache.tla" 0
schedule_tlc "CNativeFlow" "packages/check/c-native/test/Flow.cfg" "packages/check/c-native/test/Flow.tla" 0
schedule_tlc "CNativeForkPool" "packages/check/c-native/test/ForkPool.cfg" "packages/check/c-native/test/ForkPool.tla" 1
schedule_tlc_negative "CNativeForkPoolUnsafe" "packages/check/c-native/test/ForkPoolUnsafe.cfg" "packages/check/c-native/test/ForkPool.tla" "Sound"
schedule_tlc "CNativeDeferredGroups" "packages/check/c-native/test/DeferredGroups.cfg" "packages/check/c-native/test/DeferredGroups.tla" 1
schedule_tlc_negative "CNativeDeferredGroupsBug" "packages/check/c-native/test/DeferredGroups_bug.cfg" "packages/check/c-native/test/DeferredGroups.tla" "NoCrossBatchLeak"
schedule_tlc "CNativeFresh" "packages/check/c-native/test/Fresh.cfg" "packages/check/c-native/test/Fresh.tla" 0
schedule_tlc "CNativeGuard" "packages/check/c-native/test/Guard.cfg" "packages/check/c-native/test/Guard.tla" 0
schedule_tlc "CNativeHeritage" "packages/check/c-native/test/Heritage.cfg" "packages/check/c-native/test/Heritage.tla" 0
schedule_tlc "CNativeImports" "packages/check/c-native/test/Imports.cfg" "packages/check/c-native/test/Imports.tla" 0
schedule_tlc "CNativeJSX" "packages/check/c-native/test/JSX.cfg" "packages/check/c-native/test/JSX.tla" 0
schedule_tlc "CNativePool" "packages/check/c-native/test/Pool.cfg" "packages/check/c-native/test/Pool.tla" 0
schedule_tlc "CNativeTag" "packages/check/c-native/test/Tag.cfg" "packages/check/c-native/test/Tag.tla" 0
schedule_tlc "CNativeVariants" "packages/check/c-native/test/Variants.cfg" "packages/check/c-native/test/Variants.tla" 0

find verification/tla packages/check/c-native/test -type f \( -name '*.tla' -o -name '*.cfg' \) -print >"$tmp/discovered"
sort -u "$tmp/discovered" >"$tmp/expected"
sort -u "$tmp/files" >"$tmp/registered"
if ! diff -u "$tmp/expected" "$tmp/registered"; then
  echo "TLA+ model/config registration mismatch" >&2
  exit 1
fi
while read -r name cfg spec deadlock violation; do
  launch_tlc "$name" "$cfg" "$spec" "$deadlock" "$violation"
done <"$tmp/jobs"

while [ "$ACTIVE" -gt 0 ]; do
  wait_oldest_pid
done

failed=0
i=1
while [ "$i" -le "$MODEL_COUNT" ]; do
  for lf in "${tmp}/${i}_"*.log; do
    cat "$lf"
  done
  for rf in "${tmp}/${i}_"*.rc; do
    if [ "$(cat "$rf")" != "0" ]; then
      failed=1
    fi
  done
  i=$((i + 1))
done

if [ "$failed" != "0" ]; then
  echo "TLA+ verification FAILED." >&2
  exit 1
fi

echo "All TLA+ models verified successfully (jobs=${JOBS})."
