/**
 * A stub that speaks pi's RPC protocol.
 *
 * The contract tests need a subprocess that streams deltas, persists entries,
 * rejects unknown cursors, and can be told to die on demand. Using real pi
 * would make them slow, non-deterministic, and dependent on an API key.
 *
 * Behaviour is pinned to what the Phase 0 traces actually showed.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { typedText } from "@pios/protocol";
import { JsonlFramer, encodeJsonl } from "@pios/protocol/jsonl";
import { runFakeBash } from "./fake-bash.ts";
import { readStubSession, writeStubSession, type StubEntry } from "./fake-session-file.ts";

const argv = process.argv.slice(2);
const arg = (name: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
};

// `--session <path>` binds to an exact file, `--session-id` looks one up.
const sessionPath = arg("--session");
const sessionDir = arg("--session-dir") ?? ".";
const requestedId = sessionPath
  ? sessionPath.split("/").pop()!.replace(/\.jsonl$/, "")
  : arg("--session-id") ?? "fake";
const trusted = argv.includes("--approve");
// Mimics pi whose runtime dispose never settles: SIGTERM and EOF are ignored.
const hangOnExit = argv.includes("--hang-on-exit");
mkdirSync(sessionDir, { recursive: true });
const statePath = sessionPath ?? `${sessionDir}/${requestedId}.jsonl`;
const stored = existsSync(statePath) ? readStubSession(statePath) : null;
// As pi: a path with nothing at it names the file, not the session.
const sessionId = stored?.header?.id ?? (sessionPath ? randomUUID() : requestedId);
// So tests can assert how the host launched pi, including on a relaunch.
appendFileSync(`${sessionDir}/argv.log`, `${argv.join(" ")}\n`);

type Entry = StubEntry;

let entries: Entry[] = stored?.entries ?? [];
const header = { id: sessionId, cwd: stored?.header?.cwd ?? process.cwd() };

let counter = entries.length;
let streaming = false;
let aborted = false;
let bashAborted = false;

const write = (value: unknown) => process.stdout.write(encodeJsonl(value));
const persist = () => writeStubSession(statePath, header, entries);
const leafId = () => entries.at(-1)?.id ?? null;

function addEntry(message: unknown): Entry {
  const entry: Entry = {
    id: `${sessionId.slice(0, 4)}-${++counter}`,
    parentId: leafId(),
    type: "message",
    timestamp: new Date().toISOString(),
    message,
  };
  entries.push(entry);
  persist();
  return entry;
}

/** Like pi, on disk only once there is a conversation to keep. */
function addModelEntry(entry: Record<string, unknown> & { type: string }): void {
  entries.push({ id: `${sessionId.slice(0, 4)}-${++counter}`, parentId: leafId(), timestamp: new Date().toISOString(), ...entry });
  if (entries.some((e) => e.type === "message")) persist();
}

/** Uncompressible, so the base64 is as heavy as a real screenshot's. */
function noisyPngBase64(width: number, height: number, seed: number): string {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let state = seed * 2654435761;
  for (let i = 0; i < raw.length; i++) {
    if (i % (width * 3 + 1) === 0) continue;
    state = (state * 1103515245 + 12345) >>> 0;
    raw[i] = state >>> 24;
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** How long the `SLOW_TOOL` fixture pretends to work, once approved. */
const TOOL_WORK_MS = 120;
/** Long enough to see the banner in the sandbox. */
const COMPACT_MS = 800;

// Mirrors pi: a dialog blocks the turn until the host answers by id, and no
// timer is armed unless the extension asked for one.
let answerDialog: ((response: Record<string, unknown>) => void) | null = null;
function askDialog(id: string): Promise<Record<string, unknown>> {
  write({ type: "extension_ui_request", id, method: "confirm", title: "Apply edit?" });
  return new Promise((resolve) => {
    answerDialog = resolve;
  });
}

/** What `ask_user` sends: a choice that names its own, long deadline. */
function askQuestion(id: string): Promise<Record<string, unknown>> {
  write({
    type: "extension_ui_request",
    id,
    method: "select",
    title: "Which database should the cache use?",
    options: ["Redis", "SQLite", "Other (type an answer)"],
    timeout: 24 * 3_600_000,
  });
  return new Promise((resolve) => {
    answerDialog = resolve;
  });
}

/** Several questions at once, as pios's ask_user sends them, or the first `count`. */
function askQuestions(id: string, count = 3): Promise<Record<string, unknown>> {
  const questions = [
    { question: "Which store should the cache use?", options: ["Redis", "SQLite", "Postgres"] },
    { question: "Which platforms should the build cover?", options: ["macOS", "Linux", "Windows", "iOS", "Android"], multi: true },
    { question: "Anything I should know about the API keys?" },
  ].slice(0, count);
  write({
    type: "extension_ui_request",
    id,
    method: "input",
    title: questions.map((q, i) => `${i + 1}. ${q.question}`).join("\n"),
    placeholder: `pios-questions:${JSON.stringify({ questions })}`,
    timeout: 24 * 3_600_000,
  });
  return new Promise((resolve) => {
    answerDialog = resolve;
  });
}

/** Pinned to a recorded trace of pi against an endpoint that only answers 429. */
const RATE_LIMIT_ERROR = '429: {"message":"Rate limit reached for requests","type":"rate_limit"}';
const RETRY_MAX = 2;
/** Long enough to see the banner in the sandbox, short enough for a test. */
const RETRY_DELAY_MS = 1500;

let cancelRetry: (() => void) | null = null;
function retryWait(): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cancelRetry = null;
      resolve(true);
    }, RETRY_DELAY_MS);
    cancelRetry = () => {
      clearTimeout(timer);
      cancelRetry = null;
      resolve(false);
    };
  });
}

/**
 * Fails `failures` attempts the way pi does: each one is persisted, ends its
 * own `agent_end`, and is retried after `auto_retry_start`. Resolves true when
 * an attempt is left to succeed.
 */
async function rateLimited(failures: number): Promise<boolean> {
  for (let attempt = 1; attempt <= failures; attempt++) {
    const failed = {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: RATE_LIMIT_ERROR,
      timestamp: Date.now(),
    };
    write({ type: "message_start", message: failed });
    write({ type: "message_end", message: failed });
    addEntry(failed);
    write({ type: "turn_end", message: failed, toolResults: [] });
    const willRetry = attempt <= RETRY_MAX;
    write({ type: "agent_end", messages: [failed], willRetry });
    if (!willRetry) {
      write({ type: "auto_retry_end", success: false, attempt: RETRY_MAX, finalError: RATE_LIMIT_ERROR });
      return false;
    }
    write({
      type: "auto_retry_start",
      attempt,
      maxAttempts: RETRY_MAX,
      delayMs: RETRY_DELAY_MS,
      errorMessage: RATE_LIMIT_ERROR,
    });
    if (!(await retryWait())) {
      write({ type: "auto_retry_end", success: false, attempt, finalError: "Retry cancelled" });
      return false;
    }
    write({ type: "agent_start" });
    write({ type: "turn_start" });
  }
  return true;
}

/** Prompts with an answer of their own, from a file the sandbox writes: `{ prompt, acts?, says }[]`. */
const turns: { prompt: string; acts?: string; says: string }[] = process.env.FAKE_PI_TURNS
  ? JSON.parse(readFileSync(process.env.FAKE_PI_TURNS, "utf8"))
  : [];

async function runTurn(text: string) {
  streaming = true;
  aborted = false;
  const user = { role: "user", content: text, timestamp: Date.now() };
  addEntry(user);
  write({ type: "agent_start" });
  write({ type: "turn_start" });
  write({ type: "message_start", message: user });
  write({ type: "message_end", message: user });
  // A reply is acted on by its own words, not by what it quotes.
  text = typedText(text);
  const scripted = turns.find((turn) => turn.prompt === text);
  if (scripted) text = scripted.acts ?? "";

  // The words meant for the sub-sessions are not this session's own asks.
  const asks = /^(SUBSESSIONS|PILOT_START) /.test(text) || text.startsWith("<pios-") ? "" : text;

  if (text.includes("SHOW_STATUS")) {
    // Extensions share pi's stdout and ring the terminal bell without a
    // newline, so a stray control byte rides along with the next record.
    process.stdout.write("\x07");
    write({
      type: "extension_ui_request",
      id: `${sessionId}-status`,
      method: "setStatus",
      statusKey: "nolo",
      statusText: "YOLO",
    });
    write({ type: "extension_ui_request", id: `${sessionId}-note`, method: "notify", message: "heads up" });
  }

  const filled = /FILL_COMPOSER (.+)/.exec(text)?.[1];
  if (filled) write({ type: "extension_ui_request", id: randomUUID(), method: "set_editor_text", text: filled });

  // Mirrors pi's ordering exactly: the call is announced, *then* permission is
  // asked for, and only then does any work happen.
  if (text.includes("SLOW_TOOL")) {
    const toolCallId = `${sessionId}-call`;
    write({ type: "tool_execution_start", toolCallId, toolName: "bash", args: { command: "sleep" } });
    await askDialog(`${sessionId}-tool-dialog`);
    await sleep(TOOL_WORK_MS);
    write({
      type: "tool_execution_end",
      toolCallId,
      toolName: "bash",
      result: { content: [{ type: "text", text: "hello" }] },
      isError: false,
    });
  }

  // A turn that reads screenshots: each result carries a megabyte of image,
  // the weight a replay to a client opening the session mid-turn has to carry.
  if (text.includes("IMAGE_TOOLS")) {
    for (let n = 0; n < 6; n++) {
      const toolCallId = `${sessionId}-img-${Date.now()}-${n}`;
      const call = { type: "toolCall", id: toolCallId, name: "read", arguments: { path: `/tmp/shot${n}.png` } };
      const stamp = Date.now();
      const assistant = { role: "assistant", content: [call], stopReason: "toolUse", timestamp: stamp };
      write({ type: "message_start", message: { role: "assistant", content: [], timestamp: stamp } });
      write({ type: "message_end", message: assistant });
      addEntry(assistant);
      write({ type: "tool_execution_start", toolCallId, toolName: "read", args: call.arguments });
      await sleep(150);
      const content = [
        { type: "text", text: "Read image file [image/png]" },
        { type: "image", mimeType: "image/png", data: noisyPngBase64(800, 450, n + 1) },
      ];
      write({ type: "tool_execution_end", toolCallId, toolName: "read", result: { content }, isError: false });
      const result = { role: "toolResult", toolCallId, toolName: "read", content, isError: false };
      write({ type: "message_start", message: result });
      write({ type: "message_end", message: result });
      addEntry(result);
    }
  }

  if (text.includes("LONG_THINKING")) {
    const [, paragraphs, replies] = /LONG_THINKING\s+(\d+)(?:\s+(\d+))?/.exec(text) ?? [];
    await longThinking(Number(paragraphs ?? 8), Number(replies ?? 1));
  }
  if (asks.includes("TOOL_STORM")) await toolStorm(Number(/TOOL_STORM\s+(\d+)/.exec(asks)?.[1] ?? 6));
  if (text.startsWith("BACKGROUND ")) await backgroundJob(text.slice("BACKGROUND ".length));
  // "SUBSESSIONS a: do this | b: do that" starts one session per part.
  if (text.startsWith("SUBSESSIONS ")) await subSessions(text.slice("SUBSESSIONS ".length));
  // Pilot's tools: "LIST_SESSIONS", "PILOT_START pios: name: prompt" ("-" for
  // no folder; "pios #2" for todo 2, "@Garden" for a project's, "+fix-1" for
  // a worktree on a branch), "PILOT_ANSWER s1: Yes", "PILOT_STOP s1", 'PILOT_TODOS
  // {"add":["buy milk"]}', 'PILOT_PROJECTS {"action":"create","name":"Garden"}'
  // and "PILOT_TELL Garden: water it".
  if (text.startsWith("LIST_SESSIONS")) {
    await daemonTool("sessions_list", { show: true }, "list", {}, (body) => ({
      text: `${body.sessions.length} sessions.`,
      details: { sessions: body.sessions },
    }));
  }
  if (text.startsWith("PILOT_START ")) {
    const [where, name, ...rest] = text.slice("PILOT_START ".length).split(":").map((part) => part.trim());
    const words = where!.split(/\s+/);
    const marked = (mark: string) => words.find((word) => word.startsWith(mark))?.slice(1);
    const folder = words.find((word) => word && !/^[-#@+]/.test(word));
    const [todo, project, worktree] = [marked("#"), marked("@"), marked("+")];
    const args = {
      ...(project ? { project } : {}),
      ...(folder ? { folder } : {}),
      ...(worktree ? { worktree } : {}),
      name,
      prompt: rest.join(": "),
      ...(todo ? { todo: Number(todo) } : {}),
    };
    const { folder: cwd, ...asked } = args;
    await daemonTool("session_start", args, "start", { cwd, ...asked }, ({ session }) => ({
      text: `Started session ${session.handle} ("${session.name}") in ${session.cwd}.`,
      details: { sessionId: session.sessionId, handle: session.handle, name: session.name },
    }));
  }
  if (text.startsWith("PILOT_TODOS")) {
    const { show, ...change } = JSON.parse(text.slice("PILOT_TODOS".length).trim() || '{"show":true}');
    await daemonTool("todos", { ...change, show }, "todos", change, (body) => ({
      text: `${body.todos.length} todos.`,
      details: { todos: show ? body.todos : body.changed },
    }));
  }
  if (text.startsWith("PILOT_PROJECTS")) {
    const change = JSON.parse(text.slice("PILOT_PROJECTS".length).trim() || '{"action":"list"}');
    await daemonTool("projects", change, "projects", change, (body) => ({ text: `${body.projects.length} projects.`, details: {} }));
  }
  if (text.startsWith("PILOT_TELL ")) {
    const [project, ...rest] = text.slice("PILOT_TELL ".length).split(":").map((part) => part.trim());
    const message = rest.join(": ");
    await daemonTool("project_message", { project, message }, "message", { project, text: message }, (body) => ({
      text: `Passed on to ${body.project.name}.`,
      details: body.project,
    }));
  }
  if (text.startsWith("PILOT_RECALL ")) {
    const query = text.slice("PILOT_RECALL ".length);
    const params = /^#\d+$/.test(query) ? { around: Number(query.slice(1)), limit: 3 } : { query };
    await daemonTool("chat_history", params, "history", params, (body) => ({ text: body.text, details: {} }));
  }
  if (text.startsWith("PILOT_ANSWER ")) {
    const [session, ...rest] = text.slice("PILOT_ANSWER ".length).split(":").map((part) => part.trim());
    const answers = [rest.join(": ")];
    await daemonTool("session_answer", { session, answers }, "answer", { target: session, answers }, () => ({
      text: `Answered ${session}.`,
      details: {},
    }));
  }
  if (text.startsWith("PILOT_STOP ")) {
    const session = text.slice("PILOT_STOP ".length).trim();
    await daemonTool("session_stop", { session }, "stop", { target: session }, () => ({ text: `Stopped ${session}.`, details: {} }));
  }
  // "SHOW_ARTIFACT plan.md: Release plan" shows a file, "+<id>" ahead of the path adds a version to that artifact.
  if (text.startsWith("SHOW_ARTIFACT ")) {
    for (const one of text.slice("SHOW_ARTIFACT ".length).split(" | ")) {
      const [, update, path, title] = /^(?:\+(\S+)\s+)?([^:\n]+?)\s*(?::\s*(.+))?$/.exec(one.trim()) ?? [];
      const args = { path, ...(title ? { title } : {}), ...(update ? { update } : {}) };
      await daemonTool("artifact", args, "artifact", args, ({ artifact }) => ({
        text: `Showing "${artifact.title}", version ${artifact.version} (artifact ${artifact.id}).`,
        details: { artifact },
      }));
    }
  }
  // A sub-session that should take a while before it answers.
  if (asks.includes("SLOW_WORK")) await slowWork();

  // pi closes a successful retry only once the next answer has landed.
  let retriedAttempts = 0;
  if (text.includes("RATE_LIMIT")) {
    const failures = text.includes("RATE_LIMIT_ONCE") ? 1 : RETRY_MAX + 1;
    retriedAttempts = failures;
    if (!(await rateLimited(failures))) {
      streaming = false;
      write({ type: "agent_settled" });
      return;
    }
  }

  const answer = asks.includes("ASK_DIALOG")
    ? await askDialog(`${sessionId}-dialog`)
    : asks.includes("ASK_QUESTIONS")
      ? await askQuestions(`${sessionId}-questions`, Number(/ASK_QUESTIONS (\d)/.exec(text)?.[1] ?? 3))
      : asks.includes("ASK_QUESTION")
      ? await askQuestion(`${sessionId}-question`)
      : null;
  const relayed = process.env.PIOS_PILOT === "1" || process.env.PIOS_PROJECT === "1" ? pilotReply(text) : null;
  const reply = scripted
    ? scripted.says
    : relayed
    ? relayed
    : answer
    ? `dialog: ${JSON.stringify(answer)}`
    : text.includes("SHOW_ARGS")
      ? `argv: ${argv.join(" ")}`
      : `echo: ${text}`;
  // Stamped once at the start and kept to the end, as pi does: clients tell
  // two identical answers apart by it.
  const stamp = Date.now();
  write({ type: "message_start", message: { role: "assistant", content: [], timestamp: stamp } });
  write({
    type: "message_update",
    assistantMessageEvent: { type: "text_start", contentIndex: 0 },
  });
  for (const chunk of reply.match(/.{1,4}/gs) ?? []) {
    if (aborted) break;
    await sleep(2);
    write({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: chunk },
    });
    // Dying mid-stream is how the crash tests exercise recovery.
    if (text.includes("CRASH_MIDSTREAM")) process.exit(9);
  }
  write({
    type: "message_update",
    assistantMessageEvent: { type: "text_end", contentIndex: 0, content: reply },
  });

  // Stamped like pi's own: clients tell two identical answers apart by it.
  // An aborted turn says so, however far its answer got.
  const ended = aborted ? { stopReason: "aborted" } : {};
  const assistant = { role: "assistant", content: [{ type: "text", text: reply }], timestamp: stamp, ...ended };
  write({ type: "message_end", message: assistant });
  if (retriedAttempts > 0) write({ type: "auto_retry_end", success: true, attempt: retriedAttempts });
  addEntry(assistant);
  write({ type: "turn_end", message: assistant, toolResults: [] });
  write({ type: "agent_end", messages: [], willRetry: false });
  streaming = false;
  write({ type: "agent_settled" });
}

/**
 * A working turn as pi streams it: each step thinks, says a line, calls a
 * tool whose output grows while it runs, and persists both messages. The
 * live rows are replaced by entries step after step, which is the churn a
 * transcript has to keep still under a reader.
 */
async function toolStorm(steps: number) {
  for (let step = 0; step < steps && !aborted; step++) {
    const toolCallId = `${sessionId}-storm-${Date.now()}-${step}`;
    const stamp = Date.now();
    const thinking = `Step ${step + 1}: look at what the last command printed and decide what to run next. `.repeat(2);
    const line = `Running step ${step + 1} of ${steps}.`;
    const args = { command: `for i in $(seq 1 ${8 + step * 3}); do echo "step ${step + 1} line $i"; done` };
    const call = { type: "toolCall", id: toolCallId, name: "bash", arguments: args };
    const update = (event: Record<string, unknown>) => write({ type: "message_update", assistantMessageEvent: event });
    write({ type: "message_start", message: { role: "assistant", content: [], timestamp: stamp } });
    update({ type: "thinking_start", contentIndex: 0 });
    for (const chunk of thinking.match(/.{1,12}/gs) ?? []) {
      await sleep(15);
      update({ type: "thinking_delta", contentIndex: 0, delta: chunk });
    }
    update({ type: "thinking_end", contentIndex: 0, content: thinking });
    update({ type: "text_start", contentIndex: 1 });
    for (const chunk of line.match(/.{1,6}/gs) ?? []) {
      await sleep(15);
      update({ type: "text_delta", contentIndex: 1, delta: chunk });
    }
    update({ type: "text_end", contentIndex: 1, content: line });
    update({ type: "toolcall_start", contentIndex: 2 });
    const argsText = JSON.stringify(args);
    for (const chunk of argsText.match(/.{1,10}/gs) ?? []) {
      await sleep(10);
      update({ type: "toolcall_delta", contentIndex: 2, delta: chunk });
    }
    update({ type: "toolcall_end", contentIndex: 2, toolCall: call });
    const assistant = {
      role: "assistant",
      content: [{ type: "thinking", thinking }, { type: "text", text: line }, call],
      stopReason: "toolUse",
      timestamp: stamp,
    };
    write({ type: "message_end", message: assistant });
    addEntry(assistant);

    write({ type: "tool_execution_start", toolCallId, toolName: "bash", args, startedAt: Date.now() });
    const lines: string[] = [];
    const total = 8 + step * 3;
    for (let i = 1; i <= total && !aborted; i++) {
      await sleep(80);
      lines.push(`step ${step + 1} line ${i}`);
      write({
        type: "tool_execution_update",
        toolCallId,
        toolName: "bash",
        partialResult: { content: [{ type: "text", text: lines.join("\n") }] },
      });
    }
    const content = [{ type: "text", text: lines.join("\n") }];
    write({ type: "tool_execution_end", toolCallId, toolName: "bash", result: { content }, isError: false });
    const result = { role: "toolResult", toolCallId, toolName: "bash", content, isError: false, timestamp: Date.now() };
    write({ type: "message_start", message: result });
    write({ type: "message_end", message: result });
    addEntry(result);
    write({ type: "turn_end", message: assistant, toolResults: [result] });
    write({ type: "turn_start" });
  }
}

const REASONED_REPLY = `Here is how the three options compare before I pick one.

| Option | Where it lives | What it costs | What breaks if it is wrong | Verdict |
| --- | --- | --- | --- | --- |
| Measure twice | src/layout/measure.ts, called on every width change | One extra pass over each long reply while it streams | Rows overlap for a frame when the width changes mid-stream | Safe, slow |
| Cache by width | src/layout/cache.ts, keyed on the rounded width | A few kilobytes for each reply on screen | A stale height stays until the next width change | Fast, fragile |
| Ask the view | src/layout/view.ts, after the first draw | Nothing until the row is on screen | The end of the transcript moves as rows are drawn | Rejected |

The first option is the one I would take. It costs one pass per reply, and a reply is only laid out while it is on screen or close to it.

- **Width changes** go through one function, so nothing can hold a height for the wrong width.
- **Long replies** are split at tables, so each pass is over a part and not the whole.

Reasoned reply ends here.`;

/** Paragraphs of reasoning, then a wide table and prose, `replies` times over, in the same message. */
async function longThinking(paragraphs: number, replies: number) {
  const thinking = Array.from(
    { length: paragraphs },
    (_, i) =>
      `Thought ${i + 1}: the height a row is given has to be the height its text is drawn at, so follow one row from the moment it is measured to the moment it is on screen, and write down every number on the way. If two of them differ, the first place they do is the one to look at.`,
  ).join("\n\n");
  const reply = Array(replies).fill(REASONED_REPLY).join("\n\n");
  const stamp = Date.now();
  const update = (event: Record<string, unknown>) => write({ type: "message_update", assistantMessageEvent: event });
  write({ type: "message_start", message: { role: "assistant", content: [], timestamp: stamp } });
  for (const [contentIndex, kind, whole] of [[0, "thinking", thinking], [1, "text", reply]] as const) {
    update({ type: `${kind}_start`, contentIndex });
    for (const chunk of whole.match(/.{1,12}/gs) ?? []) {
      if (aborted) break;
      await sleep(12);
      update({ type: `${kind}_delta`, contentIndex, delta: chunk });
    }
    update({ type: `${kind}_end`, contentIndex, content: whole });
  }
  const assistant = {
    role: "assistant",
    content: [{ type: "thinking", thinking }, { type: "text", text: reply }],
    timestamp: stamp,
  };
  write({ type: "message_end", message: assistant });
  addEntry(assistant);
  write({ type: "turn_end", message: assistant, toolResults: [] });
  write({ type: "turn_start" });
}

/**
 * Starts a daemon job as pios's harness would, and records the
 * `bash_background` call: how the sandbox shows a job without a model.
 */
async function subSessions(spec: string) {
  const parts = spec.split("|").map((part) => {
    const [name, ...rest] = part.split(":");
    return { name: name!.trim(), prompt: rest.join(":").trim() || name!.trim() };
  });
  const stamp = Date.now();
  const calls = parts.map((part, i) => ({
    type: "toolCall",
    id: `${sessionId}-sub-${stamp}-${i}`,
    name: "session_start",
    arguments: { prompt: part.prompt, name: part.name },
  }));
  const assistant = { role: "assistant", content: [{ type: "text", text: "Starting a session for each." }, ...calls], stopReason: "toolUse", timestamp: stamp };
  write({ type: "message_start", message: { role: "assistant", content: [], timestamp: stamp } });
  write({ type: "message_end", message: assistant });
  addEntry(assistant);
  for (const call of calls) {
    write({ type: "tool_execution_start", toolCallId: call.id, toolName: "session_start", args: call.arguments, startedAt: Date.now() });
    let content = [{ type: "text", text: "no daemon to start it" }];
    let details: Record<string, unknown> = {};
    let isError = true;
    if (process.env.PIOS_JOBS_URL && process.env.PIOS_JOBS_TOKEN) {
      const response = await fetch(new URL("/agent/sessions/start", process.env.PIOS_JOBS_URL), {
        method: "POST",
        headers: { authorization: `Bearer ${process.env.PIOS_JOBS_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ sessionId, ...call.arguments }),
      });
      const body = (await response.json()) as { session?: { handle: string; sessionId: string; name: string }; message?: string };
      if (body.session) {
        content = [{ type: "text", text: `Started session ${body.session.handle} ("${body.session.name}").` }];
        details = { sessionId: body.session.sessionId, handle: body.session.handle, name: body.session.name };
        isError = false;
      } else if (body.message) {
        content = [{ type: "text", text: body.message }];
      }
    }
    const result = { content, details };
    write({ type: "tool_execution_end", toolCallId: call.id, toolName: "session_start", result, isError });
    const toolResult = { role: "toolResult", toolCallId: call.id, toolName: "session_start", content, details, isError, timestamp: Date.now() };
    write({ type: "message_start", message: toolResult });
    write({ type: "message_end", message: toolResult });
    addEntry(toolResult);
  }
  write({ type: "turn_end", message: assistant });
  write({ type: "turn_start" });
}

/** What pilot says about its own tools and about what its sessions report. */
function pilotReply(text: string): string | null {
  const name = /^<pios-session[^>]* name="([^"]*)"/.exec(text)?.[1];
  if (text.startsWith("<pios-session-question ")) return `${name} is waiting on your answer.`;
  if (text.startsWith("<pios-session ")) return `${name} finished. Nothing is left for you there.`;
  if (text.startsWith("LIST_SESSIONS")) return "Here is where everything stands.";
  if (text.startsWith("PILOT_START ")) return "I'll tell you here when it finishes.";
  if (/^PILOT_(ANSWER|TELL) /.test(text)) return "Passed that on.";
  if (/^PILOT_(PROJECTS|STOP)/.test(text)) return "Done.";
  if (text.startsWith("<pios-pilot-message ")) return "On it.";
  if (text.startsWith("PILOT_TODOS")) return "Here is your list.";
  return null;
}

/** One tool call that goes to the daemon, as pios's harness makes them. */
async function daemonTool(
  name: string,
  args: Record<string, unknown>,
  path: string,
  request: Record<string, unknown>,
  read: (body: any) => { text: string; details: Record<string, unknown> },
) {
  const stamp = Date.now();
  const call = { type: "toolCall", id: `${sessionId}-${path}-${stamp}`, name, arguments: args };
  const assistant = { role: "assistant", content: [call], stopReason: "toolUse", timestamp: stamp };
  write({ type: "message_start", message: { role: "assistant", content: [], timestamp: stamp } });
  write({ type: "message_end", message: assistant });
  addEntry(assistant);
  write({ type: "tool_execution_start", toolCallId: call.id, toolName: name, args, startedAt: Date.now() });
  const response = await fetch(new URL(`/agent/sessions/${path}`, process.env.PIOS_JOBS_URL), {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.PIOS_JOBS_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ sessionId, ...request }),
  });
  const body = (await response.json()) as { message?: string };
  const isError = !response.ok;
  const { text, details } = isError ? { text: body.message ?? "refused", details: {} } : read(body);
  const content = [{ type: "text", text }];
  write({ type: "tool_execution_end", toolCallId: call.id, toolName: name, result: { content, details }, isError });
  const toolResult = { role: "toolResult", toolCallId: call.id, toolName: name, content, details, isError, timestamp: Date.now() };
  write({ type: "message_start", message: toolResult });
  write({ type: "message_end", message: toolResult });
  addEntry(toolResult);
  write({ type: "turn_end", message: assistant });
  write({ type: "turn_start" });
}

/** A few tool calls spread over some seconds, so a card has activity to show. */
async function slowWork() {
  for (const path of ["src/git/parts.tsx", "apps/ios/GitTabs.swift", "apps/ios/GitRows.swift"]) {
    const toolCallId = `${sessionId}-slow-${Date.now()}`;
    write({ type: "tool_execution_start", toolCallId, toolName: "edit", args: { path }, startedAt: Date.now() });
    await sleep(Number(process.env.FAKE_PI_SLOW_MS ?? 1500));
    write({ type: "tool_execution_end", toolCallId, toolName: "edit", result: { content: [{ type: "text", text: "ok" }] }, isError: false });
  }
}

async function backgroundJob(command: string) {
  const toolCallId = `${sessionId}-bg-${Date.now()}`;
  const args = { command };
  const call = { type: "toolCall", id: toolCallId, name: "bash_background", arguments: args };
  const stamp = Date.now();
  const assistant = { role: "assistant", content: [{ type: "text", text: "Starting it in the background." }, call], stopReason: "toolUse", timestamp: stamp };
  write({ type: "message_start", message: { role: "assistant", content: [], timestamp: stamp } });
  write({ type: "message_end", message: assistant });
  addEntry(assistant);
  write({ type: "tool_execution_start", toolCallId, toolName: "bash_background", args, startedAt: Date.now() });
  let content = [{ type: "text", text: "no daemon to run it" }];
  let details: Record<string, unknown> = {};
  let isError = true;
  if (process.env.PIOS_JOBS_URL && process.env.PIOS_JOBS_TOKEN) {
    const response = await fetch(new URL("/jobs/start", process.env.PIOS_JOBS_URL), {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.PIOS_JOBS_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId, command }),
    });
    const body = (await response.json()) as { job?: { id: string } };
    if (body.job) {
      content = [{ type: "text", text: `Started background job ${body.job.id}.` }];
      details = { jobId: body.job.id, command };
      isError = false;
    }
  }
  const result = { content, details };
  write({ type: "tool_execution_end", toolCallId, toolName: "bash_background", result, isError });
  const message = { role: "toolResult", toolCallId, toolName: "bash_background", content, details, isError, timestamp: Date.now() };
  write({ type: "message_start", message });
  write({ type: "message_end", message });
  addEntry(message);
  write({ type: "turn_end", message: assistant, toolResults: [message] });
  write({ type: "turn_start" });
}

const catalogue = [
  { id: "fast-1", name: "Fast 1", provider: "acme" },
  { id: "deep-1", name: "Deep 1", provider: "acme" },
  { id: "other-1", name: "Other 1", provider: "other" },
];
const asked = arg("--model");
let model = asked ? catalogue.find((m) => `${m.provider}/${m.id}` === asked) : catalogue[0];
if (!model) {
  console.error(`Model "${asked}" not found`);
  process.exit(1);
}
// Only the "deep" model reasons, so tests can watch the level get clamped.
const levelsFor = (id: string | undefined) =>
  id === "deep-1" ? ["off", "low", "medium", "high"] : ["off"];
let thinkingLevel = arg("--thinking") ?? "off";
// Also like pi: a new file opens with the model it was given, in memory until something is said.
if (!stored && asked) addModelEntry({ type: "model_change", provider: model.provider, modelId: model.id });
let sessionName = entries.findLast((entry) => entry.type === "session_info")?.name as string | undefined;
let autoCompaction = true;

/** Mirrors pi: the summary is an entry of its own, after the history it covers. */
async function compact(instructions: string | undefined) {
  write({ type: "compaction_start", reason: "manual" });
  await sleep(COMPACT_MS);
  const result = {
    summary: `summary${instructions ? ` (${instructions})` : ""}`,
    firstKeptEntryId: leafId() ?? undefined,
    tokensBefore: 12_345,
  };
  entries.push({
    id: `${sessionId.slice(0, 4)}-${++counter}`,
    parentId: leafId(),
    type: "compaction",
    timestamp: new Date().toISOString(),
    ...result,
  });
  persist();
  write({ type: "compaction_end", reason: "manual", result, aborted: false, willRetry: false });
  return result;
}

let queue: Promise<void> = Promise.resolve();
/** Steers and follow-ups waiting on the agent, as pi's queue holds them. */
const queued: { steering: string[]; followUp: string[] } = { steering: [], followUp: [] };

function handle(command: Record<string, any>) {
  const respond = (extra: Record<string, unknown>) =>
    write({ type: "response", command: command.type, id: command.id, ...extra });

  switch (command.type) {
    case "extension_ui_response": {
      const resolve = answerDialog;
      answerDialog = null;
      resolve?.(command);
      return;
    }

    case "get_state":
      return respond({
        success: true,
        data: {
          isStreaming: streaming,
          sessionFile: statePath,
          sessionId,
          trusted,
          model,
          thinkingLevel,
          sessionName,
          autoCompactionEnabled: autoCompaction,
        },
      });

    case "set_session_name": {
      const name = String(command.name ?? "").trim();
      if (!name) return respond({ success: false, error: "Session name cannot be empty" });
      sessionName = name;
      entries.push({
        id: `${sessionId.slice(0, 4)}-${++counter}`,
        parentId: leafId(),
        type: "session_info",
        timestamp: new Date().toISOString(),
        name,
      });
      persist();
      return respond({ success: true });
    }

    case "compact":
      void compact(command.customInstructions).then((result) =>
        respond({ success: true, data: result }),
      );
      return;

    case "set_auto_compaction":
      autoCompaction = Boolean(command.enabled);
      return respond({ success: true });

    case "get_commands":
      return respond({
        success: true,
        data: {
          commands: [
            {
              name: "review:1",
              description: "Review the diff",
              source: "extension",
              sourceInfo: { path: "/ext/review.ts", scope: "user" },
            },
            {
              name: "fix-tests",
              source: "prompt",
              sourceInfo: { path: "/proj/fix-tests.md", scope: "project" },
            },
            { name: "skill:search", source: "skill" },
          ],
        },
      });

    case "get_session_stats":
      return respond({
        success: true,
        data: {
          sessionFile: statePath,
          sessionId,
          userMessages: 2,
          assistantMessages: 2,
          toolCalls: 1,
          totalMessages: 5,
          tokens: { input: 1200, output: 300, cacheRead: 800, cacheWrite: 100, total: 2400 },
          cost: 0.0125,
          contextUsage: { tokens: 24_000, contextWindow: 200_000, percent: 12 },
        },
      });

    case "export_html": {
      // Relative to the process cwd, as pi answers.
      const path = command.outputPath ?? `pi-session-${sessionId}.html`;
      writeFileSync(path, `<!doctype html><title>${sessionId}</title>`);
      return respond({ success: true, data: { path } });
    }

    case "get_available_models":
      return respond({ success: true, data: { models: catalogue } });

    case "set_model": {
      const found = catalogue.find(
        (m) => m.provider === command.provider && m.id === command.modelId,
      );
      if (!found) return respond({ success: false, error: "Unknown model" });
      model = found;
      addModelEntry({ type: "model_change", provider: found.provider, modelId: found.id });
      if (!levelsFor(model?.id).includes(thinkingLevel)) thinkingLevel = "off";
      return respond({ success: true, data: found });
    }

    case "get_available_thinking_levels":
      return respond({ success: true, data: { levels: levelsFor(model?.id) } });

    case "set_thinking_level": {
      if (!levelsFor(model?.id).includes(command.level)) {
        return respond({ success: false, error: "Unsupported thinking level" });
      }
      thinkingLevel = command.level;
      addModelEntry({ type: "thinking_level_change", thinkingLevel });
      return respond({ success: true });
    }

    case "get_entries": {
      if (command.since === undefined) {
        return respond({ success: true, data: { entries, leafId: leafId() } });
      }
      const index = entries.findIndex((e) => e.id === command.since);
      if (index === -1) {
        return respond({ success: false, error: `Entry not found: ${command.since}` });
      }
      return respond({
        success: true,
        data: { entries: entries.slice(index + 1), leafId: leafId() },
      });
    }

    case "prompt": {
      if (streaming && !command.streamingBehavior) {
        return respond({
          success: false,
          error:
            "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
        });
      }
      if (command.message === "CRASH_NOW") process.exit(7);
      respond({ success: true });
      if (streaming) {
        // Waits on pi's queue, where clear_queue can take it back, and runs
        // after the turn in front of it if nothing does.
        const list = command.streamingBehavior === "steer" ? queued.steering : queued.followUp;
        list.push(command.message);
        write({ type: "queue_update", steering: [...queued.steering], followUp: [...queued.followUp] });
        queue = queue.then(() => {
          const at = list.indexOf(command.message);
          if (at < 0) return;
          list.splice(at, 1);
          write({ type: "queue_update", steering: [...queued.steering], followUp: [...queued.followUp] });
          return runTurn(command.message);
        });
        return;
      }
      queue = queue.then(() => runTurn(command.message));
      return;
    }

    case "steer":
    case "follow_up":
      respond({ success: true });
      (command.type === "steer" ? queued.steering : queued.followUp).push(command.message);
      write({ type: "queue_update", steering: [...queued.steering], followUp: [...queued.followUp] });
      return;

    case "clear_queue": {
      const data = { steering: queued.steering.splice(0), followUp: queued.followUp.splice(0) };
      respond({ success: true, data });
      write({ type: "queue_update", steering: [], followUp: [] });
      return;
    }

    case "abort":
      aborted = true;
      cancelRetry?.();
      // pi resolves an aborted dialog itself and tells no one.
      answerDialog?.({ aborted: true });
      answerDialog = null;
      return respond({ success: true });

    case "abort_retry":
      cancelRetry?.();
      return respond({ success: true });

    // Mirrors pi: the response carries the whole BashResult, the deltas go out
    // as events on the way, and the run is persisted as an entry of its own.
    case "bash": {
      bashAborted = false;
      void runFakeBash(
        command.command,
        (delta) => write({ type: "bash_execution_update", id: command.id, delta }),
        () => bashAborted,
      ).then((result) => {
        addEntry({
          role: "bashExecution",
          command: command.command,
          output: result.output,
          exitCode: result.exitCode ?? null,
          cancelled: result.cancelled,
          truncated: result.truncated,
          timestamp: Date.now(),
          excludeFromContext: command.excludeFromContext,
        });
        respond({ success: true, data: result });
      });
      return;
    }

    case "abort_bash":
      bashAborted = true;
      return respond({ success: true });

    default:
      return respond({ success: false, error: `unsupported command: ${command.type}` });
  }
}

const framer = new JsonlFramer();
process.stdin.on("data", (chunk) => {
  for (const record of framer.push(chunk)) {
    try {
      handle(JSON.parse(record));
    } catch (error) {
      write({ type: "response", command: "parse", success: false, error: String(error) });
    }
  }
});
if (hangOnExit) {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 60_000);
  writeFileSync(`${sessionDir}/${sessionId}.pid`, String(process.pid));
} else {
  process.stdin.on("end", () => process.exit(0));
}
