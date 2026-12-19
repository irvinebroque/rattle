#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .tools
stage=$(mktemp -d "$PWD/.tools/native.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/out"
cp server/build/server.native server/cases.json "$stage/out/"
if [[ -n ${RATTLE_QEMU:-} ]]; then cp "$RATTLE_QEMU" "$stage/qemu-x86_64"; fi
bash scripts/container.sh "$stage" -c 'node /project/scripts/native-server.mjs'
