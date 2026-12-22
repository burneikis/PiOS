# M1 status

Where each acceptance item stands, and what verified it. "Stub" means the
sandbox daemon with the stub pi (`pnpm picode:sandbox`); "real pi" means
`pi --mode rpc` itself with a fake model server and a throwaway agent dir.

## Steps

| Step | State | Evidence |
|---|---|---|
| 0 Orient | done | `repo-map.md`; existing tests green on `picode` |
| 1 Spikes | S1 focus pass / frame budget fail at extreme speeds (continued on GTK4, see RESULTS); S2 builds, iOS runs; S3 pass | `spikes/RESULTS.md` |
| 2 Schema | done | Zod -> JSON Schema -> TS + Rust, `pnpm schema:check`, fixture replay in TS and Rust |
| 3 Daemon | done | `packages/server/test/picode*.test.ts`: 17 integration tests over the real socket, 7 unit tests |
| 4 Harness | done | `packages/picode-harness/test` (real pi: Full blocks until another client answers; Plain has no tool) |
| 5 picode-core | done | 112 picode-core tests (61 unit, 12 client integration, 39 terminal) incl. outbox replay after SIGKILL of the daemon; `picode-core-cli` |
| 6 GTK4 app | done, verified on the stub in headless sway | `screenshots/linux` (58) |
| 7 SwiftUI app | done; iOS target verified in an x86sim iPad; macOS target compiles and links only | `screenshots/apple` (16), `apple-app.md` |
| 8 Phone + dogfood | web app shows the ask (question now wraps); push on needs-you tested at the daemon | `screenshots/phone/ask-sheet.png`, `m1-checklist.md` |

## The twelve checks

| # | Linux (GTK4) | Apple |
|---|---|---|
| 1 Host list | yes: `shell-hosts`, offline host `shell-offline` | yes (iPad): `shell-hosts` |
| 2 Inbox | yes: `shell-inbox`, live upserts, j/k ] [ Enter r u (`shell-resolve`, `shell-unread`); TUI sessions within 1 s (daemon test) | yes: `shell-inbox` |
| 3 Chat | yes: streaming `shell-stream1/2`, abort confirm `shell-abort-confirm`; 2,000 messages open in ~295 ms to last paint (debug build, software GL) | yes: `shell-long`, 40 ms fetch; smoothness not judgeable in the simulator |
| 4 New session | yes: `shell-new*`, worktree `shell-new-worktree`; argv per mode checked by daemon tests | yes: `shell-new*` |
| 5 Ask user | yes: `shell-ask`, `shell-ask-answered`, dialog `shell-dialog`; cross-client close in daemon and core tests | yes: `shell-ask`, `shell-ask-answered` |
| 6 Panel layout | yes: `panel-maximized`, `panel-layout-restored-after-restart` | written; layout restore not screenshotted |
| 7 Terminal | yes: libghostty-vt in GtkGLArea, vim/lazygit `panel-terminal-*`, vi mode `panel-terminal-vi-copy` | Canvas renderer over libghostty-vt (not Metal yet): `panel-terminal` |
| 8 Git | yes: lazygit in a terminal of its own (`panel-git-*` show the tab it replaced) | yes: `panel-git` (stage verified with git) |
| 9 Browser | yes: `panel-browser`, Ctrl-h out of the page `panel-browser-ctrl-h-back-to-chat`; S1: 50/50 focus returns | WKWebView: `panel-browser` |
| 10 Keys | yes: all from picode-core; which-key `shell-whichkey`; override `shell-keymap-override` | yes: `shell-whichkey` (UIKeyCommand on iOS) |
| 11 Themes | yes: `shell-nord`, `shell-tokyo`, `shell-user-theme`, live from config.toml | nord applied (`shell-nord`); the file watcher didn't fire under x86sim |
| 12 Resilience | yes: `shell-offline-queued`, `shell-reconnected`; core test kills the daemon | same core; not exercised on the iPad |

## Not verified here, and why

- **On your real desktop**: every Linux run was in a private headless sway
  with Mesa software GL (the NVIDIA EGL vendor fails headless). The terminal's
  GLArea on your NVIDIA session, and frame times, need a run on your display.
- **The macOS app running**: there's no Mac here (the MacBook was offline).
  It compiles and links as a universal binary; the unix socket path, NSEvent
  key monitor and window behaviour are untested.
- **Metal terminal**: the Apple app draws the grid with a SwiftUI Canvas.
- **A real phone push**: tested at the daemon (the push is composed and sent
  to the push store), not delivered to your iPhone.
- **An evening on real pi**: only the harness test ran real pi; the UI was
  always on the stub, as the repo rules require.

## After M1

| Milestone | State | Spec |
|---|---|---|
| M1.1 batched `ask_user` | not started; waits for M1 to merge | `reference/ask-user-batch.md`, checks in `m1.1-checklist.md` |
