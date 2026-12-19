#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .tools build
stage=$(mktemp -d "$PWD/.tools/suite.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/out" "$stage/bad"
node scripts/prepare.mjs "$stage"
cp -R ../../tests/programs/cat "$stage/bad/"
sed 's/const OUTPUT: u32 = 1;/const OUTPUT: u32 = 0;/' ../../tests/programs/cat/src/main.rt > "$stage/bad/cat/src/main.rt"
if ../../../bin/rattle build --target wasm32 --out-dir "$stage/bad" "$stage/bad/cat" > "$stage/rejected" 2>&1; then
  echo 'The wrong-descriptor mutation passed. Refusing to publish any modules.' >&2
  exit 1
fi
if [[ -f $stage/bad/cat.wasm ]] || ! grep -q 'Writes 0' "$stage/rejected" || ! grep -q 'Writes 1' "$stage/rejected"; then
  cat "$stage/rejected" >&2
  exit 1
fi
echo 'Rejected cat with OUTPUT = 0 at the expected proof obligation.'
if ../../../bin/rattle build --target wasm32 --out-dir "$stage/bad" programs/fused.rt > "$stage/fused" 2>&1; then
  echo 'The emitter accepted a fused multiply-add. Refusing to publish modules.' >&2
  exit 1
fi
if [[ -f $stage/bad/fused.wasm ]] || ! grep -q 'unsupported expression MulAdd' "$stage/fused"; then
  cat "$stage/fused" >&2
  exit 1
fi
echo 'Rejected unsupported fused multiply-add before publishing Wasm.'
cp build/platform.{mjs,wasm} "$stage/out/"
../../../bin/rattle build --target wasm32 --native --out-dir "$stage/out" \
  "$stage/adler32" ../../tests/programs/cat ../../tests/programs/head ../../tests/programs/cp "$stage/inflate" programs/scene.rt \
  ../../tests/programs/replace/durable
../../../bin/rattle build --target wasm32 --native --memory-mib 16 --out-dir "$stage/out" "$stage/frames"
bash scripts/container.sh "$stage" -c 'node /project/scripts/compare.mjs'
cp test/threads.c "$stage/out/threads.c"
bash ../../compiler/backend/codegen/emscripten/standalone.sh "$stage/out/threads" 4194304
bash scripts/container.sh "$stage" -c 'node /project/scripts/conformance.mjs'
rm "$stage/out/threads.wasm"
rustc --edition 2021 --target wasm32-unknown-unknown --crate-type cdylib -O -C panic=abort -C strip=symbols \
  programs/baseline.rs -o "$stage/out/rust.wasm"
chmod 644 "$stage/out/rust.wasm"
node scripts/evidence.mjs "$stage"
mv "$stage/out/"*.wasm "$stage/out/"*.mir "$stage/out/evidence.json" build/
