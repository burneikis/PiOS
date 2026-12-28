# PiOS for iOS (native SwiftUI)

A native iPhone and iPad client for the same daemon the PWA talks to. Same
wire protocol (v2), same pairing, same relay; nothing on the server changes.

```
apps/ios/
  project.yml        XcodeGen spec for the app target (the .xcodeproj is generated)
  PiOS/              SwiftUI app: views, WebSocket transport, Keychain, file storage;
                     PiOS/iOS holds what is UIKit
  PiOSMac/           The Mac target: the same views over AppKit
  PiOSMacUITests/    Drives the Mac app against sandbox daemons and takes screenshots
  PiOSCore/          Swift package, platform-free: wire types, supervisor, outbox,
                     session store, transcript view. Port of protocol + client-core.
  e2e/               Harness that drives PiOSCore against a live daemon
```

`PiOSCore` imports nothing but Foundation, so it builds and tests on Linux as
well as macOS. Everything with UIKit or SwiftUI lives in `PiOS/` and
`PiOSMac/`: a view both apps use asks the platform through `Platform.swift`,
which each has its own copy of.

## Build and run (macOS)

Requirements: Xcode 15.3+ (iOS 17 SDK), [XcodeGen](https://github.com/yonaskolb/XcodeGen).

```sh
cd apps/ios
brew install xcodegen
xcodegen generate
open PiOS.xcodeproj                      # or, without the GUI:
xcodebuild -project PiOS.xcodeproj -scheme PiOS \
  -destination 'platform=iOS Simulator,name=iPhone 15' build
```

For a device build set `DEVELOPMENT_TEAM` in `project.yml` (or pass it to
`xcodebuild`). Bundle id is `dev.pios.app`.

## Build and run (Linux, x86Sim)

[x86Sim](https://github.com/x86sim/x86sim) runs Apple's iOS simulator runtime
on Linux and builds `project.yml` directly (XcodeGen, then Swift Build). Its
`x86sim dev setup` needs an Xcode 27.x `.xip` for the SDK. Simulator only:
real devices, TestFlight and releases stay on a Mac.

```sh
x86sim aot --device pios sim start && x86sim --phone pios wait home 300
pnpm sandbox --no-web                    # prints a `native` pairing link
x86sim dev run apps/ios --phone pios     # build, install, launch
x86sim --phone pios screenshot out.png 3 # in points
x86sim aot --device pios sim stop
```

The simulator reaches the host's `127.0.0.1`, so pair with
`http://127.0.0.1:4311` and the token from the printed link.

## The Mac app

`PiOSMac` (macOS 14+) is a native target, not Catalyst: the shared views in a
split view, with a menu bar, a settings window and an AppKit composer.

```sh
cd apps/ios && xcodegen generate
xcodebuild -project PiOS.xcodeproj -scheme PiOSMac -derivedDataPath build build
open build/Build/Products/Debug/PiOS.app
scripts/mac-ui-test.sh                   # UI tests; screenshots in build/shots
```

| Keys | |
|---|---|
| Return, Shift Return | send, new line |
| Command N, R, comma | new session, refresh the list, settings |
| Command 1 to 4 | chat, git, files, terminal |
| Option Command up, down | previous, next session |
| Command period | stop the agent |

It notifies from its open socket when a session finishes, fails or asks
something, and keeps running for that with its window closed. Files and
images are attached by paste, by drop on the message field, or from the + menu. The build
is ad hoc signed, so a downloaded copy needs Open Anyway in System Settings,
Privacy & Security, the first time.

x86Sim builds it on Linux with its `xcodebuild` stand-in, which catches
compile errors, but cannot run it: that takes a Mac or the `macos` workflow.

## Pair

Run `pios-server pair` on the machine. Then either:

- paste the printed link (`https://<relay>/#pt=...`) into the pairing screen,
- scan it as a QR code (`qrencode -t ansiutf8 '<link>'` on the machine), or
- open it with the scheme swapped, `pios://<relay>/#pt=...`, which lands in
  the pairing sheet.

The device token goes to the Keychain (this device only, never synced).
Caches and the outbox live in Application Support, excluded from backup.

For local development against `pnpm sandbox --no-web`, use the printed
daemon URL (`http://<mac-ip>:4311`) and the `native` link the sandbox
prints; ATS allows local-network HTTP only. A debug build in the simulator
pairs itself from that link:

```sh
SIMCTL_CHILD_PIOS_PAIR_LINK='http://127.0.0.1:4311/#pt=...' \
  xcrun simctl launch booted dev.pios.app
```

## Tests

```sh
swift test --package-path apps/ios/PiOSCore      # macOS or Linux
```

Covers the supervisor ladder and blocking rules, outbox durability and
idempotent redelivery, leafId divergence, live/persisted dedupe, dialogs,
paging, the background policy, and replays every trace in `spikes/traces`
through the Swift assembler, as the TypeScript tests do.

End to end against the real daemon with the stub agent:

```sh
pnpm sandbox --no-web                            # prints ...&token=<device token>
swift run --package-path apps/ios/e2e pios-e2e <token>
```

It connects, lists, resyncs, prompts through the outbox, answers an
extension dialog, runs a `!` command, creates a session from a draft, and
reads models and stats. On Linux, swift-corelibs drops WebSocket frames over
16 KB, so use a fresh sandbox there; the app's transport is Apple's
`URLSession` and has no such limit.

Linux toolchain without root: `swiftly init --platform ubuntu24.04`. On Arch
the toolchain wants `libncurses.so.6` and `libxml2.so.2`; symlinking
`libncursesw.so.6` and `libxml2.so.16` into the toolchain's
`usr/lib/swift/linux` is enough to build and test.

## README screenshots

The ones in the main README are taken from these apps on the sandbox's
`showcase` scenario, whose content is made up. After a UI change:

```sh
apps/ios/scripts/readme-shots.sh iphone         # on Linux with x86Sim, about 3 minutes
apps/ios/scripts/readme-shots.sh mac [branch]   # what the branch's last macos run took
```

Both write to `docs/screenshots`. The Mac ones are taken by `ReadmeTests` on
every `macos` run, so nothing has to be pushed only for them. On a Mac,
`scripts/mac-ui-test.sh -only-testing:PiOSMacUITests/ReadmeTests` takes them
into `build/shots`. To show something else, edit
`packages/sandbox/src/scenarios/showcase.ts`; the script and `ReadmeTests`
find rows by its session names.

## What maps to what

| Concern | TypeScript | Swift |
|---|---|---|
| Wire frames | `protocol/src/wire.ts` | `PiOSCore/Wire.swift` |
| Stream assembly | `protocol/src/assembler.ts` | `PiOSCore/Assembler.swift` |
| Single retry owner | `client-core/src/supervisor.ts` | `PiOSCore/Supervisor.swift` |
| Durable outbox | `client-core/src/outbox.ts` | `PiOSCore/Outbox.swift` |
| Cursor + cache | `client-core/src/session-store.ts` | `PiOSCore/SessionStore.swift` |
| Render model | `client-core/src/view.ts` | `PiOSCore/SessionView.swift` |
| Socket | `webSocketTransport` | `PiOS/Platform/WebSocketTransport.swift` |
| Lifecycle | `visibilitychange` | `scenePhase` -> `AppStatePolicy` |
| Online/offline | `online`/`offline` events | `NWPathMonitor` |

One deliberate difference: in the Swift view, persisted entries are never
collapsed into each other, only a live copy onto its entry. Two identical
replies without timestamps (the stub agent writes those) stay two rows.

## Scope

At parity with the PWA: pairing (paste, QR, `pios://`), multiple machines,
the session list (search, paging, unread marks, docked sidebar or drawer),
drafts, streaming chat with markdown, thinking, tool rows, diffs and images,
the outbox, steer and follow-up, `!`/`!!`, `/` and `@` completion, photos
from the library, camera or clipboard, files attached from the Files app,
extension dialogs and presentation, banners, model and
thinking pickers, session commands, rewind, stats, the
git view (changes, commit and amend, history, branches, stashes, fetch, pull,
push), the file browser and editor (etag saves, conflicts, drafts kept on
the device, uploads into a folder, saving a file to the device), the
terminal (SwiftTerm on the daemon's PTY), plan usage, and export
to the share sheet.

Different by necessity:

- **Push notifications** stay with the PWA. Native push needs APNs, which
  needs the daemon to speak it and a paid developer account's entitlement;
  a free SideStore signature cannot carry it.
- **The editor** is a plain monospaced text view: no syntax highlighting or
  line numbers, which CodeMirror gives the PWA.
- **Vim keys** in the Mac's message field are the app's own, in
  `PiOSCore/Vim`. Missing next to the web app's: block selection, moving by
  wrapped row, highlighted matches, `=`, `gq`, `:g`, `:sort` and mappings.
