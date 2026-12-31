import { readFileSync } from "node:fs";
import type { BufferedEvent, PiSession } from "@pios/pi-host";
import {
  isDialogRequest,
  messageText,
  sessionResultMessage,
  type ArtifactRef,
  type ExtensionUiRequest,
  type SubSession,
  type SubSessionStatus,
} from "@pios/protocol";
import { formatDuration } from "./duration.ts";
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
 *
 * Pilot and a project's chat start sessions through the same link, called
 * tasks. Those stand on their own: they may start sub-sessions, and the chat
 * also hears the questions they stop on.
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
  /** Started by pilot in a folder of its own, for no project. */
  scratch?: boolean;
  /** The branch, when it was started in a git worktree. */
  branch?: string;
  /** The todo of its chat's list that it was started for. */
  todo?: number;
  /** Pilot started it for the project whose chat it is a task of. */
  byPilot?: boolean;
}

export interface SubSessionHostOptions {
  path: string;
  maxRunningPerParent?: number;
  /** Whether a session is a chat that steers others, whose sessions are tasks. */
  isChat?: (sessionId: string) => boolean;
  /** Any change the apps should see. */
  onChange?: () => void;
  /** A sub-session's first turn ended: its parent should hear the answer. */
  onAnswer?: (record: SubSessionRecord, answer: string) => void;
  /** A task stopped on a question for the user. */
  onQuestion?: (record: SubSessionRecord, request: ExtensionUiRequest) => void;
  /** The question a session is stopped on, if it is. */
  dialog?: (sessionId: string) => ExtensionUiRequest | undefined;
  /** Whether a session is in a turn now. */
  busy?: (sessionId: string) => boolean;
  now?: () => number;
}

export class SubSessionLimitError extends Error {}

/** The most of an answer that goes back to the parent; the rest is in the session. */
const ANSWER_CHARS = 12_000;
/** Ended sessions kept for the apps, of each chat's tasks and of all the others. */
const KEEP_ENDED = 60;
/** A chat's tasks are the user's own work, not parts of one task. */
const CHAT_MAX_RUNNING = 12;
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

  /** Started by an ordinary session, so it is part of that one's work. */
  isNested(sessionId: string): boolean {
    const record = this.records.get(sessionId);
    return record !== undefined && !this.isTask(record);
  }

  /** Its chat is still owed its first answer, and speaks for it to the user until then. */
  reportsToChat(sessionId: string): boolean {
    const record = this.records.get(sessionId);
    return record !== undefined && this.isTask(record) && record.status === "running";
  }

  private isTask(record: SubSessionRecord): boolean {
    return this.options.isChat?.(record.parentId) ?? false;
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
  register(record: Pick<SubSessionRecord, "id" | "parentId" | "name" | "cwd" | "scratch" | "branch" | "todo" | "byPilot">): SubSessionRecord {
    if (this.isNested(record.parentId)) {
      throw new SubSessionLimitError("A sub-session can't start sessions of its own.");
    }
    const max = this.options.maxRunningPerParent ?? (this.options.isChat?.(record.parentId) ? CHAT_MAX_RUNNING : 6);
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

  /** The sessions one session started. */
  startedBy(parentId: string): string[] {
    return [...this.records.values()].filter((r) => r.parentId === parentId).map((r) => r.id);
  }

  /** Keeps the answer of one that still works from its parent, which would start a turn on it. */
  mute(sessionId: string): void {
    const record = this.records.get(sessionId);
    if (record?.status === "running") record.delivered = true;
  }

  /** Stops one that has not begun its first turn, which leaves no turn to interrupt. */
  cancel(sessionId: string): boolean {
    const record = this.records.get(sessionId);
    if (record?.status !== "running" || this.watches.get(sessionId)?.started) return false;
    record.status = "stopped";
    record.endedAt = this.now();
    // Whoever is starting it hears so from the start itself.
    record.delivered = true;
    this.save();
    this.options.onChange?.();
    return true;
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
    return [...this.records.values()].map((record) => {
      const task = this.isTask(record);
      // A task goes on being one after its first answer.
      const dialog = task || record.status === "running" ? this.options.dialog?.(record.id) : undefined;
      const busy = record.status === "running" || (this.options.busy?.(record.id) ?? false);
      return {
        sessionId: record.id,
        parentId: record.parentId,
        handle: record.handle,
        name: record.name,
        status: record.status,
        waiting: dialog !== undefined,
        startedAt: record.startedAt,
        endedAt: record.endedAt,
        activity: busy ? this.watches.get(record.id)?.activity : undefined,
        cwd: record.cwd,
        dialog: task ? dialog : undefined,
        busy,
        scratch: record.scratch,
        branch: record.branch,
        todo: record.todo,
        outcome: task && !busy ? firstLine(record.answer) : undefined,
      };
    });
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
  message(record: SubSessionRecord, answer: string, artifacts: ArtifactRef[] = []): string {
    const duration = formatDuration((record.endedAt ?? this.now()) - record.startedAt);
    const headline: Record<SubSessionStatus, string> = {
      running: "is still running",
      done: "finished",
      failed: "stopped on an error",
      stopped: "was stopped by the user",
      interrupted: "was stopped because pios restarted; start it again if you still need it",
    };
    const clipped = clip(answer);
    const todo = record.todo ? ` It was started for todo ${record.todo}: tick that off once the user is happy with it.` : "";
    const by = record.byPilot ? " Pilot started it here for the user." : "";
    const made = artifacts.length
      ? ` The user can open what it made from there too: ${artifacts.map((a) => `"${a.title}" (artifact ${a.id})`).join(", ")}. ` +
        "To have another session change one of those, give it the id."
      : "";
    const more = `Read the whole session with session_read ${record.handle} if you need more than its answer.`;
    return sessionResultMessage({
      handle: record.handle,
      name: record.name,
      status: record.status,
      duration,
      answer: clipped,
      artifacts,
      headline: `${this.isTask(record) ? "Session" : "Sub-session"} ${record.handle} ("${record.name}") ${headline[record.status]} after ${duration}.${by}`,
      footer: this.isTask(record)
        ? `The user sees this answer as a card in the chat, so don't repeat it: say in a sentence what it means for them.${made}${todo} ${more}`
        : `${more}${made}`,
    });
  }

  private onEvent(sessionId: string, watch: Watch, buffered: BufferedEvent): void {
    const record = this.records.get(sessionId);
    if (!record) return;
    if (buffered.event.type === "extension_ui_request" || buffered.event.type === "extension_ui_closed") {
      this.options.onChange?.();
      if (buffered.event.type === "extension_ui_closed") return;
      const { request } = buffered.event;
      if (isDialogRequest(request) && this.reportsToChat(record.id)) this.options.onQuestion?.(record, request);
      return;
    }
    if (buffered.event.type === "status") {
      const { status } = buffered.event;
      if (this.isTask(record)) this.options.onChange?.();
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

  /**
   * A turn ended, whichever way: once only, and only if it began. The parent
   * hears of the first; a later one only changes how a task stands.
   */
  private finish(record: SubSessionRecord, watch: Watch, status: SubSessionStatus): void {
    const first = record.status === "running";
    if (!watch.started || (!first && !this.isTask(record))) return;
    watch.started = false;
    record.status = status;
    record.endedAt = this.now();
    record.answer = clip(watch.lastText);
    watch.activity = undefined;
    this.save();
    this.options.onChange?.();
    if (first && !record.delivered) this.options.onAnswer?.(record, watch.lastText);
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
    const kindOf = (r: SubSessionRecord) => (this.isTask(r) ? r.parentId : "");
    for (const which of new Set(ended.map(kindOf))) {
      const kind = ended.filter((r) => kindOf(r) === which);
      for (const record of kind.slice(0, Math.max(0, kind.length - KEEP_ENDED))) this.records.delete(record.id);
    }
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

const OUTCOME_CHARS = 200;

function firstLine(answer: string | undefined): string | undefined {
  const line = answer?.split("\n").find((l) => l.trim())?.trim();
  return line && line.length > OUTCOME_CHARS ? `${line.slice(0, OUTCOME_CHARS - 1)}…` : line;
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
