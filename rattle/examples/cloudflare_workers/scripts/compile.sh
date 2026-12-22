#!/usr/bin/env bash
set -euo pipefail

sdk=/project/.tools/sdk
compiler=$sdk/bin/rattle
runner=()
if [[ -x /project/.tools/qemu-x86_64 ]]; then runner=(/project/.tools/qemu-x86_64); fi
read -ra direct <<< "${MATRIX_DIRECT:-}"
read -ra below <<< "${MATRIX_BELOW:-}"
native=$1
shift

add_antt() {
  local kind=$1 flag=$2 file
  [[ -d $program/$kind ]] || return 0
  while IFS= read -r -d '' file; do
    args+=("$flag" "${file#"$program/$kind/"}=$file")
  done < <(find "$program/$kind" -name '*.antt' -type f -print0 | LC_ALL=C sort -z)
}

prove() {
  local step=$1 template=$1 line dep
  local -a args=()
  # The pinned SDK has templates for binaries. Libraries share the source
  # and logic inputs, but export an interface and check their specs separately.
  case $step in
    interface|mir) template=bodies ;;
    contracts) template=theorem ;;
  esac
  while IFS= read -r line; do
    case "$step:$line" in
      interface:bodies|mir:bodies|contracts:theorem) args+=("$step") ;;
      mir:@OUT@.rtb) args+=("$PWD/signatures") ;;
      mir:--export-output|mir:@OUT@.rtg) continue ;;
      interface:@OUT@.rtb) args+=("$output.rti") ;;
      interface:--export-output) args+=(--codegen-output) ;;
      interface:@OUT@.rtg) args+=("$output.rtc") ;;
      contracts:@OUT@.theorem) args+=("$output.contracts") ;;
      verdict:@OUT@.rtb)
        args+=("$output.rtb")
        for dep in "${below[@]}"; do args+=(--bodies "$dep.rtb"); done
        ;;
      verdict:@OUT@.theorem)
        # The verdict links and type checks the whole graph, dependencies first.
        for dep in "${below[@]}"; do args+=("$dep.theorem"); done
        args+=("$output.theorem")
        ;;
      *:@ROOT@)
        for dep in "${direct[@]}"; do
          args+=(--interface "$dep.rti")
          case $step in
            bodies|interface) args+=(--codegen-interface "$dep.rtc") ;;
            contracts|theorem) args+=(--contracts "$dep.contracts") ;;
          esac
        done
        args+=("$root")
        ;;
      contracts:@EXTRA@)
        args+=(--library-crates "$LIBRARY")
        add_antt specs --antt
        ;;
      theorem:@EXTRA@)
        if [[ $native == library ]]; then args+=(--contracts "$output.contracts")
        else add_antt specs --spec; fi
        add_antt proofs --antt
        if [[ ${MATRIX_CONST_EVAL:-} == 1 ]]; then
          while IFS= read -r line; do
            if [[ $line == *.rtc ]]; then args+=(--codegen-interface "$line"); fi
          done < "$sdk/toolchain/steps/bodies.args"
          for dep in "${direct[@]}"; do args+=(--codegen-interface "$dep.rtc"); done
        fi
        ;;
      *)
        line=${line//@NAME@/$name}
        args+=("${line//@OUT@/$output}")
        ;;
    esac
  done < "$sdk/toolchain/steps/$template.args"
  echo "$name: rattle $step ${*:2}" >&2
  (cd "$sdk/toolchain/root" && "${runner[@]}" "$compiler" "${args[@]}" "${@:2}")
}

checked_mir() {
  prove bodies
  prove theorem
  prove verdict --mir
  mv program.verdict program.mir
}

ensure_emitter() {
  if [[ ! -x /tmp/emit ]]; then
    echo 'Building the unproved Wasm emitter' >&2
    (source /project/scripts/emit.sh)
  fi
}

if [[ $native == exports ]]; then
  library=$1
  generator=$2
  native=$3
  shift 3
  bash /project/scripts/compile.sh library "$library"
  ensure_emitter
  name=$library
  root=/project/.tools/crates/$name/src/lib.rt
  mkdir -p "/tmp/$name/wrappers"
  cd "/tmp/$name/wrappers"
  output=$PWD/program
  prove mir
  "${runner[@]}" /tmp/emit wrappers "$name" "$native" "$@"
  direct=("/tmp/$library/$library")
  below=("${direct[@]}")
  name=wasm_exports
  program=$PWD
  root=$PWD/main.rt
  checked_mir
  if [[ $generator != direct ]]; then
    "${runner[@]}" /tmp/emit llvm "$@"
    cp program.c "/out/$library.c"
  fi
  if [[ $generator != llvm ]]; then
    "${runner[@]}" /tmp/emit direct "$@"
    cp program.direct.wasm "/out/$library.direct.wasm"
  fi
  if [[ $native == 1 ]]; then
    prove verdict
    cp program.verdict "/out/$library.native"
  fi
  cp program.mir "/out/$library.mir"
  exit 0
fi

for name in "$@"; do
  program=${MATRIX_CRATE:-/project/.tools/crates/$name}
  if [[ -z ${MATRIX_CRATE:-} ]]; then
    mkdir -p "/tmp/$name"
    cd "/tmp/$name"
  fi
  output=$PWD/program
  if [[ $native == library ]]; then
    source "$sdk/toolchain/steps/layout"
    root=$program/src/lib.rt
    output=$PWD/$name
    prove interface
    prove bodies
    prove contracts
    prove theorem
    continue
  fi
  root=$program/src/main.rt
  if [[ ! -f $root ]]; then root=$program/src/main.rs; fi
  checked_mir
  ensure_emitter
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
