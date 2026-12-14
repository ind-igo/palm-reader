#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

echo "Running Rust unit tests..."
cargo test --release

echo "Building wasm32-unknown-unknown release binary..."
cargo build --target wasm32-unknown-unknown --release

mkdir -p web
cp target/wasm32-unknown-unknown/release/palm_reader.wasm web/palm_reader.wasm
ls -lh web/palm_reader.wasm
