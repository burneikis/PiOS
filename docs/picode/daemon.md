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

## Use it from a phone, over Tailscale

```
picode-daemon pair           # or press p (Pair a phone) in the desktop app's host list
```

It starts the daemon if needed, publishes its port on the tailnet with
`tailscale serve --bg --http=4141` and prints a `picode://` link and QR code
that work once, for 10 minutes. Scan it with the phone's camera, or paste it
under Add host. From another computer: `picode-core-cli pair LINK`.

- The daemon itself stays on loopback. The route is plain http because the
  clients have no TLS; WireGuard encrypts it, and every route but `/pair` and
  `/health` needs a device token.
- `picode-daemon devices` lists who is paired, `picode-daemon revoke ID` ends
  it, and `tailscale serve --http=4141 off` stops publishing.
- A port tailscale already serves for something else is never taken over.
- The phone needs the daemon running: use the systemd unit below to have it
  up without the desktop app.
- With `PICODE_PUBLIC_URL` or `PICODE_RELAY_URL` set (one daemon per relay),
  `pair` prints that route's https link, for the web app only.

## Triggers: sessions started by other programs

picode has no pollers, webhooks or integrations of its own. A program that
knows about something (a CI poller, a review bot, a cron job) lives in its own
repo and tells picode with one command:

```
echo "Build 7 failed. Find out why." | picode-daemon trigger \
  --source ci --key build-7 --event build-7-failed \
  --cwd ~/Code/app --title "Build 7"
{"sessionId":"...","cwd":"...","created":true,"duplicate":false}
```

- The first event for a `source` and `key` starts a session: Full mode, in a
  new worktree of `--cwd`, unless `--mode` or `--no-worktree` say otherwise.
- Later events for the same pair are follow-ups in that session. They queue
  behind a running turn, wake a sleeping session and unarchive a resolved one.
  If its folder is gone, a new session starts.
- `--event` makes at-least-once delivery safe: an id picode already delivered
  for that source answers `"duplicate": true` and sends nothing. Remembered
  for 90 days, across restarts. Advance your cursor only after exit code 0.
- Exit code 1 means nothing was confirmed: the daemon is down, the folder is
  not a git repository, or pi refused. Retry with the same `--event`.
- The command does not start the daemon; run it as a service (below) if
  events should arrive while no app is open.
- A new worktree branches from the folder's current HEAD, so fetch or check
  out first if the session needs newer code.

`picode-daemon trigger --help` lists every option. The same thing without a
process per event is the `trigger` frame on the local socket: send `hello`,
then `trigger`, one JSON object per line; the answer is `triggered`.

A schedule is a cron line or systemd timer around the same command.

## Sessions that resolve themselves

`auto_resolve` in `config.toml` lists sessions whose finished runs nobody has
to look at. They go straight to Resolved, with no unread mark and no push:

```toml
auto_resolve = ["agent", "trigger:ci"]
```

- `agent`: sessions another session started.
- `trigger`: every session `picode-daemon trigger` started; `trigger:ci` only those with `--source ci`.

A run that fails, a question, and a session marked unread with `u` still wait
for you. The list is read when a run ends, so an edit needs no restart and
changes nothing already in the inbox.

## Agents: sessions started by other sessions

A Full session has an `agent` tool (`packages/picode-harness/agent.ts`) with
the actions `spawn`, `status`, `result`, `send` and `stop`. The harness sends
each as an `agent` frame on the local socket (`src/agents.ts` answers with
`agent_report`). `spawn` and `send` wait for the answer unless `wait` is
false. An answer is the child's last message, 2,000 characters at a time;
`result` with an `offset` reads on. A parent reaches only its own children.

## Panel items: what an agent shows

A Full session's `panel` tool (`packages/picode-harness/panel.ts`) opens a tab
with markdown, a file (`src/a.rs:54` points at a line), an image, a diff or a
page in the browser tab. It gets back only the tab's id. Clients open tabs
with the same `panel` frame, for a file or a tool's output.

The daemon keeps the items (`src/panels.ts`, table `panel_items`), and a
layout only orders them: saving an older layout can't drop a tab, and `panel`
with `close` is the only way to remove one. Clients read a tab's content from
`GET /panel/item?session=&tab=&etag=`, by tab and never by path. A file tab is
saved with `POST` to the same route and the etag it was read with; if the file
changed since, the answer is 409 and nothing is written. Over the local
socket a path may lead anywhere; a paired device stays inside the session's
folder.

## After M1: batched `ask_user` (M1.1, not built yet)

Spec: `reference/ask-user-batch.md`. Nothing below is built; M1's single-question `ask_user` above is what runs today.

- Takes the harness's `ask_user` frame over the local socket, holds it as the session's pending request (`needs_you`, `needsReason: "ask"`), and sends it to clients as `extension_ui_request` with method `picode.ask`.
- Stores the latest `extension_ui_draft` with the request and broadcasts it; drops it when the request resolves.
- Checks an `extension_ui_response` against the request's question ids, then sends `extension_ui_closed` to clients and `ask_user_result` to the harness.
- Answers the harness that it should fall back when no connected client knows `picode.ask`.
- One push per batch: the session title, the first question, and "and N more" when there are more.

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

- `picode.db`: SQLite metadata (origin, mode, trigger source and key, delivered event ids, unread, archived, panel layout, worktree). No conversation content; deleting it loses unread marks and layouts, nothing else.
- `modes.toml`: the mode presets, written on first start. `{harness}` stands for the picode-harness path.
- `config.toml`: `theme = "minimal"`, `ask_user_timeout_hours = 24`, `auto_resolve = []` (see below).
- `keymap.toml`, `themes/*.toml`, `hosts.toml`: read by the apps (see core-api.md).
- `worktrees/<repo>/<short-id>`: worktrees picode made, on branch `picode/<short-id>` unless you picked one.
