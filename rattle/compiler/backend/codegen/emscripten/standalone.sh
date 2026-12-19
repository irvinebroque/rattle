#!/usr/bin/env bash
set -euo pipefail
backend=$(cd "$(dirname "$0")" && pwd)
upstream=${RATTLE_LLVM:-$(cd "$(dirname "$(command -v emcc)")/.." && pwd)}
sysroot=$upstream/emscripten/cache/sysroot
"$upstream/bin/clang" --target=wasm32-unknown-emscripten --sysroot="$sysroot" \
  -DRATTLE_STANDALONE -I"$backend" -mbulk-memory -O2 -ffp-contract=off -nostdlib "$1.c" \
  -L"$sysroot/lib/wasm32-emscripten" -lc -ldlmalloc -lstandalonewasm-memgrow-pure -lclang_rt.builtins \
  -Wl,--strip-all,--no-entry,--export-if-defined=rattle_inputs,--stack-first,-z,stack-size=524288,--max-memory="$2" \
  -o "$1.wasm"
