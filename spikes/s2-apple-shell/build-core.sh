#!/usr/bin/env bash
# Builds the Rust static libs for every Apple slice and generates Swift bindings.
# Works on Linux (no linker needed: staticlib only compiles) and on a Mac.
set -euo pipefail
cd "$(dirname "$0")/core"
TARGETS=(aarch64-apple-ios-sim aarch64-apple-ios aarch64-apple-darwin x86_64-apple-darwin)
rustup target add "${TARGETS[@]}"
cargo build --release   # host lib, used by uniffi-bindgen to read metadata
cargo run --release --bin uniffi-bindgen -- generate \
  --library target/release/libpicode_core.a --language swift --out-dir ../gen
# --lib: the uniffi-bindgen bin cannot link for Apple targets on Linux, and is not needed there
for t in "${TARGETS[@]}"; do cargo build --release --lib --target "$t"; done
mkdir -p ../lib/macos ../lib/ios-sim ../lib/ios
LIPO=$(command -v lipo || command -v llvm-lipo || true)
cp target/aarch64-apple-ios-sim/release/libpicode_core.a ../lib/ios-sim/
cp target/aarch64-apple-ios/release/libpicode_core.a ../lib/ios/
# macOS universal: llvm-lipo/lipo if present, else arm64 only
if [ -n "$LIPO" ]; then
  "$LIPO" -create target/{aarch64,x86_64}-apple-darwin/release/libpicode_core.a -output ../lib/macos/libpicode_core.a
else
  cp target/aarch64-apple-darwin/release/libpicode_core.a ../lib/macos/
fi
