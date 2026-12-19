# picode M1 decisions

Defaults taken from the build spec, plus places where the spec met the real
repo and something had to give. One line each on why. Change any of them;
each names where it lives.

## Spec defaults, as built

| Question | Answer used | Where |
|---|---|---|
| Socket path | `~/.picode/run/picode.sock`, dir 0700, socket 0600 | `packages/server/src/unix-socket.ts` |
| Framing on the socket | Newline-delimited JSON, same objects as WebSocket text frames | same |
| Starting the daemon | Client spawns `picode-daemon` detached, logs to `~/.picode/logs/daemon.log`, retries 5 s | `crates/picode-core/src/daemon.rs` |
| systemd / launchd unit | Documented in `docs/picode/daemon.md`, not installed | |
| Schema tool | JSON Schema in `packages/protocol/schema/`, TS via `json-schema-to-typescript`, Rust via `typify`, generated code checked in, `pnpm schema:check` in CI | see "Schema source" below |
| Metadata store | SQLite at `~/.picode/picode.db`, `sessions` table, migrations by `PRAGMA user_version` | `packages/server/src/metadata.ts` |
| Mode presets | `~/.picode/modes.toml` with the spec's values | `packages/server/src/modes.ts` |
| Worktrees | `~/.picode/worktrees/<repo>/<short-id>`, new branch `picode/<short-id>` from HEAD | `packages/server/src/worktrees.ts` |
| `ask_user` timeout | 24 h, `ask_user_timeout_hours` in `~/.picode/config.toml` | `packages/picode-harness` |
| Keymap overrides | `~/.picode/keymap.toml`, sections per context | `crates/picode-core/src/keymap.rs` |
| `Space b` | Added for the browser tab (not in the long design doc) | keymap defaults |
| Theme choice | `theme = "minimal"` in `~/.picode/config.toml`, watched live | `crates/picode-core/src/theme.rs` |
| Vi-mode keys | Alacritty's defaults | terminal vi mode |
| Minimal terminal palette | Low-saturation tints, as in the mockups | themes |
| Remote hosts in native clients | Direct WebSocket over Tailscale only; relay-only hosts show "relay: use the web app for now" | host list |
| Browser on a remote host | One-line note, no proxy | browser tab |
| Renaming packages | Not in M1 | |

## Where the spec met the repo
