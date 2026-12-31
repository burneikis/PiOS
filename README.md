# PiOS

Run the [pi coding agent](https://pi.dev) on your own machine and drive it
from your phone, your Mac or any browser.

PiOS talks to pi's RPC mode, not to a terminal, so you get a real chat with
streaming, rendered tool calls, images and dialogs. Sessions keep running on
the machine when the phone sleeps or loses signal, and the app catches up when
it comes back.

<p align="center">
  <img src="docs/screenshots/iphone-sessions.png" width="200" alt="The session list on an iPhone, with one session waiting on an answer and one running a background job">
  <img src="docs/screenshots/iphone-chat.png" width="200" alt="A chat with tool calls, a table and the status line">
  <img src="docs/screenshots/iphone-question.png" width="200" alt="A question from the agent, answered from a card in the chat">
  <img src="docs/screenshots/iphone-pilot.png" width="200" alt="The pilot chat, reporting on a session it started">
</p>
<p align="center">
  <img src="docs/screenshots/mac-chat.png" width="812" alt="The Mac app: the session list beside a chat with tool calls and a table">
</p>
<p align="center">
  <img src="docs/screenshots/mac-git.png" width="404" alt="The Mac app's git view, with staged and changed files by folder">
  <img src="docs/screenshots/mac-question.png" width="404" alt="A question from the agent in the Mac app">
</p>
<p align="center"><sub>The iPhone and Mac apps, on demo data.</sub></p>

> **Status:** early. The daemon runs on Linux and macOS. Expect rough edges.

## Apps

All of them talk to the same daemon and see the same sessions.

| App | What it is |
|---|---|
| [Web app](apps/web) | Served by the daemon and installed to the home screen. The only one with push notifications. |
| [iPhone and iPad](apps/ios/README.md) | Native SwiftUI, sideloaded: the [latest build](https://github.com/burneikis/PiOS/releases/tag/ios-latest) is an unsigned `.ipa` for SideStore or AltStore. |
| [Mac](apps/ios/README.md#the-mac-app) | The same SwiftUI views with a menu bar and keyboard shortcuts. Notifies while it is running. |
| [Desktop](apps/desktop/README.md) | The web app in an Electron window, for Linux and macOS. Notifies while it is open. |

## Features

### Chat

- **Sessions:** the list is pi's own session store, so sessions started in the
  TUI show up too. Start, resume, rename, compact and export them, or rewind
  to an earlier message. A mark shows what finished while you were away.
- **While it works:** streaming text and thinking, collapsible tool cards,
  steer and follow-up messages, retry and error banners, and a stop button.
- **Composer:** slash commands (`/model`, `/thinking`, `/compact`, ...) and
  your saved prompts, `@path` mentions of files and folders with fuzzy search,
  also outside the project (`@../`, `@~/`, `@/`), and images from the camera, the
  photo library or the clipboard. Vim keys on a computer, off until you turn
  them on in Settings.
- **Status line:** session cost, context used, and Claude plan usage with when
  each window resets. Settings picks the parts, for every device at once.
- **Extension dialogs:** `select`, `confirm`, `input` and `editor` from pi
  extensions show up as sheets.
- **Offline-safe sending:** prompts go through an outbox with idempotent
  delivery, so a flaky connection never sends a message twice.
- **Push notifications** when a turn ends or a session asks something, also
  for turns finished in the TUI. Skipped while you are watching that session.

### Session modes

Picked on the new session screen; the default is under Settings > New sessions.

| Mode | What the agent gets |
|---|---|
| Bare | Just the model: no `AGENTS.md`, extensions, skills or tools |
| Normal | Your pi setup as usual. New sessions start here until you change it |
| Full | Your pi setup and pios's own tools, below |

In a Full session the agent can also:

- **Ask you questions** (`ask_user`): up to five on one card, with options to
  pick or an answer of your own. The session moves to a Needs you group at the
  top of the list until you answer.
- **Run background jobs** (`bash_background`): tests, a build or a deploy run
  on while the agent carries on. The chat shows the latest output and a Stop
  button, and the result comes back to the session, waking it if needed. Jobs
  stop if the daemon restarts, and the agent is told.
- **Start sub-sessions** (`session_start`): other sessions that work beside it
  and report back when they finish. You can open and message them like any
  other. They go one level deep.
- **Show you what it made** (`artifact`): a plan, a mockup, a chart or a patch
  as a card in the chat that opens it on any of your devices. Showing the same
  file again adds a version, and the newest ten are kept in
  `~/.pios/artifacts`. A web page runs with no network, no storage and no way
  to your login, and a link in it asks before it opens. What a task makes
  comes back to pilot's or the project's chat with its answer.

### Pilot and projects

- **Pilot** is one chat per machine that runs your sessions for you. Ask it
  what is waiting on you, have it start a session in any folder pios knows, tell
  it what to answer one, or have it stop one with all it has running. It never edits files or runs commands itself.
- **Tasks** are the sessions it starts. Their results and questions come back
  to its chat, where you can answer on the spot, and the Tasks tab shows what
  waits on you, what is moving and what finished this week.
- **Todos** are your own list, which pilot can read, start on and tick off.
- **One long chat:** after half an hour of quiet, your next message starts
  pilot over with an empty context, but the chat stays whole and pilot can
  search it. Reply to any message in it, however old.
- **Projects** give a folder a name, and a chat, tasks, todos and notes of its
  own, separate from your other projects. Tasks can work on a branch in a git
  worktree, kept under `~/.pios/worktrees`. A project made without a folder
  gets a new one under `~/pios-projects`.

### Code

- **Git:** changes grouped by folder, staging, commit and amend, history,
  branches, stashes, fetch, pull, push and full-width diffs.
- **Files:** browse and search the project, view and edit files, upload into a
  folder, and save a file to the device.
- **Terminal:** an interactive shell in the session's folder, with a key bar
  for Ctrl, Esc, Tab and the arrows. It lives on the machine, so it survives a
  dropped connection, and every device sees the same one.
- **One-shot shell:** start a message with `!` to run a single command and see
  its output in the chat.

## How it works

```
 phone or browser  <-- HTTPS/WS -->  Cloudflare relay  <-- outbound WS --  pios-server  -->  pi --mode rpc
```

- **`pios-server`** is a daemon on your machine. It runs one `pi --mode rpc`
  process per active session, with your existing pi config, credentials and
  sessions, and serves the web app.
- **The relay** is a small Cloudflare Worker you deploy (the free plan is
  enough). The daemon dials out to it, so nothing on your machine has to be
  reachable from the internet.
- **Without a relay**, `tailscale serve` does the same job for devices on your
  tailnet, and apps on the machine itself connect to it directly.

## Security

**The daemon runs arbitrary code as your user.** That is the point of a
coding agent, so treat a paired device like an SSH key:

- Everything that reaches a session, a file or a setting needs a device token.
  Tokens are stored hashed; `pios-server revoke` cancels one.
- Pairing links work once, for 10 minutes.
- The daemon binds to `127.0.0.1` by default, and only the machine that holds
  the enrolled key can act as the daemon behind your relay.
- The relay sees the traffic it forwards in plaintext. It runs in your own
  Cloudflare account; use Tailscale if that is not enough.
- Files are served from a session's own folder, or for a session not started
  yet, from a folder under your home directory.
- A web page an agent shows you runs sealed off: it can't load or send
  anything, or reach the app around it.

There is no approval or permission layer on top of pi. Whatever pi may do,
a paired device may ask it to do.

## Quick start

You need Linux with systemd or macOS, Node 22.18 or newer, pnpm, a C++
toolchain, and `pi` on `PATH` and logged in. To reach it from a phone, also a
Cloudflare account for the relay, or Tailscale.

```sh
pnpm install
# Relay route only: deploy the relay once, see packages/relay/README.md
packages/server/packaging/install.sh   # installs the service; asks how to reach it
pios-server relay enroll               # relay route only
pios-server pair                       # or pair --local, for an app on this computer
```

Open the printed link in Safari and add it to the home screen, or paste it
into one of the native apps.

[docs/setup.md](docs/setup.md) is the full guide: both routes, configuration,
managing devices and troubleshooting.

## Development

```sh
pnpm test                    # typecheck and every package's tests
pnpm test:browser            # the web app end to end, in headless Chrome
pnpm sandbox                 # live app + stub agent, prints a URL that pairs itself
pnpm sandbox:shot --tap api  # phone-sized screenshots into .sandbox/shots
```

The sandbox runs the real daemon against a stubbed pi, in temp directories
only. It costs no tokens and never touches your real sessions or
repositories. See [packages/sandbox/README.md](packages/sandbox/README.md),
and [CONTRIBUTING.md](CONTRIBUTING.md) before opening a PR.

The screenshots above are real captures of the native apps on the sandbox's
`showcase` scenario. To retake them after a UI change, see
[apps/ios/README.md](apps/ios/README.md#readme-screenshots).

| Path | What |
|---|---|
| `apps/web` | The web app (React) |
| `apps/ios` | The iPhone, iPad and Mac apps, and `PiOSCore`, a Swift port of `protocol` and `client-core` |
| `apps/desktop` | The Electron window |
| `packages/server` | `pios-server`: daemon, HTTP/WS routes, auth, git, files, push, pilot |
| `packages/pi-host` | Runs and supervises pi sessions over RPC |
| `packages/harness` | The pi extension that gives Full sessions and pilot their tools |
| `packages/protocol` | Wire types and JSONL framing shared by every part |
| `packages/client-core` | Platform-free client logic: sync, outbox, reconnect |
| `packages/relay` | The Cloudflare Worker relay |
| `packages/sandbox` | Stub agent, scenarios and screenshot tooling |
| `spikes` | Protocol probes and recorded RPC traces |

The design and its rationale are in [spec.md](spec.md), and the roadmap is in
[plan.md](plan.md).

## License

[MIT](LICENSE), the same as pi.
