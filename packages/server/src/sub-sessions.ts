import { readFileSync } from "node:fs";
import type { BufferedEvent, PiSession } from "@pios/pi-host";
import { messageText, sessionResultMessage, type SubSession, type SubSessionStatus } from "@pios/protocol";
import { formatDuration } from "./jobs.ts";
import { writePrivateJson } from "./private-file.ts";

/**
 * Sessions that an agent in a Full session started, and which session
 * started each.
 *
 * A sub-session is an ordinary session: it has its own transcript, shows in
 * the list, and can be opened and messaged. What the daemon adds is the link
 * to its parent and one promise: when its first turn ends, its last answer
 * goes back to the parent, as a background job's result does. One level only:
 * a sub-session gets no tools to start its own.
 */

export interface SubSessionRecord {
  id: string;
  parentId: string;
  /** "s1", "s2": numbered per parent, so the agent never handles a full id. */
  handle: string;
  name: string;
  cwd: string;
  status: SubSessionStatus;
  startedAt: number;
  endedAt?: number;
  /** Its answer has reached the parent, or nobody needs it to. */
  delivered: boolean;
  /** Its last answer when its first turn ended, cut to what the parent gets. */
  answer?: string;
}

export interface SubSessionHostOptions {
  path: string;
  maxRunningPerParent?: number;
  /** Any change the apps should see. */
  onChange?: () => void;
  /** A sub-session's first turn ended: its parent should hear the answer. */
  onAnswer?: (record: SubSessionRecord, answer: string) => void;
  /** Whether a session is stopped on a question for the user. */
  waiting?: (sessionId: string) => boolean;
  now?: () => number;
}

export class SubSessionLimitError extends Error {}

/** The most of an answer that goes back to the parent; the rest is in the session. */
const ANSWER_CHARS = 12_000;
/** Ended sub-sessions kept for the apps. */
const KEEP_ENDED = 60;
const VERSION = 1;

interface Watch {
  detach: () => void;
  started: boolean;
  lastText: string;
  stopped: boolean;
  failed: boolean;
  activity?: string;
}

export class SubSessionHost {
  private readonly options: SubSessionHostOptions;
  private readonly records = new Map<string, SubSessionRecord>();
  private readonly watches = new Map<string, Watch>();
  /** Each parent's highest handle, kept past trimming so none is handed out twice. */
  private readonly highest = new Map<string, number>();
  private readonly now: () => number;

  constructor(options: SubSessionHostOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.load();
  }

  isChild(sessionId: string): boolean {
    return this.records.has(sessionId);
  }

  get(sessionId: string): SubSessionRecord | undefined {
    return this.records.get(sessionId);
  }

  /** A sub-session by the handle its parent knows it by, or by its id. */
  find(parentId: string, idOrHandle: string): SubSessionRecord | undefined {
    const record = this.records.get(idOrHandle);
    if (record) return record.parentId === parentId ? record : undefined;
    return [...this.records.values()].find((r) => r.parentId === parentId && r.handle === idOrHandle);
  }

  /** A sub-session about to start; its first prompt follows. */
  register(record: { id: string; parentId: string; name: string; cwd: string }): SubSessionRecord {
    if (this.records.has(record.parentId)) {
      throw new SubSessionLimitError("A sub-session can't start sessions of its own.");
    }
    const max = this.options.maxRunningPerParent ?? 6;
    const running = [...this.records.values()].filter((r) => r.parentId === record.parentId && r.status === "running");
    if (running.length >= max) {
      throw new SubSessionLimitError(`This session already has ${running.length} sub-sessions running, the most it can.`);
    }
    const full: SubSessionRecord = {
      ...record,
      handle: this.nextHandle(record.parentId),
      status: "running",
      startedAt: this.now(),
      delivered: false,
    };
    this.records.set(record.id, full);
    this.trim();
    this.save();
    this.options.onChange?.();
    return full;
  }

  /** A sub-session that never started. */
  forget(sessionId: string): void {
    if (!this.records.delete(sessionId)) return;
    this.save();
    this.options.onChange?.();
  }

  /** Follows a sub-session's live process, for its activity and its answer. */
  attach(session: PiSession): void {
    if (!this.records.has(session.id)) return;
    this.watches.get(session.id)?.detach();
    const watch: Watch = { detach: () => {}, started: false, lastText: "", stopped: false, failed: false };
    watch.detach = session.subscribe((buffered) => this.onEvent(session.id, watch, buffered));
    this.watches.set(session.id, watch);
  }

  release(sessionId: string): void {
    this.watches.get(sessionId)?.detach();
    this.watches.delete(sessionId);
  }

  /** The sub-sessions the apps should show, running ones first. */
  list(): SubSession[] {
    return [...this.records.values()].map((record) => ({
      sessionId: record.id,
      parentId: record.parentId,
      handle: record.handle,
      name: record.name,
      status: record.status,
      waiting: record.status === "running" && (this.options.waiting?.(record.id) ?? false),
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      activity: record.status === "running" ? this.watches.get(record.id)?.activity : undefined,
    }));
  }

  /** Ended sub-sessions whose parent has not heard yet. */
  undelivered(): SubSessionRecord[] {
    return [...this.records.values()].filter((r) => r.status !== "running" && !r.delivered);
  }

  markDelivered(sessionId: string): void {
    const record = this.records.get(sessionId);
    if (!record || record.delivered) return;
    record.delivered = true;
    this.save();
  }

  /**
   * The message the parent gets. Sub-sessions that a restart stopped have no
   * answer of their own, so theirs says so.
   */
  message(record: SubSessionRecord, answer: string): string {
    const duration = formatDuration((record.endedAt ?? this.now()) - record.startedAt);
    const headline: Record<SubSessionStatus, string> = {
      running: "is still running",
      done: "finished",
      failed: "stopped on an error",
      stopped: "was stopped by the user",
      interrupted: "was stopped because pios restarted; start it again if you still need it",
    };
    const clipped = clip(answer);
    return sessionResultMessage({
      handle: record.handle,
      name: record.name,
      status: record.status,
      duration,
      answer: clipped,
      headline: `Sub-session ${record.handle} ("${record.name}") ${headline[record.status]} after ${duration}.`,
      footer: `Read the whole session with session_read ${record.handle} if you need more than its answer.`,
    });
  }

  private onEvent(sessionId: string, watch: Watch, buffered: BufferedEvent): void {
    const record = this.records.get(sessionId);
    if (!record) return;
    if (buffered.event.type === "extension_ui_request" || buffered.event.type === "extension_ui_closed") {
      this.options.onChange?.();
      return;
    }
    if (buffered.event.type === "status") {
      const { status } = buffered.event;
      // The turn died with its process, and no `agent_settled` will come.
      if (status === "crashed" || status === "starting") this.finish(record, watch, "failed");
      // A stopped turn can go idle without settling. When it does settle, that
      // event follows in this same tick and knows better how the turn ended.
      if (status === "idle") setImmediate(() => this.finish(record, watch, "stopped"));
      return;
    }
    if (buffered.event.type !== "agent_event") return;
    const event = buffered.event.event;
    switch (event.type) {
      case "agent_start":
        watch.started = true;
        return;
      case "tool_execution_start":
        watch.activity = activityOf(event.toolName, event.args);
        this.options.onChange?.();
        return;
      case "message_end": {
        if (event.message.role !== "assistant") return;
        const stop = (event.message as { stopReason?: string }).stopReason;
        // The latest message decides: an error may be followed by a retry that works.
        watch.stopped = stop === "aborted";
        watch.failed = stop === "error";
        const text = messageText(event.message).trim();
        if (text) watch.lastText = text;
        return;
      }
      case "agent_settled":
        this.finish(record, watch, watch.stopped ? "stopped" : watch.failed ? "failed" : "done");
        return;
      default:
        return;
    }
  }

  /** The first turn ended, whichever way: once only, and only if it began. */
  private finish(record: SubSessionRecord, watch: Watch, status: SubSessionStatus): void {
    if (!watch.started || record.status !== "running") return;
    record.status = status;
    record.endedAt = this.now();
    record.answer = clip(watch.lastText);
    watch.activity = undefined;
    this.save();
    this.options.onChange?.();
    this.options.onAnswer?.(record, watch.lastText);
  }

  /** One more than the highest the parent has had, so a handle is never reused. */
  private nextHandle(parentId: string): string {
    const used = [...this.records.values()]
      .filter((r) => r.parentId === parentId)
      .map((r) => Number(/^s(\d+)$/.exec(r.handle ?? "")?.[1] ?? 0));
    const kept = this.highest.get(parentId) ?? 0;
    const next = Math.max(kept, ...used, 0) + 1;
    this.highest.set(parentId, next);
    return `s${next}`;
  }

  /** Keeps every running one and every one still owed, and the newest of the rest. */
  private trim(): void {
    const ended = [...this.records.values()].filter((r) => r.status !== "running" && r.delivered);
    for (const record of ended.slice(0, Math.max(0, ended.length - KEEP_ENDED))) this.records.delete(record.id);
  }

  private save(): void {
    writePrivateJson(this.options.path, { v: VERSION, sessions: [...this.records.values()] });
  }

  /** From before a restart: none still runs, since pi stopped with the daemon. */
  private load(): void {
    try {
      const data = JSON.parse(readFileSync(this.options.path, "utf8")) as { v?: unknown; sessions?: unknown };
      if (data.v !== VERSION || !Array.isArray(data.sessions)) return;
      for (const raw of data.sessions as SubSessionRecord[]) {
        if (typeof raw?.id !== "string" || typeof raw.parentId !== "string") continue;
        if (raw.status === "running") {
          raw.status = "interrupted";
          raw.endedAt = raw.endedAt ?? this.now();
        }
        const n = Number(/^s(\d+)$/.exec(raw.handle ?? "")?.[1] ?? 0);
        if (n > (this.highest.get(raw.parentId) ?? 0)) this.highest.set(raw.parentId, n);
        this.records.set(raw.id, raw);
      }
      for (const record of this.records.values()) record.handle ||= this.nextHandle(record.parentId);
    } catch {
      // Missing or unreadable: nothing is owed.
    }
  }
}

function clip(answer: string): string {
  return answer.length > ANSWER_CHARS ? `${answer.slice(0, ANSWER_CHARS)}\n[cut: the rest is in the session]` : answer;
}

/**
 * A session's last messages as plain text, for another session's agent to
 * read: who said what, and which tools were called, without tool output.
 */
export function transcriptText(entries: readonly unknown[], last: number, maxChars = 20_000): string {
  const lines: string[] = [];
  for (const entry of entries) {
    const e = entry as { type?: string; message?: { role?: string; content?: unknown } };
    if (e.type !== "message" || !e.message) continue;
    const { role, content } = e.message;
    if (role !== "user" && role !== "assistant") continue;
    const parts = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    const text = parts
      .map((part: { type?: string; text?: string; name?: string; arguments?: unknown }) =>
        part.type === "text" ? (part.text ?? "") : part.type === "toolCall" ? `[${activityOf(part.name ?? "tool", part.arguments)}]` : "",
      )
      .filter(Boolean)
      .join("\n")
      .trim();
    if (text) lines.push(`${role === "user" ? "User" : "Assistant"}: ${text}`);
  }
  let out = lines.slice(-last).join("\n\n");
  if (out.length > maxChars) out = `[earlier messages cut]\n${out.slice(out.length - maxChars)}`;
  return out;
}

/** "edit GitTabs.swift" or "bash pnpm test": the tool and what it is on. */
export function activityOf(toolName: string, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  const pick = [a.path, a.file_path, a.command, a.pattern, a.query].find((v) => typeof v === "string" && v.trim()) as
    | string
    | undefined;
  if (!pick) return toolName;
  const short = /[/\\]/.test(pick) && !/\s/.test(pick) ? pick.split(/[/\\]/).pop()! : pick;
  const line = short.split("\n")[0]!;
  return `${toolName} ${line.length > 60 ? `${line.slice(0, 59)}…` : line}`;
}
