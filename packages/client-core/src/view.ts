import {
  messageText,
  type AgentMessage,
  type ExtensionUiRequest,
  type SessionPresentation,
  type PartialMessage,
  type ToolExecution,
  type TranscriptStatus,
} from "@pios/protocol";
import type { OutboxEntry } from "./outbox.ts";
import type { BashRun, Notice, SessionStore } from "./session-store.ts";

export type ViewItem =
  /** `entryId` is present only once the entry is persisted; live messages have none. */
  | {
      kind: "message";
      key: string;
      message: AgentMessage;
      entryId?: string;
      /** Failed attempts pi retried before this one, folded into it. */
      failedAttempts?: number;
    }
  /** History before this point was summarised for the model; it is still shown. */
  | { kind: "compaction"; key: string; tokensBefore?: number }
  | { kind: "streaming"; key: string; partial: PartialMessage }
  | { kind: "pending"; key: string; entry: OutboxEntry };

export interface SessionView {
  items: ViewItem[];
  /** Tool state by `toolCallId`, live or reconstructed from history. */
  tools: Map<string, ToolExecution>;
  queue: { steering: string[]; followUp: string[] };
  running: boolean;
  /** Stop was sent and the agent has not stopped yet. */
  interrupting: boolean;
  /** Extension dialogs blocking the agent, oldest first. */
  dialogs: ExtensionUiRequest[];
  /** Status lines, widgets and title an extension asked to show. */
  presentation: SessionPresentation;
  /** Transient extension messages awaiting dismissal. */
  notices: Notice[];
  /** A `!` command running now, or the last one until its entry lands. */
  bash: BashRun | null;
  /** History continues above the first item held here. */
  hasOlder: boolean;
  /** Nothing was said here, rather than nothing having come in yet. */
  empty: boolean;
  status: TranscriptStatus;
}

/**
 * One render-ready transcript from three sources that overlap.
 *
 * Cached entries are the durable history, the live assembler holds whatever
 * arrived since the last subscribe, and the outbox holds what the user wrote
 * but the daemon has not acknowledged. The overlap between the first two is
 * real: a resync can return an entry for a message that also arrived as an
 * event, so identical messages are collapsed.
 */
export function sessionView(
  store: SessionStore,
  outbox: OutboxEntry[],
  sessionId: string,
): SessionView {
  const transcript = store.transcript(sessionId);
  const cached = store.get(sessionId).entries;

  const items: ViewItem[] = [];
  const seen = new Set<string>();
  const tools = new Map<string, ToolExecution>();

  const addMessage = (message: AgentMessage, entryId?: string) => {
    // Deduped and keyed for rendering on content, so a persisted entry and its
    // live event are one item, and it is still that item once it is persisted:
    // under a new key a card the reader opened would be built again, folded.
    // pi's assembled prompt is transcript data, not conversation.
    if (message.role === "system") return;
    const key = messageKey(message);
    if (seen.has(key)) return;
    seen.add(key);
    if (message.role === "assistant") recordToolCalls(tools, message);
    // Tool results belong on their tool card, not as a bubble of their own.
    if (message.role === "toolResult") return recordToolResult(tools, message);
    items.push({ kind: "message", key, message, entryId });
  };

  for (const entry of cached) {
    if (entry.type === "compaction") {
      const tokens = (entry as { tokensBefore?: unknown }).tokensBefore;
      items.push({
        kind: "compaction",
        key: `e:${entry.id}`,
        tokensBefore: typeof tokens === "number" ? tokens : undefined,
      });
      continue;
    }
    if (!entry.message) continue;
    addMessage(entry.message, entry.id);
  }
  for (const message of transcript.messages) addMessage(message);
  // Live state wins over anything reconstructed from history: it has args and
  // partial output that a persisted tool result does not.
  for (const tool of transcript.toolExecutions) {
    const historic = tools.get(tool.toolCallId);
    tools.set(tool.toolCallId, {
      ...tool,
      args: tool.args ?? historic?.args,
      result: tool.result ?? historic?.result,
      isError: tool.isError || (historic?.isError ?? false),
      startedAt: tool.startedAt ?? historic?.startedAt,
      durationMs: tool.durationMs ?? historic?.durationMs,
    });
  }

  // The daemon is authoritative about the agent being busy, both ways. An
  // aborted turn can end without `agent_settled`, and a client that joins a
  // long turn may never see its `agent_start`: the buffer evicted it. Unknown
  // status (not reported yet) defers to the stream.
  const daemonStatus = store.status(sessionId);
  const running = daemonStatus === undefined ? transcript.running : daemonStatus === "running";

  // A call left mid-flight by a restart has no result and never will. Left as
  // "running" it spins forever in a session the daemon reports as idle.
  if (!running) {
    for (const [id, tool] of tools) {
      if (tool.status === "running") tools.set(id, { ...tool, status: "abandoned" });
    }
  }

  if (transcript.streaming) {
    items.push({ kind: "streaming", key: "streaming", partial: transcript.streaming });
  }
  for (const entry of outbox) {
    if (entry.sessionId !== sessionId) continue;
    items.push({ kind: "pending", key: `p:${entry.messageId}`, entry });
  }

  return {
    items: foldRetries(items, transcript.status.retry !== null),
    tools,
    queue: transcript.queue,
    running,
    interrupting: running && store.isInterrupting(sessionId),
    dialogs: store.openDialogs(sessionId),
    presentation: store.presentation(sessionId),
    notices: store.openNotices(sessionId),
    bash: store.bash(sessionId),
    hasOlder: store.hasOlder(sessionId),
    empty: store.isLoaded(sessionId) && items.length === 0 && !store.hasOlder(sessionId),
    status: transcript.status,
  };
}

/**
 * Collapses auto-retried attempts into the one that followed them.
 *
 * pi keeps every failed attempt in history, so a rate-limited turn would read
 * as a stack of identical errors. An empty failed turn followed directly by
 * another assistant turn can only be a retry: a new prompt would sit between.
 * While a retry is waiting, the latest failure is not final yet either, and
 * the retry banner already says what went wrong.
 */
function foldRetries(items: ViewItem[], retrying: boolean): ViewItem[] {
  const folded: ViewItem[] = [];
  const last = items.findLastIndex((item) => item.kind !== "pending");
  let failed = 0;
  items.forEach((item, index) => {
    const superseded = isAssistantTurn(items[index + 1]) || (retrying && index === last);
    if (isEmptyFailure(item) && superseded) {
      failed += 1;
      return;
    }
    folded.push(failed > 0 && item.kind === "message" ? { ...item, failedAttempts: failed } : item);
    failed = 0;
  });
  return folded;
}

function isEmptyFailure(item: ViewItem): boolean {
  if (item.kind !== "message" || item.message.role !== "assistant") return false;
  return item.message.stopReason === "error" && item.message.content.length === 0;
}

function isAssistantTurn(item: ViewItem | undefined): boolean {
  if (!item) return false;
  return item.kind === "streaming" || (item.kind === "message" && item.message.role === "assistant");
}

/**
 * Files the arguments a turn's tool calls were made with.
 *
 * They live on the assistant turn, while the result arrives as a separate
 * entry. Without this the card from a resumed session shows output with no
 * command.
 */
function recordToolCalls(
  tools: Map<string, ToolExecution>,
  message: Extract<AgentMessage, { role: "assistant" }>,
): void {
  for (const part of message.content) {
    if (part.type !== "toolCall") continue;
    const existing = tools.get(part.id);
    tools.set(part.id, {
      toolCallId: part.id,
      toolName: part.name,
      args: part.arguments,
      result: existing?.result,
      isError: existing?.isError ?? false,
      status: existing?.status ?? "running",
      startedAt: existing?.startedAt,
      durationMs: existing?.durationMs,
    });
  }
}

/** Files a finished call's output on the card its arguments already sit on. */
function recordToolResult(
  tools: Map<string, ToolExecution>,
  message: Extract<AgentMessage, { role: "toolResult" }>,
): void {
  const existing = tools.get(message.toolCallId);
  tools.set(message.toolCallId, {
    toolCallId: message.toolCallId,
    toolName: message.toolName,
    args: existing?.args,
    result: { content: message.content, ...("details" in message ? { details: message.details } : {}) },
    isError: message.isError ?? false,
    status: "done",
    startedAt: existing?.startedAt,
    // Absent for a call rebuilt from history: the session file records no
    // timings, so a resync loses them rather than inventing one.
    durationMs: existing?.durationMs,
  });
}

/**
 * Identity for a message that has no id of its own.
 *
 * Events carry no entry id, so the only thing shared with the persisted copy
 * is the content. Role, timestamp and text are enough to spot the duplicate;
 * a false match would need the same role to say the same thing in the same
 * millisecond.
 */
function messageKey(message: AgentMessage): string {
  const timestamp = "timestamp" in message ? (message.timestamp ?? "") : "";
  const suffix = message.role === "toolResult" ? message.toolCallId : messageText(message);
  return `m:${message.role}:${timestamp}:${suffix}`;
}

/**
 * What pi's `/copy` copies: the text of the last answer, tool calls and
 * thinking left out. A turn stopped before it said anything is skipped; one
 * that only called tools has nothing to copy, as in pi.
 */
export function lastAssistantText(view: SessionView): string | undefined {
  const last = view.items.findLast(
    (item) =>
      item.kind === "message" &&
      item.message.role === "assistant" &&
      !(item.message.stopReason === "aborted" && item.message.content.length === 0),
  );
  if (last?.kind !== "message") return undefined;
  return messageText(last.message).trim() || undefined;
}
