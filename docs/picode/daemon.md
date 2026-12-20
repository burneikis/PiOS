# picode-daemon

Today's PiOS server with picode switched on: the local socket, the metadata
store, inbox states, modes and worktrees. It runs beside an existing
`pios-server` without touching it.

| | pios-server | picode-daemon |
|---|---|---|
| Data | `~/.pios` | `~/.picode` (`PICODE_HOME`) |
| Port | 4111 | 4141 (`PICODE_PORT`) |
| Local socket | none | `~/.picode/run/picode.sock` (dir 0700, socket 0600) |
| Relay | `PIOS_RELAY_URL` | only `PICODE_RELAY_URL`, never inherited |
| pi sessions | `~/.pi/agent/sessions` | the same store |

## Run it

```
ln -s ~/Code/PiOS-picode/packages/server/bin/picode-daemon ~/.local/bin/picode-daemon
picode-daemon                # foreground; Ctrl-C stops it
```

You rarely need to: the desktop apps start it when the socket is missing
(`setsid`, logs to `~/.picode/logs/daemon.log`) and retry for 5 seconds.
`PICODE_DAEMON=/path/to/script` overrides which command they run. Sessions
keep running when the app closes, because the daemon is its own process.

Pairing a phone with this daemon works as with PiOS: `picode-daemon pair`
prints a link (set `PICODE_PUBLIC_URL` for a `tailscale serve` route, or
`PICODE_RELAY_URL` for a second relay; one daemon per relay).

## Optional: a systemd user unit (not installed)

`~/.config/systemd/user/picode-daemon.service`:

```ini
[Unit]
Description=picode daemon (pi sessions, terminals, git for the picode apps)
After=network-online.target

[Service]
Type=simple
ExecStart=%h/.local/bin/picode-daemon serve
Restart=on-failure
RestartSec=2
# Sessions must outlive the app and the login that started them.
KillMode=mixed
TimeoutStopSec=10
Environment=PATH=%h/.pi/agent/bin:/usr/local/bin:/usr/bin
NoNewPrivileges=true

[Install]
WantedBy=default.target
```

Then `systemctl --user daemon-reload && systemctl --user enable --now picode-daemon`.
On macOS the launchd equivalent is a `~/Library/LaunchAgents/dev.picode.daemon.plist`
with `ProgramArguments` = the same `picode-daemon serve` and `KeepAlive` on
failure.

## Files

- `picode.db`: SQLite metadata (origin, mode, unread, archived, panel layout, worktree). No conversation content; deleting it loses unread marks and layouts, nothing else.
- `modes.toml`: the mode presets, written on first start. `{harness}` stands for the picode-harness path.
- `config.toml`: `theme = "minimal"`, `ask_user_timeout_hours = 24`.
- `keymap.toml`, `themes/*.toml`, `hosts.toml`: read by the apps (see core-api.md).
- `worktrees/<repo>/<short-id>`: worktrees picode made, on branch `picode/<short-id>` unless you picked one.
