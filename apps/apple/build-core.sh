#!/usr/bin/env bash
# Builds picode-ffi for every Apple slice, generates the Swift bindings and lays
# the libraries out for project.yml. Runs on a Mac and on Linux (staticlibs only:
# no Apple linker is needed). Output (gitignored): Generated/ and lib/.
#
#   ./build-core.sh            release slices
#   ./build-core.sh --mac-only only the two macOS slices (faster)
set -euo pipefail
cd "$(dirname "$0")"
ROOT=$(cd ../.. && pwd)
MAC_ONLY=0; [ "${1:-}" = "--mac-only" ] && MAC_ONLY=1

XC=$(./fetch-ghostty.sh)
export GHOSTTY_VT_XCFRAMEWORK=$XC
# Smaller static libs: thin LTO and no debug info (the S2 spike's were ~70 MB).
export CARGO_PROFILE_RELEASE_LTO=thin CARGO_PROFILE_RELEASE_DEBUG=0 CARGO_PROFILE_RELEASE_STRIP=true
export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16

TARGETS=(aarch64-apple-darwin x86_64-apple-darwin)
[ $MAC_ONLY = 0 ] && TARGETS+=(aarch64-apple-ios-sim aarch64-apple-ios)
rustup target add "${TARGETS[@]}" >/dev/null

cd "$ROOT"
# Host build: only its metadata is read by uniffi-bindgen (identical in every slice).
cargo build --release -p picode-ffi
LIBEXT=a
cargo run --release -p picode-ffi --bin uniffi-bindgen -- generate \
  --library target/release/libpicode_ffi.$LIBEXT --language swift \
  --out-dir apps/apple/Generated 2>&1 | grep -v 'swift-format' || true
# --lib: the uniffi-bindgen bin cannot link for Apple targets on Linux.
for t in "${TARGETS[@]}"; do cargo build --release --lib -p picode-ffi --target "$t"; done

cd apps/apple
mkdir -p lib/macos lib/ios-sim lib/ios
LIPO=$(command -v lipo || command -v llvm-lipo || true)
if [ -n "$LIPO" ]; then
  "$LIPO" -create "$ROOT"/target/{aarch64,x86_64}-apple-darwin/release/libpicode_ffi.a -output lib/macos/libpicode_ffi.a
else
  cp "$ROOT/target/aarch64-apple-darwin/release/libpicode_ffi.a" lib/macos/
fi
cp "$XC/macos-arm64_x86_64/libghostty-vt.a" lib/macos/
if [ $MAC_ONLY = 0 ]; then
  cp "$ROOT/target/aarch64-apple-ios-sim/release/libpicode_ffi.a" lib/ios-sim/
  cp "$ROOT/target/aarch64-apple-ios/release/libpicode_ffi.a" lib/ios/
  cp "$XC/ios-arm64-simulator/libghostty-vt-fat.a" lib/ios-sim/libghostty-vt.a
  cp "$XC/ios-arm64/libghostty-vt-fat.a" lib/ios/libghostty-vt.a
fi
echo "ok: $(pwd)/lib, $(pwd)/Generated"
