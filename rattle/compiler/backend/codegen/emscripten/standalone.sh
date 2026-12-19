#!/usr/bin/env bash
set -euo pipefail
backend=$(cd "$(dirname "$0")" && pwd)
upstream=${RATTLE_LLVM:-$(cd "$(dirname "$(command -v emcc)")/.." && pwd)}
sysroot=$upstream/emscripten/cache/sysroot
exports=(-Wl,--export-if-defined=rattle_inputs)
if grep -q '^#include "threads.h"' "$1.c"; then exports+=(-Wl,--export=__stack_pointer); fi
"$upstream/bin/clang" --target=wasm32-unknown-emscripten --sysroot="$sysroot" \
  -DRATTLE_STANDALONE -I"$backend" -mbulk-memory -O2 -ffp-contract=off -nostdlib "$1.c" \
  -L"$sysroot/lib/wasm32-emscripten" -lc -ldlmalloc -lstandalonewasm-memgrow-pure -lclang_rt.builtins \
  -Wl,--strip-all,--no-entry,--stack-first,-z,stack-size=524288,--max-memory="$2" \
  "${exports[@]}" -o "$1.wasm"
