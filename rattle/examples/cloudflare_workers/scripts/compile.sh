#!/usr/bin/env bash
set -euo pipefail

sdk=/project/.tools/sdk
compiler=$sdk/bin/rattle
native=$1
shift

prove() {
  local step=$1 line file kind flag
  local -a args=()
  while IFS= read -r line; do
    case "$line" in
      @ROOT@) args+=("$program/src/main.rt") ;;
      @EXTRA@)
        for kind in specs proofs; do
          [[ -d $program/$kind ]] || continue
          flag=--spec
          if [[ $kind == proofs ]]; then flag=--antt; fi
          while IFS= read -r -d '' file; do
            args+=("$flag" "${file#"$program/$kind/"}=$file")
          done < <(find "$program/$kind" -name '*.antt' -type f -print0 | LC_ALL=C sort -z)
        done
        ;;
      *)
        line=${line//@NAME@/$name}
        line=${line//@OUT@/$output}
        args+=("$line")
        ;;
    esac
  done < "$sdk/toolchain/steps/$step.args"
  echo "$name: rattle $step ${*:2}" >&2
  (cd "$sdk/toolchain/root" && "$compiler" "${args[@]}" "${@:2}")
}

for name in "$@"; do
  program=/project/.tools/crates/$name
  mkdir -p "/tmp/$name"
  cd "/tmp/$name"
  output=$PWD/program
  prove bodies
  prove theorem
  prove verdict --mir
  mv program.verdict program.mir
  if [[ ! -x /tmp/emit ]]; then
    echo 'Building the unproved Wasm emitter' >&2
    bash /project/scripts/emit.sh
  fi
  /tmp/emit
  if [[ $native == 1 ]]; then
    prove verdict
    cp program.verdict "/out/$name.native"
  fi
  cp program.mir "/out/$name.mir"
  cp program.wasm "/out/$name.wasm"
done
