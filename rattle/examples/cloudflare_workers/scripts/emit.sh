#!/usr/bin/env bash
set -euo pipefail

sdk=/project/.tools/sdk
sources=/rattle/compiler
library=core,os,access,heap,global,alloc,std
crates=()
for name in ${library//,/ }; do
  crates+=("$name=$sdk/lib/$name.rti")
done

cd "$sources"
"$sdk/bin/rattle" build --unproved --threads 3 --crate-name emit --output /tmp/emit \
  --library-crates "$library" "${crates[@]}" \
  std_lemmas=lemmas/std/src/lib.rt,core,std \
  goal_lemmas=lemmas/goals/src/lib.rt,core,std,std_lemmas \
  limits=limits/src/lib.rt,core,std,goal_lemmas \
  base=base/src/lib.rt,core,std,limits,goal_lemmas,std_lemmas \
  stack=base/stack/src/lib.rt,core,std,limits,goal_lemmas \
  pool=pool/src/lib.rt,core,std,limits,goal_lemmas \
  encoding=encoding/src/lib.rt,core,std,limits,base,goal_lemmas,std_lemmas \
  object=backend/object/src/lib.rt,core,std,limits,base,encoding,pool,goal_lemmas,std_lemmas \
  mir=mir/src/lib.rt,core,std,limits,base,stack,encoding,goal_lemmas,std_lemmas \
  layout=backend/abi/layout/src/lib.rt,core,std,limits,base,stack,mir,goal_lemmas,std_lemmas \
  rattle_wasm=/project/.tools/wasm-src/src/lib.rs,core,std,base,limits,mir,layout \
  emit=/project/scripts/emit.rs,core,std,base,limits,encoding,mir,object,rattle_wasm

cd /tmp
/tmp/emit
