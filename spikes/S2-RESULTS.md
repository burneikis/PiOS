# S2 results: Apple shell (SwiftUI over a UniFFI Rust core, macOS + iOS)

Spike dir: `spikes/s2-apple-shell/` (own Cargo workspace in `core/`, XcodeGen `project.yml`).
Run entirely on Linux with x86Sim tooling (Swift 6.4.3, Darwin SDKs from Xcode 27.2, Swift Build). No Mac.

## Verdict

| Check | Result |
|---|---|
| Rust core with UniFFI (proc-macro, 0.29.5) cross-compiles to all Apple slices on Linux | pass |
| One XcodeGen project, macOS target + iOS target, shared sources | pass |
| macOS target builds and links (universal arm64+x86_64) | pass (compiled and linked only) |
| iOS target builds, installs, runs in an x86Sim iPad Pro 13" | pass |
| Session list, `j`/`k`, 2,000 message transcript, streaming reply, docked WKWebView | pass on iOS sim |
| "Transcript is smooth" | NOT established: simulator on translated x86 with software rendering; see Measurements |
| macOS app runs | NOT verified (no Mac, cannot run on Linux) |
| iPhone install with free account | left to Alex: `spikes/S2-ios.md` |

## What was built

- `core/`: crate `picode_core`, `crate-type = ["staticlib","lib"]`. UniFFI objects: `Core`
  (`list_sessions()` -> 40 `SessionInfo`, `transcript(id)` -> 2,000 `Message` records,
  `start_stream(listener, tokens)`, `cancel_stream()`), a foreign callback trait `StreamListener`
  (`on_token`, `on_done`) called from a Rust thread at ~50 tokens/s, `Role` enum. The crate has its own
  `uniffi-bindgen` bin (library mode: `generate --library libpicode_core.a --language swift`).
- `App/`: `S2App`, `RootView` (3-column `NavigationSplitView`: sessions, transcript, web), `Model`
  (ObservableObject; the listener hops to main with `DispatchQueue.main.async`), `WebPane`
  (WKWebView through `NSViewRepresentable` / `UIViewRepresentable`; loads `127.0.0.1:5199`, falls back to
  `example.com` on failure; `isInspectable = true`).
- `project.yml`: two app targets (`S2Shell-macOS`, `S2Shell-iOS`) sharing `App/` and `gen/*.swift`.
- `build-core.sh`: builds host lib, generates Swift bindings into `gen/`, builds the 4 Apple slices into `lib/{ios,ios-sim,macos}`.
- `shots/`: `01-launch.png` (iPad portrait, sidebar collapsed), `02-landscape.png` (three columns, web pane loaded),
  `03-after-drag.png`, `04-after-jjj.png` (selection moved by `j j j` to Session 3, streaming reply live).

## Exact Rust cross-compile recipe (Linux -> Apple)

No linker, SDK, or `.cargo/config.toml` is needed, because only a static library is produced (no link step):

```sh
rustup target add aarch64-apple-ios aarch64-apple-ios-sim aarch64-apple-darwin x86_64-apple-darwin
cargo build --release --lib --target aarch64-apple-ios-sim   # likewise the other three
```

- Use `--lib`. A plain `cargo build --target ...` also builds the `uniffi-bindgen` bin and fails at its link step
  (it needs an Apple linker). In the real repo keep the bindgen bin host-only, or always pass `--lib`.
- Bindings come from the HOST build: `cargo build --release && cargo run --release --bin uniffi-bindgen -- generate
  --library target/release/libpicode_core.a --language swift --out-dir gen` (emits `picode_core.swift`,
  `picode_coreFFI.h`, `picode_coreFFI.modulemap`). The metadata is the same in every slice. The "swift-format not found" warning is harmless.
- Universal macOS lib: `llvm-lipo -create <aarch64>.a <x86_64>.a -output lib/macos/libpicode_core.a` (the Mac's `lipo` works too).
- Static libs are ~70 MB each with `lto = true` (debug info/LTO bitcode); the final app binary was ~4 MB. Strip or use
  `lto = "thin"` + `strip = true` for distribution.
- Anything with C code or `build.rs` that calls a C compiler (ring, openssl-sys, sqlite bundled, ...) WILL need
  `CC_<target>`/`AR` plus `-isysroot ~/.swiftpm/swift-sdks/darwin.artifactbundle/Developer/Platforms/<P>.platform/Developer/SDKs/<P>.sdk`
  with the Swift toolchain's clang. Not exercised here (the spike has only pure-Rust deps); expect this to be the first problem
  with the real picode-core if it pulls in C dependencies.
- Xcode wiring (no xcframework needed for the spike): per-SDK `LIBRARY_SEARCH_PATHS[sdk=iphonesimulator*|iphoneos*|macosx*]`,
  `OTHER_LDFLAGS=-lpicode_core`, `OTHER_SWIFT_FLAGS=-Xcc -fmodule-map-file=$(SRCROOT)/gen/picode_coreFFI.modulemap`,
  `HEADER_SEARCH_PATHS=$(SRCROOT)/gen`. Swift language mode 5 (`SWIFT_VERSION: "5.0"`); UniFFI-generated code is not Swift 6 strict-concurrency clean.
  For a real release switch to an xcframework (`xcodebuild -create-xcframework -library ... -headers ...`).

## Build commands used

```sh
./build-core.sh
xcodegen generate     # ~/.local/share/omarchy-apple-dev/xcodegen/xcodegen-2.49.0/xcodegen (not on PATH)
# macOS compile (cannot run): 
xcodebuild -project S2Shell.xcodeproj -scheme S2Shell-macOS -sdk macosx -derivedDataPath .build/mac CODE_SIGNING_ALLOWED=NO build
# iOS sim
x86sim device create --model "iPad Pro 13-inch (M5)" s2 && x86sim aot --device s2 sim start && x86sim --phone s2 wait home 400
x86sim dev run . --phone s2
```
(`xcodebuild` is x86Sim's Swift Build stand-in in `~/.local/share/x86sim-dev/bin`.)

What exactly built for macOS: `S2Shell.app`, universal Mach-O (arm64 + x86_64), debug dylib contains the 31 `uniffi_picode_core*`
symbols, so the Rust slices linked. Not launched, so WKWebView and the macOS key handling are unverified at runtime.
The macOS target uses the App Sandbox with outgoing network, ad hoc signing (`CODE_SIGN_IDENTITY -`).

## Measurements (iPad sim, translated x86, software GPU; trust ratios, not absolutes)

- Transcript load: `core.transcript()` for 2,000 records, marshalled into Swift: 20-29 ms (shown in the app status line).
- Stream gaps (time between consecutive `onToken` deliveries on the main thread; target 20 ms; 1,500 tokens per run):
  - idle, Follow on (`scrollTo` each token): max 78 ms, 277/1500 gaps > 50 ms (18%). Run 2: 282/1500.
  - Follow off while ~24 scripted scroll calls ran: max 79 ms, 174/1500 > 50 ms (11.6%).
  - Two runs show 326 ms and 2.7 s maxima; both overlap app launch or a device rotation, not steady state.
  - A later run with 60 rapid drags reported max 34 ms and 0 stalls, but the drags barely moved the list (net ~7 rows),
    so it is not a valid scroll load. Do not cite it.
- `x86sim profile` for 6 s while scrolling and streaming: no Rust or UniFFI frames in the top 25; the time is
  SwiftUI AttributeGraph, `objc_msgSend`, Swift metadata. The main thread was ~35% of CPU samples.
  I.e. the bridge is not the cost; SwiftUI layout of a growing multi-hundred-word `Text` and per-token `scrollTo` are.
- Scroll driving: x86sim's `scroll`/`scroll-to` did not move the lazy transcript (it stopped immediately). A single
  `drag 470,250 470,950 --hold 0` did (6 rows). So no sustained scroll-through of all 2,000 rows was timed; I verified
  only that the LazyVStack renders the tail, that rows stay as `Text` lazily, and that `j`/`k` reselects with a 20-22 ms reload.
- Not measurable here: frame rate, hitches, memory, battery. A real device or Mac is needed for the "smooth" judgement.

## Problems hit

1. `.onKeyPress` (with `.focusable()` + `@FocusState`) never fired on iOS with simulated hardware keys, even after
   tapping a row. Replaced by two invisible `Button`s with `.keyboardShortcut("j"/"k", modifiers: [])`, which work on iOS and
   should on macOS; they depend on no focus. Plan for a keyboard layer built on shortcuts, not `onKeyPress`.
2. Restarting a stream started a second thread while the first still ran (shared cancel flag was reset). Fixed with a
   per-stream flag. Lesson for the real core: cancellation handles must be per operation.
3. `.accessibilityIdentifier` on a container overrides its children's identifiers (the Follow and Stream buttons became
   `stats`); put identifiers on leaf views only.
4. `cargo build --target` without `--lib` fails to link the bindgen bin (see recipe).
5. Screenshots from a landscape iPad come out rotated; rotate them after capture (done for `shots/`).
6. In portrait on iPad the three-column split hides the sidebar; the layout is meant for landscape / macOS.
7. Port 5199 was already serving the PiOS web app on this machine, so the web pane showed it (the fallback was not exercised).

## What to change in the plan

- Gate: "builds from one Xcode project" is met; "smooth" must be re-run on Alex's iPhone and, if one exists, a Mac.
  The latter also covers macOS runtime behaviour. Leave S2 as "build proven, perf unproven".
- The Rust-to-Apple CI path can be Linux-only for static libs; add C-toolchain flags once picode-core has C dependencies
  (test that early with the real dependency list, e.g. a `cargo build --lib --target aarch64-apple-ios-sim` job).
- Coalesce streamed tokens in the core (or Swift) to one UI update per frame (~16 ms) rather than per token; avoid
  `scrollTo` per token (only when pinned to bottom, and animated off). Model the streaming reply as its own observable
  so the 2,000 history rows are not re-diffed on every token.
- Keep the generated `.xcodeproj` out of git (XcodeGen), keep `gen/` and `lib/` as build outputs; move to an xcframework
  for releases.
- Use the keyboard-shortcut approach (or UIKeyCommand / AppKit key handling) for vim-style navigation instead of `onKeyPress`.
- If a Mac is acquired, test macOS focus behaviour, WKWebView docking, and the 3-column layout at window sizes; compact iPhone
  navigation (stack) was not exercised on a phone model.

## Cleanup

Phone `s2` was stopped and deleted (`x86sim device delete s2 --stop`); `pios` untouched. Left in the spike dir (gitignored):
`core/target/`, `lib/`, `gen/`, `.build/`, `S2Shell.xcodeproj`.
