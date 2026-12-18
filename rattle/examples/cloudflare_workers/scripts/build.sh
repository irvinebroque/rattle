#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
rattle=$(cd ../.. && pwd)
mkdir -p .tools build
stage=$(mktemp -d "$PWD/.tools/build.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT

fetch() {
  local file=.tools/$1 url=$2 digest=$3
  if [[ ! -f $file ]]; then
    curl --fail --location --retry 2 --output "$stage/$1" "$url"
    mv "$stage/$1" "$file"
  fi
  if ! echo "$digest  $file" | shasum -a 256 -c -; then
    echo "The checksum for $file differs from the pinned release. Check the upstream source before replacing the cached file." >&2
    exit 1
  fi
}

fetch compiler.tar.zst \
  https://github.com/mikamika06/rattleup/releases/download/rattle-3237c1496/rattle-x86_64-linux.tar.zst \
  71fce15c5c67b74e81a5236d9e5d1a3018adb6ad7244cd82bafa6cd810b3d78f
fetch wasm-src.tgz \
  https://codeload.github.com/mikamika06/rattle-wasm/legacy.tar.gz/fda055a59168e31fc217a5ccb04dc79df0d388e4 \
  341b374d5ab6f93563484ac97cffb01e6385b1775a385c7d7f7bbdb7dd7c866e

mkdir -p "$stage"/{sdk,wasm-src,out}
zstd -dc .tools/compiler.tar.zst | tar -xf - -C "$stage/sdk" --strip-components=1 \
  rattle-x86_64-linux/{bin/rattle,lib,toolchain}
tar -xzf .tools/wasm-src.tgz -C "$stage/wasm-src" --strip-components=1 \
  mikamika06-rattle-wasm-fda055a/src

docker run --rm --platform linux/amd64 --network none --read-only \
  --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
  --tmpfs /tmp:exec,size=1536m --memory=6g \
  --mount "type=bind,source=$stage,target=/project/.tools,readonly" \
  --mount "type=bind,source=$rattle/compiler,target=/rattle/compiler,readonly" \
  --mount "type=bind,source=$rattle/third_party/rust/compiler/backend/abi/layout,target=/rattle/third_party/rust/compiler/backend/abi/layout,readonly" \
  --mount "type=bind,source=$rattle/tests/programs/cat,target=/project/cat,readonly" \
  --mount "type=bind,source=$PWD/scripts,target=/project/scripts,readonly" \
  --mount "type=bind,source=$stage/out,target=/out" \
  --entrypoint /bin/bash \
  node@sha256:a747ad80c8a161b650d79a6da9c422005b91148b18b8d2c669eb5a0b7c07e600 \
  /project/scripts/compile.sh

mv "$stage/out/cat.mir" "$stage/out/cat.wasm" build/
shasum -a 256 build/cat.mir build/cat.wasm
