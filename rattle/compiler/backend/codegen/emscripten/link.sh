#!/usr/bin/env bash
set -euo pipefail
backend=$(cd "$(dirname "$0")" && pwd)
emcc "$1.c" -I"$backend" -O2 -ffp-contract=off --no-entry -lnodefs.js -sENVIRONMENT=node \
  -sNODERAWSOCKETS -sJSPI -sJSPI_EXPORTS=rattle_main -sEXPORTED_FUNCTIONS=_rattle_main \
  -sMODULARIZE -sEXPORT_ES6 -sWASM_ASYNC_COMPILATION=0 -sDYNAMIC_EXECUTION=0 \
  -sEXPORTED_RUNTIME_METHODS=FS,NODEFS -sINCOMING_MODULE_JS_API=instantiateWasm \
  -sINITIAL_MEMORY=2097152 -sSTACK_SIZE=524288 -sALLOW_MEMORY_GROWTH \
  -sMAXIMUM_MEMORY="$2" -sABORTING_MALLOC=0 --post-js "$backend/mount.js" -o "$1.mjs"
