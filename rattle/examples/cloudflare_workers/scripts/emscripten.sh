#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -x .tools/emsdk/emscripten/emcc ]]; then
  export PATH="$PWD/.tools/emsdk/emscripten:$PWD/.tools/emsdk/bin:$PATH"
fi
emcc --version
rustc --edition 2021 --target wasm32-unknown-emscripten --crate-type cdylib \
  -O -C panic=abort -C link-arg=-sSIDE_MODULE=0 -C link-arg=-sSTANDALONE_WASM=1 -C link-arg=--no-entry \
  -C link-arg=-sEXPORTED_FUNCTIONS=_receive,_send,_adler,_buffer -C link-arg=-sINITIAL_MEMORY=2097152 \
  programs/stdio.rs -o build/stdio.wasm
chmod 644 build/stdio.wasm
