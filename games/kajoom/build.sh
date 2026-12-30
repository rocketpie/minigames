#!/bin/sh
set -eu
cd "$(dirname "$0")"
clang --target=wasm32 -O3 -nostdlib -fno-builtin -mbulk-memory \
  -Wl,--no-entry -Wl,--export-memory -Wl,--initial-memory=2097152 -Wl,--max-memory=4194304 \
  -Wl,-z,stack-size=262144 -o engine.wasm engine.c
node build.mjs
