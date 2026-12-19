#!/usr/bin/env bash
set -euo pipefail
stage=$1
shift
rattle=$(cd ../.. && pwd)
args=(--entrypoint /bin/bash node@sha256:a747ad80c8a161b650d79a6da9c422005b91148b18b8d2c669eb5a0b7c07e600 "$@")
if [[ -n ${MATRIX_LLVM:-} ]]; then
  args=(--mount "type=bind,source=$MATRIX_LLVM,target=/opt/llvm,readonly"
    --env RATTLE_LLVM=/opt/llvm "${args[@]}")
fi
docker run --rm --platform linux/amd64 --network none --read-only \
  --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
  --tmpfs /tmp:exec,size=1536m --memory=6g --ulimit core=0 \
  --mount "type=bind,source=$stage,target=/project/.tools,readonly" \
  --mount "type=bind,source=$rattle/compiler,target=/rattle/compiler,readonly" \
  --mount "type=bind,source=$rattle/tests,target=/rattle/tests,readonly" \
  --mount "type=bind,source=$rattle/third_party/nomicon,target=/rattle/third_party/nomicon,readonly" \
  --mount "type=bind,source=$rattle/third_party/verus,target=/rattle/third_party/verus,readonly" \
  --mount "type=bind,source=$rattle/third_party/comprehensive-rust,target=/rattle/third_party/comprehensive-rust,readonly" \
  --mount "type=bind,source=$rattle/third_party/rust/compiler/backend/abi/layout,target=/rattle/third_party/rust/compiler/backend/abi/layout,readonly" \
  --mount "type=bind,source=$PWD/scripts,target=/project/scripts,readonly" \
  --mount "type=bind,source=$PWD/src,target=/project/src,readonly" \
  --mount "type=bind,source=$PWD/build,target=/project/build,readonly" \
  --mount "type=bind,source=$stage/out,target=/out" \
  "${args[@]}"
