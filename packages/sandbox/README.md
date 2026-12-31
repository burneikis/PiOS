# @pios/sandbox

A live PiOS stack with a fake agent, for working on the UI.

The daemon, the protocol, auth and the git routes are the real ones. Only pi
is stubbed, so nothing costs tokens, nothing is non-deterministic, and nothing
touches `~/.pios`, `~/.pi`, or any repository of yours: every byte lands in a
temp directory that is deleted on exit.

## Run it

```
pnpm sandbox                         # scenario "chat" + dev server, prints a URL
pnpm sandbox --scenario git-dirty
pnpm sandbox list                    # what scenarios exist
```

The printed URL pairs the app in one step. HMR works: edit
`apps/web/src/**` and the page updates against the same backend.

## Screenshot it

```
pnpm sandbox:shot                              # every scenario -> .sandbox/shots
pnpm sandbox:shot --scenario chat --tap api    # open a session first
pnpm sandbox:shot --tap api --tap main         # --tap repeats: several taps deep
pnpm sandbox:shot --scenario chat --text       # also print the rendered text
pnpm sandbox:shot --headed                     # watch it happen
```

Shots are taken in a 390x844 phone viewport through Chrome DevTools. Set
`PIOS_CHROME` if your browser is not on `PATH` under a usual name.

## Drive it end to end

```
pnpm test:browser
```

Boots a sandbox, the dev server and headless Chrome, then sends a prompt,
renames and compacts a session, and checks that an open editor survives a
streaming turn. Kept out of `pnpm test` because it needs Chrome and takes a
few seconds; `test/browser.smoke.ts` is the place for more of these.

## Add a scenario

Scenarios are data, in `src/scenarios/`. Declare the end state you need
instead of scripting a conversation to reach it:

```ts
export default scenario("my-bug", {
  description: "What this reproduces",
  sessions: [
    {
      id: "sbx-my-bug",
      name: "api",
      repo: { base: { "src/a.ts": "..." }, modified: { "src/a.ts": "..." } },
      entries: [user("do the thing"), ...tool("t1", "bash", { command: "ls" }, "a\nb")],
    },
  ],
});
```

Sessions are trusted unless a spec sets `trusted: false`; `empty` does, for
the untrusted banner.

For a chat that has to read like a real one, `turns` script what the stub does
with a prompt and what it says, and `sends` prompts sessions once the sandbox
is up, for state no file holds, such as an open question. `showcase`, which the
README's screenshots show, uses both.

Register it in `src/scenarios/index.ts`. Entry builders are in
`src/transcript.ts`; repo fixtures in `src/repo.ts`.

## Drive it from a test

```ts
const sandbox = await startSandbox({ scenario: "git-dirty" });
// sandbox.baseUrl, sandbox.deviceToken, sandbox.server, sandbox.sessions
await sandbox.close();
```

## Talking to the stub agent

The stub echoes prompts and reacts to magic words: `ASK_DIALOG`,
`ASK_QUESTIONS` (three on one card; `ASK_QUESTIONS 1` for one), `SLOW_TOOL`,
`CRASH_NOW`, `CRASH_MIDSTREAM`, `RATE_LIMIT` (retries run out),
`RATE_LIMIT_ONCE` (one retry, then an answer), `TOOL_STORM 12` (a working turn:
twelve steps that each think, call bash and stream its output, for scroll and
render behaviour while tools run), `FILL_COMPOSER some words` (puts them in the
composer, as an extension can), `LONG_THINKING 6 1` (six paragraphs of
thinking, then a wide table and prose, once over),
`SHOW_ARTIFACT plan.md: The plan | mockup.html` (files of the session, each with a title if it has one; `+<id>` ahead of
one adds a version to that artifact). In the pilot chat (scenario
`pilot`): `LIST_SESSIONS`, `PILOT_START pios: flaky test: ASK_QUESTIONS 1`
(folder, name, prompt; `-` for no folder, `pios #2` for todo 2, `@Garden` for
a project, `pios +fix-1` for a worktree), `PILOT_TODOS {"add":["buy milk"]}`
(alone, it shows the list), `PILOT_ANSWER s1: SQLite`, `PILOT_STOP s1`, `PILOT_RECALL some
words` (`PILOT_RECALL #3` for what is around message 3), `PILOT_PROJECTS {"action":"create","name":"Garden"}` and
`PILOT_TELL Garden: water it`. A project's chat takes the same words, but for
the last two. See `packages/pi-host/test/fake-pi.ts`.
