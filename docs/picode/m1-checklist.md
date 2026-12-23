# M1 checklist: your evening test

Goal: a full evening of personal dev work in picode on Linux (and macOS)
without the pi TUI or a separate terminal, and at least one `ask_user`
answered from the phone.

## 0. Set up once (5 minutes)

```
cd <checkout>                              # on branch picode
# Arch:   sudo pacman -S webkitgtk-6.0 gtksourceview5     # then drop ~/.wk6 and its env file
# Ubuntu: sudo apt install libgtk-4-dev libwebkitgtk-6.0-dev libgtksourceview-5-dev libepoxy-dev
pnpm install
cargo build --release -p picode-linux      # binary: target/release/picode
ln -s "$PWD/packages/server/bin/picode-daemon" ~/.local/bin/picode-daemon
ln -s "$PWD/target/release/picode" ~/.local/bin/picode
pnpm build:web                             # only for the phone: the app the daemon serves
```

Build libghostty-vt into `~/.local/opt/ghostty-vt` before the cargo build
(`crates/ghostty-vt-sys/README.md`). On Arch without `webkitgtk-6.0`,
`source ~/.wk6/env.sh` before building or running (it uses a local copy with
WebKit's sandbox off).

Try it on the stub first (no tokens, temp dirs): `pnpm picode:sandbox` prints
`picode --home <dir>`; run that.

## 1. The evening (real pi, your setup)

Run `picode`. Tick each as you go; the number is the spec's acceptance item.

- [x] 1 Host list shows "This machine" with need-you and running counts; Enter opens it, Space h comes back.
- [x] 2 Your recent pi TUI sessions are in the inbox as resolved; start something in the TUI and watch it appear within a second.
- [ ] 2 J/K open the next session, Space 1-9 (Ctrl-1-9 from anywhere) the numbered one, ] / [ the next needing you, r (resolve), x (archive), u (unread) on the open one; a session that leaves doesn't hand its number to another for 5 s.
- [ ] 4 Space n, type a task, Enter: it starts in the folder you came from. Escape then f, b, m change folder, branch and mode; i types again.
- [x] 4 Another session on a different branch: it lands in `~/.picode/worktrees/<repo>/...`, your checkout untouched (`git -C <repo> status`).
- [ ] 4 A Bare question (3): no tools, gone from the inbox after a daemon restart.
- [ ] 3 Streaming reply, tool calls one line each (Enter expands); Esc during a run asks, then aborts.
- [ ] 3 Open your longest session: under a second, smooth on Ctrl-d / G / gg.
- [x] 5 Ask a Full session to "use ask_user to ask me which approach to take": the card appears, the row goes to Needs you; answer with 1-9, y/n or i.
- [ ] 6 Tab to the panel and back; H/L switch tabs without typing into them, Ctrl-Tab from inside the terminal or page too; Space z maximizes; quit and restart picode: tabs and the active tab come back.
- [ ] 7 Space t: shell in the session's folder or worktree. Run vim and lazygit. v or Ctrl-Shift-Space for vi mode: hjkl w b e 0 ^ $ gg G H M L Ctrl-u/d, / ? n N, v V Ctrl-v Alt-v, y (paste it somewhere), leave and land at the bottom. Esc Esc (within 300 ms) gives keys back, also from zsh's insert mode; then j k Ctrl-d Ctrl-u scroll and `i` types again.
- [x] 7 Close picode with a command running in the terminal; reopen: still running.
- [ ] 8 Space g: lazygit in the session's folder, by key and mouse; Esc Esc then Tab back to the chat, Ctrl-Shift-j/k to another session from inside it, q closes the tab.
- [ ] 9 Space b: start a dev server in the terminal, load `localhost:<port>`, devtools button; Esc Esc leaves the page, o types in the address bar and Escape leaves it.
- [x] 10 Space then wait: which-key after 300 ms. `?` lists every bind. Add `"Space x" = "session.new"` under `[global]` in `~/.picode/keymap.toml`, restart, use it.
- [x] 11 `theme = "nord"` then `"tokyo-storm"` in `~/.picode/config.toml` while picode runs: window, terminal and diff change live. A `~/.picode/themes/mine.toml` with `inherits = "nord"` and one token works.
- [ ] 12 Send a prompt, kill the daemon (`pkill -f picode-daemon.ts` is fine here, it's yours), send another: picode shows offline, then reconnects (it restarts the daemon) and both prompts arrive once.

## 2. The phone

The phone uses the web app of whichever daemon it's paired with. Your phone is
paired with pios-server, which doesn't know picode's sessions' modes but runs
the same pi store, so asks raised by pi reach it either way. For the full
path (needs-you push with the question) pair it with picode-daemon:

```
PICODE_PUBLIC_URL=https://<host>.<tailnet>.ts.net:8443 picode-daemon pair
tailscale serve --bg --https=8443 4141
```

- [ ] 5 Leave a Full session waiting on ask_user, lock the phone: a push arrives with the session title and the question.
- [ ] 5 Tap it: the web app opens on the session with the question as a sheet. Answer it there; the desktop card closes by itself.

## Where things are

- What's built and how: `docs/picode/` (repo-map, decisions, core-api, linux-app, apple-app, daemon).
- Screenshots of every step above on the stub: `docs/picode/screenshots/{linux,apple,phone}`.
- Mockups to compare against: `docs/picode/mockups/`.
