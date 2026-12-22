# AGENTS.md

iOS/PWA client for the `pi` coding agent over its RPC mode.

- `spec.md` - design, rationale, open questions. Source of truth for *why*.
- `plan.md` - phased implementation order. Source of truth for *next*.

Do not duplicate either file here.

## Commands

```
pnpm install
pnpm test
pnpm -F <pkg> dev
pnpm sandbox                  # live app + fake agent, prints a URL that pairs itself
pnpm sandbox:shot --tap api   # phone-sized screenshots into .sandbox/shots
swift test --package-path apps/ios/PiOSCore   # Swift core of the iOS app
```

UI work goes through the sandbox (`packages/sandbox/README.md`): real daemon,
stubbed pi, scenarios as data, temp dirs only. Never test the UI against a
real agent or a real repository.

## Invariants

These are expensive to get wrong; everything else is negotiable.

- **LF-only JSONL framing.** Never `readline` on the RPC stream: it splits on
  U+2028/U+2029, which are legal inside JSON strings.
- **`agent_settled`, not `agent_end`.** `agent_end` can be followed by retry,
  compaction, or queued continuations.
- **Entry id is the cursor.** Resync is `get_entries --since <id>`; compare
  `leafId` to detect a moved branch. Never infer state from cached data.
- **One retry owner.** UI code never opens sockets, transports, or retry loops.
- **Prompts go through the outbox.** Never write to a live socket from the UI.
  Every queued entry carries `messageId` + `commandId` for idempotent delivery.
- **`streamingBehavior` is mandatory** on `prompt` while the agent streams.
- **Persisted structures are versioned** with a migration path.
- **The daemon runs arbitrary code as the user.** Auth on every route, path
  containment on file serving, tokens hashed at rest.

## picode (branch `picode`)

PiOS growing into a desktop app: a GTK4 client (`apps/linux`) and a SwiftUI
client (`apps/apple`) over a shared Rust core (`crates/picode-core`), served by
the same daemon with picode switched on (`picode-daemon`).

Read in this order:

1. `docs/picode/status.md` - what works, what is unverified. Source of truth for *next*.
2. `docs/picode/decisions.md` - defaults taken and where the spec met the repo. Add to it when you decide something.
3. `docs/picode/reference/spec.md` - the M1 contract; `picode-spec-design-doc.md` beside it has the reasons and what comes after M1. `ask-user-batch.md` beside it is the next milestone (M1.1, batched `ask_user`): don't build it until M1 is merged.
4. `docs/picode/core-api.md`, `linux-app.md`, `apple-app.md` - module contracts. Keep in step with the code.

```
pnpm picode:sandbox           # daemon + stub pi in every inbox state; prints `picode --home <dir>`
cargo run -p picode-linux -- --home <dir>
cargo test --workspace        # needs libghostty-vt (crates/ghostty-vt-sys/README.md) and GTK4
pnpm schema                   # after changing frames in packages/protocol/src: regenerates TS and Rust
```

- No WebKitGTK 6? `cargo build -p picode-linux --no-default-features` drops only the browser tab.
- Screenshot GUI changes in a private compositor, never the user's desktop: `eval "$(scripts/gui-test/headless-sway start NAME)"`, drive with `wtype`, capture with `grim`, then `stop NAME`. Compare with `docs/picode/mockups/`.
- No key is hard-coded in a client: binds and actions live in `picode-core`.
- `picode-daemon` uses `~/.picode` and port 4141. Never point tests at it, `~/.pios` or `~/.pi`.

## Non-goals

No pi reimplementation, no permission/approval layer, no network management.

## Conventions

- TypeScript, pnpm workspace. Shared logic is platform-free so web and native
  reuse it unchanged.
- Protocol changes ship with a fixture-replay test.
- The web UI composes the primitives in `apps/web/src/components/ui.tsx` and
  the `.line`/`.scroll-y`/`.list-row` CSS utilities; no ad-hoc row, card, or
  scroll-container styling.
- Comments are short and explain *why*. No restating the code, no changelogs,
  no section numbers, no references to `spec.md` or `plan.md` from source.
  Code must read standalone; docs move, code stays.
- No git write actions unless asked.
- Before opening a PR, follow `CONTRIBUTING.md` (checks to run, PR format,
  screenshots for UI changes).
