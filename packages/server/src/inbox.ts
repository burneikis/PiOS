import { basename } from "node:path";
import type { BufferedEvent, PiSession, SessionIndex, SessionRecord, SessionRegistry } from "@pios/pi-host";
import { scanTail } from "@pios/pi-host";
import {
  LAST_LINE_MAX,
  messageText,
  turnFailure,
  type AgentMessage,
  type InboxState,
  type NeedsReason,
  type SessionRow,
} from "@pios/protocol";
import type { MetadataStore, SessionMeta } from "./metadata.ts";
import type { PushMessage } from "./push.ts";
import { currentBranch } from "./worktrees.ts";

/** The status key the harness sets while `ask_user` waits, so an ask reads as one. */
export const ASK_STATUS_KEY = "picode-ask";

/** pi store sessions shown without a picode row: recent ones only. */
const STORE_WINDOW_MS = 14 * 24 * 60 * 60_000;
const STORE_LIMIT = 300;
const BRANCH_TTL_MS = 10_000;

export type InboxChange = { type: "upsert"; row: SessionRow } | { type: "remove"; id: string };

export interface InboxDeps {
  registry: SessionRegistry;
  index: SessionIndex;
  metadata: MetadataStore;
  /** Devices whose client is looking at the session right now. */
  watchers(sessionId: string): Set<string>;
  /** Whether a run of this session that went well needs nobody to look at it. */
  autoResolves?(meta: SessionMeta): boolean;
  /** Web push to every device except the ones given. */
  push?(message: PushMessage, skip: Set<string>): void;
  now?: () => number;
}

/** What the daemon has seen of a live session that pi's file does not say. */
interface Live {
  lastLine?: string;
  /** Set when a run settled in an error; a failure pi is still retrying is not one. */
  failure: string | null;
  /** The newest attempt's error, until the run settles and it counts. */
  attemptFailure: string | null;
  detach: () => void;
}

/**
 * Derives each session's inbox row from pi's events, the metadata store and
 * pi's session store, and tells subscribers when a row changes.
 *
 * State is derived: needs you while a dialog waits or the last run failed,
 * running between agent_start and agent_settled, done from when it settled
 * until someone or a rule resolves it, idle otherwise.
 */
export class Inbox {
  private readonly deps: InboxDeps;
  private readonly now: () => number;
  private readonly live = new Map<string, Live>();
  private readonly listeners = new Set<(change: InboxChange) => void>();
  /** Last row sent per session, so a recompute that changes nothing is silent. */
  private readonly sent = new Map<string, string>();
  private readonly states = new Map<string, InboxState>();
  private readonly tails = new Map<string, { key: string; line: string }>();
  private readonly branches = new Map<string, { at: number; branch: string | null }>();

  constructor(deps: InboxDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  subscribe(listener: (change: InboxChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Follows a session's process for as long as the registry holds it. */
  attach(session: PiSession): void {
    this.live.get(session.id)?.detach();
    const live: Live = { failure: null, attemptFailure: null, detach: () => {} };
    live.detach = session.subscribe((buffered) => this.onEvent(session, live, buffered));
    this.live.set(session.id, live);
    void this.refresh(session.id);
  }

  release(id: string): void {
    this.live.get(id)?.detach();
    this.live.delete(id);
    void this.refresh(id);
  }

  /** The session needs no more attention, for a failure as for a finished run. */
  async resolve(id: string): Promise<void> {
    const live = this.live.get(id);
    if (live) live.failure = null;
    this.deps.metadata.resolve(id);
    await this.refresh(id);
  }

  /** Every row, newest first; archived only when asked for. */
  async rows(includeArchived = false): Promise<SessionRow[]> {
    const ids = new Set<string>();
    for (const meta of this.deps.metadata.all()) ids.add(meta.id);
    for (const info of this.deps.registry.list()) ids.add(info.id);
    const cutoff = this.now() - STORE_WINDOW_MS;
    const page = await this.deps.index.list({ limit: STORE_LIMIT });
    for (const record of page.sessions) if (record.activeAt >= cutoff) ids.add(record.id);

    const rows: SessionRow[] = [];
    for (const id of ids) {
      const row = await this.row(id);
      if (!row) continue;
      this.remember(row);
      if (row.archived && !includeArchived) continue;
      rows.push(row);
    }
    return rows.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Recomputes one row and announces it when it changed. */
  async refresh(id: string): Promise<SessionRow | undefined> {
    const row = await this.row(id);
    if (!row) {
      if (this.sent.delete(id)) this.emit({ type: "remove", id });
      this.states.delete(id);
      return undefined;
    }
    const json = JSON.stringify(row);
    if (this.sent.get(id) === json) return row;
    this.noticeTransition(row);
    this.remember(row);
    this.emit({ type: "upsert", row });
    return row;
  }

  /** pi's store changed on disk: the TUI, or a session of ours writing. */
  async filesChanged(paths: string[]): Promise<void> {
    for (const path of paths) {
      this.deps.index.invalidate(path);
      const record = await this.deps.index.recordAt(path);
      if (record) await this.refresh(record.id);
    }
  }

  private remember(row: SessionRow): void {
    this.sent.set(row.id, JSON.stringify(row));
    this.states.set(row.id, row.state);
  }

  private emit(change: InboxChange): void {
    for (const listener of this.listeners) listener(change);
  }

  private onEvent(session: PiSession, live: Live, buffered: BufferedEvent): void {
    const event = buffered.event;
    if (event.type === "agent_event") {
      const agent = event.event;
      if (agent.type === "agent_start") {
        // A new run supersedes whatever the last one failed with.
        live.failure = null;
        live.attemptFailure = null;
      } else if (agent.type === "message_end" && agent.message.role === "assistant") {
        live.attemptFailure = turnFailure(agent.message);
        const line = lastLine(agent.message);
        if (line) live.lastLine = line;
      } else if (agent.type === "agent_settled") {
        live.failure = live.attemptFailure;
        const watched = this.deps.watchers(session.id).size > 0;
        // Settling in front of someone is read on arrival.
        const meta = this.deps.metadata.ensure(session.id, { origin: "tui", mode: "plain", cwd: session.info.cwd });
        this.deps.metadata.settled(session.id, this.now());
        if (!live.failure && this.deps.autoResolves?.(meta)) {
          this.deps.metadata.resolve(session.id, this.now() + 1);
        } else if (watched) this.deps.metadata.seen(session.id, this.now() + 1);
      } else if (agent.type !== "message_start" && agent.type !== "turn_end") {
        return;
      }
    } else if (event.type === "extension_ui_request" && event.request.method === "notify") {
      return;
    }
    void this.refresh(session.id);
  }

  /** Needs-you is the one change worth a buzz in a pocket. */
  private noticeTransition(row: SessionRow): void {
    const before = this.states.get(row.id);
    if (row.state !== "needs_you" || before === "needs_you" || !this.deps.push) return;
    const session = this.deps.registry.get(row.id);
    const dialog = session?.pendingDialogs[0];
    const body =
      row.needsReason === "error"
        ? `Failed: ${row.lastLine || "the run ended in an error"}`
        : dialog?.title || dialog?.message || "Waiting for you";
    this.deps.push(
      {
        title: row.title,
        body: body.slice(0, 180),
        url: `/?session=${encodeURIComponent(row.id)}`,
        tag: `session:${row.id}`,
      },
      this.deps.watchers(row.id),
    );
  }

  /** The row as it is now, or nothing for a session that is gone. */
  private async row(id: string): Promise<SessionRow | undefined> {
    const meta = this.deps.metadata.get(id);
    const session = this.deps.registry.get(id);
    const info = session?.info;
    const record = this.deps.index.recordFor(id) ?? (meta || info ? undefined : await this.deps.index.find(id));

    // A Bare session has no file: once its process is gone, so is it.
    if (meta?.mode === "bare" && (!session || info?.status === "disposed")) {
      this.deps.metadata.remove(id);
      return undefined;
    }
    if (!meta && !info && !record) return undefined;

    const cwd = info?.cwd || meta?.cwd || record?.cwd || "";
    const live = this.live.get(id);
    const { state, needsReason } = this.state(meta, session, live);
    const branch = meta?.branch ?? (cwd ? await this.branch(cwd) : null);
    const title = titleOf(info?.name || record?.name, info?.preview || record?.preview, cwd);
    const lastLine = live?.lastLine ?? (record ? await this.tailLine(record) : "") ?? "";
    const updatedAt = Math.max(
      record?.modifiedAt ?? 0,
      info?.updatedAt ?? 0,
      meta?.lastSettledAt ?? 0,
      meta?.createdAt ?? 0,
    );

    const row: SessionRow = {
      id,
      title,
      cwd,
      mode: meta?.mode ?? "plain",
      origin: meta?.origin ?? "tui",
      state,
      archived: meta?.archived ?? false,
      unread: meta ? meta.unread || (meta.lastSettledAt ?? 0) > (meta.lastSeenAt ?? 0) : false,
      lastLine: lastLine.slice(0, LAST_LINE_MAX),
      updatedAt,
    };
    if (branch) row.branch = branch;
    if (meta?.worktreePath) row.worktree = meta.worktreePath;
    if (needsReason) row.needsReason = needsReason;
    if (meta?.source) row.source = meta.source;
    if (meta?.parentId) row.parentId = meta.parentId;
    return row;
  }

  private state(
    meta: SessionMeta | undefined,
    session: PiSession | undefined,
    live: Live | undefined,
  ): { state: InboxState; needsReason?: NeedsReason } {
    if (session && session.pendingDialogs.length > 0) {
      const asking = session.presentation.status.some((s) => s.key === ASK_STATUS_KEY);
      return { state: "needs_you", needsReason: asking ? "ask" : "dialog" };
    }
    // A subagent's failure is reported to its parent, which decides what to do.
    if (live?.failure && !meta?.parentId) return { state: "needs_you", needsReason: "error" };
    const status = session?.info.status;
    if (status === "running") return { state: "running" };
    if (meta?.done) return { state: "done_unread" };
    return { state: "idle" };
  }

  private async branch(cwd: string): Promise<string | null> {
    const cached = this.branches.get(cwd);
    if (cached && this.now() - cached.at < BRANCH_TTL_MS) return cached.branch;
    const branch = await currentBranch(cwd);
    this.branches.set(cwd, { at: this.now(), branch });
    return branch;
  }

  /** Last thing the assistant said, read from the end of pi's file. */
  private async tailLine(record: SessionRecord): Promise<string> {
    const key = `${record.mtimeMs}:${record.size}`;
    const cached = this.tails.get(record.path);
    if (cached?.key === key) return cached.line;
    let line = "";
    try {
      await scanTail(record.path, (entry) => {
        const message = (entry as { message?: AgentMessage }).message;
        if (entry.type !== "message" || message?.role !== "assistant") return false;
        line = lastLine(message) ?? "";
        return line !== "";
      });
    } catch {
      // A file mid-rewrite reads again on its next change.
    }
    this.tails.set(record.path, { key, line });
    return line;
  }
}

/** pi's name for it, else the first line of the first prompt, else the folder. */
function titleOf(name: string | undefined, preview: string | undefined, cwd: string): string {
  const named = name?.trim();
  if (named) return named;
  const first = preview?.split("\n").find((l) => l.trim())?.trim();
  if (first) return first.slice(0, 200);
  return basename(cwd) || "New session";
}

/** The last non-empty line of an assistant's prose, flattened for a list row. */
function lastLine(message: AgentMessage): string | undefined {
  const failure = turnFailure(message);
  if (failure) return failure.slice(0, LAST_LINE_MAX);
  const text = messageText(message);
  const line = text
    .split("\n")
    .map((l) => l.replace(/[`*_#>]/g, "").trim())
    .filter(Boolean)
    .at(-1);
  if (!line) return undefined;
  return line.length > LAST_LINE_MAX ? `${line.slice(0, LAST_LINE_MAX - 3)}...` : line;
}
