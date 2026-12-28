# PiOS

A phone client for the [pi coding agent](https://pi.dev). Run `pi` on your
own machine and drive it from an iPhone (or any browser) as an installable
web app.

PiOS talks to pi's RPC mode, not to a terminal. You get a real chat UI with
drafts, streaming, rendered tool calls, images and dialogs. Sessions keep
running on the machine when the phone sleeps or loses signal, and the app
catches up when it comes back.

<p align="center">
  <img src="docs/screenshots/sessions.png" width="200" alt="Session list">
  <img src="docs/screenshots/chat.png" width="200" alt="Chat with tool calls">
  <img src="docs/screenshots/git.png" width="200" alt="Git changes view">
  <img src="docs/screenshots/files.png" width="200" alt="File browser">
</p>

> **Status:** early. Built for Linux hosts and an iPhone; expect rough edges.
> A native SwiftUI app lives in [apps/ios](apps/ios/README.md), and a desktop
> app in [apps/desktop](apps/desktop/README.md), on the same daemon.

## Features

- **Sessions:** the session list is pi's own session store, so sessions
  started in the TUI show up too. Start, resume, rename and compact sessions,
  and see an unread mark when a turn finishes.
- **Chat:** streaming text and thinking, collapsible tool cards, steer and
  follow-up while the agent works, retry and error banners, and an interrupt
  button.
- **Composer:** slash commands (`/model`, `/thinking`, `/compact`, `/name`,
  `/export`, `/reload`, ...), `@path` file mentions with fuzzy search, and
  images from the camera, the photo library or the clipboard.
- **Status line:** under the composer, or in a pill above it in the native
  apps, in the format of the pi-status footer:
  session cost, context used, and Claude plan usage with when each window
  resets (`$0.229  2.7%/1.0M  5h:63% ↺2h16m 7d:73% ↺2d10h`). Which parts show
  is set in Settings for every device on the machine.
- **Questions:** sessions started from the app can call `ask_user` with up
  to five questions at once. They show as a card in the chat: swipe through
  them one at a time, pick one or several options, type an answer of your
  own in the card, and check them all before sending. The composer stays
  free for steering. A session waiting on you moves to a Needs you group at
  the top of the list, and the push names the first question. When the card
  has scrolled away, a chip above the composer brings it back. Only Full
  sessions have it.
- **Background jobs:** Full sessions can also call `bash_background`, which
  runs a long command (tests, a build, a deploy) on the machine while the
  agent carries on. When it ends, its exit code and last lines come back to
  the session: mid-turn as a steer, otherwise as a new turn, waking the
  session if it had gone idle. The chat shows the running command with its
  latest output and a Stop button, and the session list marks a session with
  a job still going. Jobs stop if pios restarts, and the agent is told.
- **Sub-sessions:** Full sessions can start other sessions to work beside
  them, such as the same change on two platforms, with `session_start`.
  The chat shows a card with what each is doing; a tap opens it, and it can
  be messaged like any session. When one finishes, its last answer comes
  back to the session that started it, as a background job's result does.
  In the list they sit folded under that session. `session_result` checks
  on one or waits for it, and `session_read` reads any session's last
  messages. One level only: a sub-session can't start its own.
- **Artifacts:** Full sessions show you what they make to be looked at, such
  as a plan, a mockup, a chart or a patch, as a card in the chat that opens it
  on any of your devices. Showing the same file again adds a version, the
  newest ten are kept, and each card opens the one it was made for. A web page
  runs with no network, no storage and no way to your login, and a link in it
  asks before it opens. The daemon keeps its copies in `~/.pios/artifacts`,
  and a device can open again what it has opened with the machine away. What a
  task makes comes back to pilot's or the project's chat with its answer.
- **Pilot:** one chat per machine that runs your sessions for you. The
  Sessions / Pilot switch at the top opens it. Ask it what is waiting on
  you, have it start a session in any folder pios knows, or tell it what to
  answer one. Its sessions are ordinary ones, tagged "from pilot", and what
  they finish with or ask comes back into its chat, where a question can be
  answered on the spot. Each session it starts is a task: the Tasks tab
  shows what waits on you, what is moving and what finished this week, and
  work that belongs to no folder gets one of its own. The Todos tab is your
  list, which pilot can read, start on and tick off. It has no other tools,
  so it never edits or runs anything itself. After half an hour of quiet your next message starts it
  over with an empty context. You still see one chat, and it can search and
  read back all of it. The chat shows what was said, not the thinking or the
  look-ups behind it. Reply to any message in it, however old: swipe it to the
  right on a phone, or use the arrow beside it on a computer. Pilot is told
  which message you mean and can read what was said around it.
- **Projects:** a folder with a name, and with a chat, tasks and todos of its
  own. Make one in the Projects tab, or ask pilot to, in a folder you have or
  a new one under `~/pios-projects` (`PIOS_PROJECTS_DIR` moves that). Its chat
  works as pilot's does, for that project alone: it and its tasks see nothing
  of your other projects. What pilot starts in a project's folder is that
  project's task, and its answer goes to the project's chat. Pilot can also
  pass a message on to that chat, and sees how the tasks there stand but not
  what is in them. A task can work in another folder, or on a branch in a git
  worktree, which pios keeps under `~/.pios/worktrees` and uses again.
  Its chat and tasks can keep short notes for each other, in `notes.md` under
  `~/.pios/projects/<id>`.
  Archiving a project hides it and leaves its folder alone.
- **Session modes:** Bare, Normal or Full, picked in one row on the new
  session screen. Bare is just the model, with no AGENTS.md, extensions,
  skills or tools, for a quick question; Normal is your pi setup as usual;
  Full adds pios's own tools such as `ask_user`. New sessions start in
  Normal, or in the mode set under Settings > New sessions, which the
  machine keeps for every paired device.
- **Extension UI:** pi extension dialogs (`select`, `confirm`, `input`,
  `editor`) show up as native sheets.
- **Git:** changes grouped by folder, staging, commit and amend, history,
  branches, stashes, fetch, pull and push, and full-width diffs.
- **Files:** browse and search the project, view or edit files, upload into a
  folder, and save a file to the device. Any file can be attached in the chat.
- **One-shot shell:** run a single command in the session directory and see
  the output stream in.
- **Terminal:** an interactive shell on a PTY in the session directory, with
  a key bar for Ctrl, Esc, Tab and the arrows. The shell lives on the
  machine, so it survives leaving the screen, a dropped connection or a
  reload, and every device sees the same one.
- **Push notifications** when a turn settles, also for turns finished in the
  TUI. They are skipped while you are watching that session.
- **Offline-safe sending:** prompts go through an outbox with idempotent
  delivery, so a flaky connection never sends a message twice.

## How it works

```
 phone (PWA)  <-- HTTPS/WS -->  Cloudflare relay  <-- outbound WS --  pios-server  -->  pi --mode rpc
```

- **`pios-server`** is a daemon on your machine. It runs one `pi --mode rpc`
  process per session, using your existing pi config, credentials and
  sessions. It also serves the web app.
- **The relay** is a small Cloudflare Worker (the free plan is enough). The
  daemon dials out to it, so nothing on your machine has to be reachable from
  the internet, and you need no VPN or port forwarding.
- **The web app** is installed to the home screen. It pairs with the machine
  through a one-time link.

## Security

**The daemon runs arbitrary code as your user.** That is the point of a
coding agent, so treat a paired phone like an SSH key:

- Every route except pairing needs a device token. Tokens are stored hashed.
- Pairing links last 10 minutes and come with a confirmation code. You can
  revoke devices with `pios-server revoke`.
- The daemon binds to `127.0.0.1` by default. Only the machine that holds the
  enrolled key can act as the daemon behind your relay.
- File serving is limited to the session's directory, and to copies of what
  its agent shows you as an artifact. A web page among those runs sealed off:
  it can't load or send anything, or reach the app around it.

There is no approval or permission layer on top of pi. Whatever pi may do,
the phone may ask it to do.

## Quick start

Requirements: Linux with systemd or macOS, Node 22.18+, pnpm, and `pi` on
`PATH` and logged in. To reach it from a phone, also a Cloudflare account for
the relay, or Tailscale.

```sh
pnpm install
# 1. Relay route only: deploy the relay once, see packages/relay/README.md
# 2. Install the daemon as a background service; it asks how to reach it
packages/server/packaging/install.sh
pios-server relay enroll     # relay route only
# 3. Pair a phone: open the printed link in Safari, then Add to Home Screen
pios-server pair             # or pair --local, for an app on this computer
```

The full guide, with configuration, device management and troubleshooting, is
in [docs/setup.md](docs/setup.md).

## Development

```sh
pnpm test                    # typecheck and every package's tests
pnpm sandbox                 # live app + stub agent, prints a URL that pairs itself
pnpm sandbox:shot --tap api  # phone-sized screenshots into .sandbox/shots
pnpm test:browser            # end-to-end in headless Chrome
```

The sandbox runs the real daemon against a stubbed pi, in temp directories
only. It costs no tokens and never touches your real sessions or
repositories. See [packages/sandbox/README.md](packages/sandbox/README.md).

| Path | What |
|---|---|
| `apps/web` | The PWA (React) |
| `apps/ios` | Native SwiftUI app and `PiOSCore`, a Swift port of `client-core` |
| `apps/desktop` | Electron window on the daemon's own web app, with native notifications |
| `packages/server` | `pios-server`: daemon, HTTP/WS routes, auth, git, files, push |
| `packages/pi-host` | Runs and supervises pi sessions over RPC |
| `packages/protocol` | Wire types and JSONL framing shared by every part |
| `packages/client-core` | Platform-free client logic: sync, outbox, reconnect |
| `packages/relay` | The Cloudflare Worker relay |
| `packages/sandbox` | Stub agent, scenarios and screenshot tooling |
| `spikes` | Protocol probes and recorded RPC traces |

The design and its rationale are in [spec.md](spec.md), and the roadmap is in
[plan.md](plan.md).

## License

[MIT](LICENSE), the same as pi.
