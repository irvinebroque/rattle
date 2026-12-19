#!/usr/bin/env bash
set -euo pipefail

sdk=/project/.tools/sdk
compiler=$sdk/bin/rattle
runner=()
if [[ -x /project/.tools/qemu-x86_64 ]]; then runner=(/project/.tools/qemu-x86_64); fi
native=$1
shift

prove() {
  local step=$1 line file kind flag
  local -a args=()
  while IFS= read -r line; do
    case "$line" in
      @ROOT@)
        if [[ -f $program/src/main.rt ]]; then args+=("$program/src/main.rt")
        else args+=("$program/src/main.rs"); fi
        ;;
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
  (cd "$sdk/toolchain/root" && "${runner[@]}" "$compiler" "${args[@]}" "${@:2}")
}

for name in "$@"; do
  program=${MATRIX_CRATE:-/project/.tools/crates/$name}
  if [[ -z ${MATRIX_CRATE:-} ]]; then
    mkdir -p "/tmp/$name"
    cd "/tmp/$name"
  fi
  output=$PWD/program
  prove bodies
  prove theorem
  prove verdict --mir
  mv program.verdict program.mir
  if [[ ! -x /tmp/emit ]]; then
    echo 'Building the unproved Wasm emitter' >&2
    (source /project/scripts/emit.sh)
  fi
  "${runner[@]}" /tmp/emit
  if [[ -n ${MATRIX_CRATE:-} ]]; then
    bash /rattle/compiler/backend/codegen/emscripten/standalone.sh program 67108864
  fi
  if [[ $native == 1 ]]; then
    prove verdict
    if [[ -n ${MATRIX_CRATE:-} ]]; then continue; fi
    cp program.verdict "/out/$name.native"
  fi
  cp program.mir "/out/$name.mir"
  cp program.c "/out/$name.c"
done
