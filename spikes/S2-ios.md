# S2: install the Apple shell on an iPhone (free Apple account)

Signing is deliberately not set up on the Linux box, so this is done on a Mac with Xcode.
The project is `spikes/s2-apple-shell/`; the same project builds the macOS app too.

## One-time tools

```sh
brew install xcodegen
rustup target add aarch64-apple-ios aarch64-apple-ios-sim aarch64-apple-darwin x86_64-apple-darwin
```

## Steps

1. Build the Rust core and the Swift bindings (writes `gen/` and `lib/`):
   ```sh
   cd spikes/s2-apple-shell && ./build-core.sh
   ```
2. Generate and open the project:
   ```sh
   xcodegen generate && open S2Shell.xcodeproj
   ```
3. In Xcode pick the `S2Shell-iOS` scheme. In the target's Signing & Capabilities set
   Team to your personal team (free account: Xcode > Settings > Accounts > add Apple ID),
   and change the bundle id to something unique, e.g. `dev.<yourname>.s2shell`.
4. Plug in the iPhone, enable Developer Mode (Settings > Privacy & Security > Developer Mode,
   reboot), choose the phone as the run destination, Run.
5. First launch: Settings > General > VPN & Device Management > your Apple ID > Trust.
6. The web pane loads `http://127.0.0.1:5199` and falls back to `https://example.com`.
   On a phone 127.0.0.1 is the phone itself, so you will see the fallback unless you change
   `devURL` in `App/WebPane.swift` to the Mac's LAN or tailnet address.

## What to check

- The 2,000-message transcript scrolls smoothly while the streaming reply grows at the bottom.
  The status line shows `max gap` (largest delay between tokens on the main thread; the
  Rust side emits every 20 ms) and `>50ms` (count of stalled tokens). Toggle Follow to compare
  auto-scroll on and off. The Stream button restarts the reply.
- Session list: with a hardware keyboard (or the iPad/Mac), `j` / `k` move the selection.
- On an iPhone (compact width) the split view collapses to a stack; the three-column
  layout is best judged on an iPad or the Mac app.

Free-account limits: the install expires after 7 days and only 3 apps may be sideloaded at once
(SideStore already uses slots).
