# picode for Apple (apps/apple): macOS and iOS from one SwiftUI codebase

One XcodeGen project (`project.yml`), two app targets (`picode` for macOS 14, `picode-ios` for
iOS/iPadOS 17) that share `Sources/Shared`. Everything below the screen is `picode-core`
(docs/picode/core-api.md) reached through UniFFI (`crates/picode-ffi`): client and outbox, inbox
model, keymap resolver, themes, terminal grid and vi mode, config watcher. The Swift side draws
and maps platform key events; it never hard-codes a key.

## Layout

| Path | What |
|---|---|
| `crates/picode-ffi` | UniFFI 0.29 wrapper (proc macros, flat records and enums). Has its own `uniffi-bindgen` bin. |
| `apps/apple/build-core.sh` | Builds the Rust static libs for every Apple slice, generates the Swift bindings, lays out `lib/` and `Generated/` (both gitignored). Runs on a Mac and on Linux. |
| `apps/apple/fetch-ghostty.sh` | Downloads the official libghostty-vt XCFramework (1.1.0), checks SHA256SUMS. |
| `apps/apple/project.yml` | XcodeGen spec; the `.xcodeproj` is not committed. |
| `Sources/Shared/AppModel.swift` | Navigation, panes, key dispatch through `KeyResolver`, which-key timer, asks, confirm. |
| `Sources/Shared/HostConn.swift` | One `Client` per host; events hop to the main thread; block cache with tail refetch; `TermSession`. |
| `Sources/Shared/Screens.swift`, `Chat.swift`, `PanelViews.swift`, `UI.swift` | Views: hosts, inbox, chat, composer, ask card, new session, panel (terminal, git, browser), status bar, which-key, keys sheet. |
| `Sources/Shared/Panel.swift`, `Theme.swift` | Panel and git models (git over `Client.http`), `PicodeColors` environment value from the core's theme tokens. |
| `Sources/Mac/MacApp.swift` | App entry, NSEvent local key monitor, clipboard. |
| `Sources/iOS/iOSApp.swift` | App entry, UIKeyCommand layer, clipboard. |
| `patch-xpac.py` | x86sim-only workaround, see below. |

## What the app does

Screens match the Linux app (docs/picode/linux-app.md):

- **Hosts**: "This machine" over `~/.picode/run/picode.sock` on macOS (not listed on iOS), Direct hosts
  over WebSocket from `hosts.toml`, relay hosts show "relay: use the web app for now".
- **Inbox** grouped by state (needs you, done unread, running, idle) with state dots and rings, mode
  badges, the agents line under a parent and indented agents (`a` lists them), relative time. No cursor on the Mac:
  `J K` and `]` `[` open sessions, `r` `x` `u` act on the open one, and up to nine rows show the number
  that opens them (`Space 1`-`9`, `Ctrl-1`-`9`), from the core's `SessionNumbers`.
- **Chat** of picode blocks: user bubbles, assistant paragraphs as `AttributedString` (inline
  markdown), code blocks, one-line tool rows, notices. History comes from `Client.blocks`;
  streaming re-reads only from the first changed index, coalesced to one update per 16 ms.
- **Composer** with pills (folder, branch, mode, locked after the first prompt) and the model.
- **New session**: an empty page and a prompt, with one line for folder, branch and mode. Out of the
  prompt (Escape), `f` opens the folder picker, `b` switches to a new worktree and back, `m` goes
  through the modes.
- **Ask card**: `y n 1-9 i Esc`, Enter submits a multi-select; Submit button; an ask answered elsewhere disappears
  (`UiClosed`).
- **Panel**: terminal (core grid), git tab (lazygit in a terminal on the Mac, as on Linux; on the
  iPhone a touch view over `/git/*`), browser tab (WKWebView, address bar, back, reload, inspector toggle; loads only
  when the host is local, loopback Direct hosts count). Layout persists via `set_panel_layout`.
- **Which-key** popup 300 ms after a pending prefix, **keys sheet** on the second `?` (the first shows hints), status bar with mode badge
  (NORMAL INSERT ASK SPACE TERM VI KEYS), pane, hints, queued count, "N blocks in X ms", host summary.
- **Themes**: `PicodeColors` is an environment value built from the core's theme tokens; config
  changes (watcher, and a re-read whenever the app becomes active) swap it live, terminal included.

### Keys

- macOS: one `NSEvent` local monitor sees every key before the focused view. Cmd shortcuts stay with
  the system. A key the keymap does not claim goes on to the text field (or to the terminal).
- Two sides and two states as on Linux: `Tab` flips chat and panel, `i` types on the side, Escape
  leaves a text box (from `[text]`), and two Escapes within 300 ms leave the terminal or lazygit.
  Confirm keys come from `[confirm]`; nothing in `AppModel` names a key.
- iOS and iPadOS: no key binds and no vim, touch only. The terminal there shows output and takes no
  typing.
- Pairing (`Pairing.swift`): Add host in the host list takes a link from `picode-daemon pair`; a
  `picode://` link opens the same sheet filled in, and never pairs without a tap. `pair_host` in the
  core redeems it and writes `hosts.toml`. Hold a host to forget it.
- Terminal: while typing keys go to `Terminal.encode_key`; `i` takes them again, `v` or
  `Ctrl-Shift-Space` toggles vi mode (copy goes to the system clipboard).

### Terminal renderer

The spec asks for Metal. M1 draws `picode-core`'s `TermSnapshot` with a SwiftUI `Canvas`: background
rects merged per row, text in per-row runs of equal style (split at wide cells so columns stay
aligned), cursor shapes, vi cursor, selection and search highlights, drag to scroll. The grid is
plain data, so a Metal glyph-atlas renderer replaces only `TerminalCanvas`. Not measured for
throughput on a real GPU.

## Build

### An IPA for a phone (here or on a Mac)

```sh
./build-core.sh && xcodegen generate
xcodebuild -project picode.xcodeproj -scheme picode-ios -configuration Release -sdk iphoneos \
  -destination 'generic/platform=iOS' -derivedDataPath .build/device CODE_SIGNING_ALLOWED=NO build
cd .build/device && rm -rf ipa && mkdir -p ipa/Payload && cp -R Build/Products/Release-iphoneos/picode.app ipa/Payload/
cd ipa && zip -qry picode.ipa Payload
```

Unsigned: SideStore or AltStore sign it as they install, or `xtool install picode.ipa` with the phone on USB.

### On a Mac (Xcode 16+, Rust, XcodeGen)

```sh
brew install xcodegen            # once
rustup target add aarch64-apple-darwin x86_64-apple-darwin aarch64-apple-ios aarch64-apple-ios-sim
cd apps/apple
./build-core.sh                  # --mac-only for just the macOS slices
xcodegen generate
open picode.xcodeproj            # scheme picode (macOS) or picode-ios
# or: xcodebuild -project picode.xcodeproj -scheme picode -destination 'platform=macOS' build
```

Signing: the macOS target is ad hoc (`CODE_SIGN_IDENTITY -`), not sandboxed (it talks to the daemon's
unix socket and the daemon runs arbitrary code as the user anyway). For a device, set a team in Xcode.
Launch environment for testing: `PICODE_HOME`, `PICODE_THEME`, `PICODE_TEST_HOST=name|ws://host/ws|token`,
`PICODE_TEST_OPEN=<host id>`, `PICODE_TEST_SELECT=<title substring>`, `PICODE_TEST_NEW=1`,
`PICODE_TEST_PANEL=git|terminal|browser`, `PICODE_TEST_URL`.

### On this Linux machine (x86Sim)

No Apple linker is needed for the Rust libs (static libraries only; always `--lib`, a plain `cargo
build --target` also builds the bindgen bin and fails to link).

```sh
export PATH=$HOME/.config/scripts:$HOME/.local/share/x86sim-dev/bin:$HOME/.local/share/omarchy-apple-dev/xcodegen/current:$PATH
cd apps/apple
./build-core.sh && xcodegen generate
# macOS: compiles and links only (cannot run here)
xcodebuild -project picode.xcodeproj -scheme picode -sdk macosx -derivedDataPath .build/mac CODE_SIGNING_ALLOWED=NO build
# iOS simulator
xcodebuild -project picode.xcodeproj -scheme picode-ios -sdk iphonesimulator -derivedDataPath .build/ios CODE_SIGNING_ALLOWED=NO build
x86sim device create --model "iPad Pro 13-inch (M5)" mine && x86sim aot --device mine sim start && x86sim --phone mine wait home 600
./patch-xpac.py                  # once after build-core.sh, then rebuild: see below
x86sim install mine .build/ios/Build/Products/Debug-iphonesimulator/picode.app
SIMCTL_CHILD_PICODE_TEST_HOST="sandbox|ws://127.0.0.1:4399/ws|<device token>" \
  x86sim --phone mine launch --terminate-running-process dev.picode.ios
x86sim device delete mine --stop
```

Notes: `x86sim launch --env` did not reach the app in this version; the `SIMCTL_CHILD_` prefix does.
`x86sim dev run apps/apple` cannot pick the scheme (two apps), so build with `xcodebuild` as above.
The sandbox daemon: `node_modules/.bin/tsx packages/sandbox/src/cli.ts up --picode --no-web --port 4399`,
pair with the `#pt=` token from its `native` link (`POST /pair`).

**libghostty-vt under x86Sim.** The simulator's arm64 translator aborts on `XPACI`/`XPACD`
("unimplemented instruction dac143fe") which Zig emits in libghostty-vt, so the first terminal in the
app crashed it. `patch-xpac.py` rewrites those instructions to NOP in `lib/ios-sim/libghostty-vt.a`
(the simulator runs without pointer authentication, so they are no-ops). Never apply it to `lib/ios`
or `lib/macos`; real devices and Macs do not need it. `build-core.sh` copies a pristine library
again, so rerun the patch after it.

## Verified here (iPad Pro 13" in x86Sim, sandbox daemon over WebSocket, `docs/picode/screenshots/apple/`)

- Build: macOS target compiles and links (universal arm64 + x86_64, 247 `uniffi_picode_ffi` symbols
  and libghostty-vt in the binary) and iOS target builds, installs and runs. Not run: the macOS app.
- `shell-hosts.png` host list with a Direct host (live running / need-you counts from the daemon).
- `shell-inbox.png` every inbox state (needs you, done unread, running, idle), mode badges.
- `shell-session.png`, `panel-git.png` session with panel; git tab over `Client.http`; key `Space`
  staged a file (confirmed with `git status` in the sandbox repo).
- `shell-ask.png`, `shell-ask-answered.png` ask card in "Sort inbox by what needs me", answered with
  hardware key `1` (UIKeyCommand, keymap context `ask`); the session moved to done-unread.
- `shell-long.png`, `shell-long-top.png` session "Long transcript (2,000 messages)".
- `shell-new.png`, `shell-new-bare.png`, `shell-new-picker.png`, `shell-new-started.png` new-session
  prompt, mode cards switched by `Escape` then `3`, folder picker via `Enter`, a Plain session
  created end to end (row appears, echo reply streams in).
- `panel-terminal.png` PTY on the daemon, keys typed on the (simulated) hardware keyboard, output drawn
  from the core grid (needs the XPAC patch above).
- `panel-browser.png` WKWebView with address bar on a loopback Direct host.
- `shell-nord.png` theme nord applied from a config.toml edit; `shell-whichkey.png` which-key popup
  (300 ms after `Space`).

### Opening the 2,000-message session

2,000 messages are 2,760 blocks. In the simulator (translated x86, software GPU, so ratios matter more
than absolutes):

- `Client.blocks` for the session, marshalled into Swift: 40 ms (first open, status bar shows it),
  0 to 2 ms for small sessions. Re-reads after that are tail-only during streaming.
- `gg` (jump from the bottom to the first block) until "Step 1" is on screen: about 1.5 s including two
  `x86sim key` round trips. `LazyVStack` renders only what is visible.
- Not established: frame rate, hitches while scrolling through all 2,000 messages, memory (the app sat at
  125 to 135 MB after launch). x86Sim cannot scroll a lazy list sustainably (same finding as S2), and
  none of this says anything about a real device.

## Not verified here

- Running the macOS app at all: window, NSEvent key monitor, focus behaviour with text fields,
  vi-style keys while a field has focus.
- The unix socket on macOS (`~/.picode/run/picode.sock`, "This machine"), including starting the daemon.
- The Metal terminal (not written; Canvas is what exists), and terminal throughput on real hardware.
- The config file watcher on Apple platforms (FSEvents does not report under x86Sim; the
  active-scene re-read did and is what the nord screenshot shows).
- iPhone-sized layout: pairing, the inbox, answering an ask and sending a prompt ran on a simulated
  iPhone 17 Pro; the panel tabs and new session did not.
- Scanning the QR code with a real camera; the link was opened with `x86sim openurl`.
- Git commit entry, discard/push confirms, multi-select asks, relay hosts: wired, not screenshotted.
- Release signing, device install (left to Alex, spikes/S2-ios.md has the free-account route).

## How Alex runs it

1. On the Mac: `./build-core.sh && xcodegen generate`, open `picode.xcodeproj`, run scheme `picode`.
   With the daemon running (`picode` CLI), "This machine" connects over the unix socket; add Direct
   hosts to `~/.picode/hosts.toml` as for the Linux app.
2. iPhone/iPad: pick `picode-ios`, select the device, set a signing team, run. Run `picode-daemon pair`
   on the machine and scan the QR code with the camera, or paste its link under Add host. A hardware keyboard gives the full keymap; touch works for everything visible
   (rows, cards, tabs, options).
3. Local phone-and-daemon check without a device: the x86Sim recipe above.

## After M1: batched `ask_user` (M1.1, not built yet)

Spec: `reference/ask-user-batch.md`. Nothing below is built; M1's single-question `ask_user` above is what runs today.

- **Ask card** on macOS as on Linux (step row, Other in place, note, Skip, Review, Submit), keys from core.
- **On iPhone** one question per screen titled "pi is asking": a segment row, large question, full-width option rows, Other with a Back / Next bar above the keyboard, Back and Next buttons with "Skip this question", and a "Check your answers" review screen.
- Drafts sync as they change, so an answer started on the phone can be finished on the desktop.
- Boards: `iphone-Phone.dc.html` with `screen=batch` and `askStep` q1, other, review. The web app (`apps/web`) needs the same screen for the phone path.
