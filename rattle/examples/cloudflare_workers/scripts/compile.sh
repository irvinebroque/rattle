#!/usr/bin/env bash
set -euo pipefail

sdk=/project/.tools/sdk
compiler=$sdk/bin/rattle
program=/project/cat
output=/tmp/cat

prove() {
  local step=$1 line file
  local -a args=()
  while IFS= read -r line; do
    case "$line" in
      @ROOT@) args+=("$program/src/main.rt") ;;
      @EXTRA@)
        for file in "$program"/specs/*.antt; do
          args+=(--spec "${file##*/}=$file")
        done
        for file in "$program"/proofs/*.antt; do
          args+=(--antt "${file##*/}=$file")
        done
        ;;
      *)
        line=${line//@NAME@/cat}
        line=${line//@OUT@/$output}
        args+=("$line")
        ;;
    esac
  done < "$sdk/toolchain/steps/$step.args"
  echo "rattle $step" >&2
  (cd "$sdk/toolchain/root" && "$compiler" "${args[@]}" "${@:2}")
}

prove bodies
prove theorem
prove verdict --mir
mv "$output.verdict" /tmp/cat.mir
echo 'Building the unproved Wasm emitter, not recompiling cat' >&2
bash /project/scripts/emit.sh
cp /tmp/cat.mir /tmp/cat.wasm /out/
