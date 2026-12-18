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
../../../bin/rattle build --target wasm32 --native --out-dir "$stage/out" \
  "$stage/adler32" ../../tests/programs/cat ../../tests/programs/head "$stage/inflate" programs/scene.rt
bash scripts/container.sh "$stage" -c 'node /project/scripts/compare.mjs'
rustc --edition 2021 --target wasm32-unknown-unknown --crate-type cdylib -O -C panic=abort -C strip=symbols \
  programs/baseline.rs -o "$stage/out/rust.wasm"
chmod 644 "$stage/out/rust.wasm"
node scripts/evidence.mjs "$stage"
mv "$stage/out/"*.wasm "$stage/out/"*.mir "$stage/out/evidence.json" build/
