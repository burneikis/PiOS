# Repo map (PiOS as found, for picode)

Written at the start of milestone 1, against `master` at `5bc3880`. Where each
existing piece lives, and how frames travel today.

## Packages

| Path | What it is | Notes for picode |
|---|---|---|
| `packages/protocol` | Zod schemas for everything on the wire: client and server frames (`src/wire.ts`), pi RPC events (`src/events.ts`), transcript entries (`src/messages.ts`), pi RPC commands and responses (`src/commands.ts`), HTTP payloads (`src/http.ts`), the LF-only JSONL framer (`src/jsonl.ts`), the streaming assembler | The one schema. picode's frames are added to `wire.ts`; JSON Schema for Rust is emitted from it |
| `packages/pi-host` | Owns pi sessions. `SubprocessSession` spawns `pi --mode rpc` per session (`src/subprocess.ts`, argv in `buildArgs`); `SessionRegistry` restarts crashes and sleeps idle sessions (`cold`) after 30 min; `SessionIndex` skims `~/.pi/agent/sessions/**.jsonl` into a cached list | Mode flags are added per session through `CreateSessionOptions`; they must survive sleep and wake |
| `packages/server` | The daemon (`pios-server`). `PiosServer` (`src/server.ts`) = HTTP server + `ws` on `/ws`; one `Connection` per socket (`src/connection.ts`) multiplexes sessions; HTTP routes (`src/http-routes.ts`) serve git, files, images, push, pairing; `TerminalHost` owns PTYs (node-pty); `SettleNotifier` sends web push on `agent_settled`; `RelayConnector` dials the Cloudflare relay and proxies to the local port | picode adds: unix socket listener, metadata store, inbox, session create with modes and worktrees, needs-you push |
| `packages/client-core` | Platform-free TS client: supervisor (one retry owner), outbox (durable prompts, `messageId` + `commandId`), session store, terminal client | The web app's core. `picode-core` (Rust) mirrors its rules |
| `packages/relay` | Cloudflare Worker + Durable Object relay; the daemon dials out | Untouched in M1; native clients don't use it yet |
| `packages/sandbox` | Real daemon + stub pi (`packages/pi-host/test/fake-pi.ts`) in a temp dir, scenarios as data, phone screenshots through Chrome | Used for every UI test; never a real agent |
| `apps/web` | React PWA (Vite). Pairing, session list, chat, composer, dialog sheets for extension dialogs, git view, file view, xterm.js terminal, web push | Tier two and the phone path for M1 |
| `apps/ios` | Native iOS app for PiOS (SwiftUI + its own Swift core `PiOSCore`) | Left as is. picode's Apple app is new in `apps/apple` |
| `spikes/` | PiOS's protocol probes and recorded traces | picode spikes go beside them |

## How frames are framed today

- **pi to daemon:** pi's RPC over the child's stdin/stdout, JSONL split on LF
  only (`JsonlFramer`; never `readline`, which also splits on U+2028/9).
- **client to daemon:** one WebSocket at `/ws`, one JSON object per text
  frame. Every client frame has `v` (wire version 2), `type`, `commandId`
  (idempotency key; the daemon dedupes prompts and other non-idempotent
  commands in `CommandLedger`) and usually `sessionId`. The first frame must be
  `hello { deviceToken }`, answered by `welcome`.
- Server frames: `ack`, `error`, `sessions`, `session_state`, `entries`,
  `agent_event` (pi's event verbatim + ring-buffer `seq`), `extension_ui_request`,
  `extension_ui_closed`, `terminal_*` and a few replies. Names are snake_case.
- **HTTP beside the socket:** git (`/git/status|diff|log|branches|stashes`,
  `POST /git/action`), files (`/file`, `/files`, `/dirs`), images, upload, push
  and pairing are plain HTTP routes with `Authorization: Bearer <deviceToken>`.
  The relay forwards both HTTP and the socket to the daemon's loopback port.
- **Auth:** device tokens are minted by pairing (`/pair` with a one-time
  pairing token) and stored hashed in `<dataDir>/auth.json`.

## State on disk

- `~/.pios/` (`PIOS_DATA_DIR`): auth, push subscriptions, relay key, images,
  session index cache. The running PiOS service uses this; picode never does.
- `~/.pi/agent/sessions/<project>/*.jsonl`: pi's own store, shared with the TUI.

## Tests

`pnpm test` = root `tsc --noEmit` + every package's `node --test`. At the start
of M1: protocol 100 (+2 skipped), client-core 89, relay 26, pi-host 76, web 9,
server 170, sandbox 14, all passing.

## The running service

`pios-server.service` runs `node /home/sponge/Code/PiOS/packages/server/src/cli.ts`
straight from the main checkout's sources. picode work therefore happens in a
separate worktree (`~/Code/PiOS-picode`, branch `picode`) so a restart of the
service never picks up picode code.
