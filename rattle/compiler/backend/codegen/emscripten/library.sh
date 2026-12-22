#!/usr/bin/env bash
set -euo pipefail
backend=$(cd "$(dirname "$0")" && pwd)
clang=${RATTLE_CLANG:-clang}
if [[ -z ${RATTLE_CLANG:-} ]] && command -v emcc >/dev/null; then
  clang=$(dirname "$(command -v emcc)")/../bin/clang
fi
"$clang" --target=wasm32-unknown-unknown -ffreestanding -nostdlib -mbulk-memory \
  -DRATTLE_LIBRARY -I"$backend" -Werror=implicit-function-declaration -O2 -ffp-contract=off "$1.c" \
  -Wl,--strip-all,--no-entry,--stack-first,-z,stack-size=524288,--max-memory="$2" -o "$1.wasm"
