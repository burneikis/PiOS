import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_PANEL_LAYOUT,
  PanelLayoutSchema,
  type PanelItemKind,
  type PanelLayout,
  type SessionMode,
  type SessionOrigin,
} from "@pios/protocol";

/**
 * picode's own facts about a session, keyed by pi's session id.
 *
 * Never the conversation: pi's JSONL is the transcript, and anything here,
 * including what an agent put in the panel, can be lost without losing a word
 * of it. `cwd` and `branch` are kept
 * because a worktree session's folder is picode's doing, not pi's.
 */
export interface SessionMeta {
  id: string;
  origin: SessionOrigin;
  parentId: string | null;
  /** The external program whose event started it, and that program's name for the topic. */
  source: string | null;
  key: string | null;
  mode: SessionMode;
  cwd: string | null;
  branch: string | null;
  worktreePath: string | null;
  /**
   * Project trust decided when picode started it. A worktree is a folder pi
   * has never been asked about, so it inherits its repository's answer.
   */
  trusted: boolean | null;
  unread: boolean;
  archived: boolean;
  /** A run finished and nobody resolved it yet. */
  done: boolean;
  lastSettledAt: number | null;
  lastSeenAt: number | null;
  panelLayout: PanelLayout | null;
  createdAt: number;
  updatedAt: number;
}

/** Something shown in a session's panel: a file by path, or text kept here. */
export interface PanelItemRow {
  id: string;
  kind: PanelItemKind;
  title: string;
  path: string | null;
  line: number | null;
  content: string | null;
  updatedAt: number;
}

/** Far longer than any caller keeps retrying an event. */
const DELIVERY_TTL_MS = 90 * 24 * 60 * 60_000;

/** Each entry moves the schema one version forward; never edit a shipped one. */
const MIGRATIONS: string[] = [
  `CREATE TABLE sessions (
     id TEXT PRIMARY KEY,
     origin TEXT NOT NULL,
     parent_id TEXT,
     mode TEXT NOT NULL,
     worktree_path TEXT,
     unread INTEGER NOT NULL DEFAULT 0,
     archived INTEGER NOT NULL DEFAULT 0,
     last_settled_at INTEGER,
     last_seen_at INTEGER,
     panel_layout TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   )`,
  `ALTER TABLE sessions ADD COLUMN cwd TEXT;
   ALTER TABLE sessions ADD COLUMN branch TEXT;
   ALTER TABLE sessions ADD COLUMN trusted INTEGER`,
  `ALTER TABLE sessions ADD COLUMN source TEXT;
   ALTER TABLE sessions ADD COLUMN key TEXT;
   CREATE INDEX sessions_by_key ON sessions (source, key);
   CREATE TABLE trigger_deliveries (
     source TEXT NOT NULL,
     event_id TEXT NOT NULL,
     session_id TEXT NOT NULL,
     delivered_at INTEGER NOT NULL,
     PRIMARY KEY (source, event_id)
   )`,
  // AUTOINCREMENT: a closed tab's id must never come to mean another one.
  `CREATE TABLE panel_items (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     session_id TEXT NOT NULL,
     kind TEXT NOT NULL,
     title TEXT NOT NULL,
     path TEXT,
     line INTEGER,
     content TEXT,
     updated_at INTEGER NOT NULL
   );
   CREATE INDEX panel_items_by_session ON panel_items (session_id)`,
  // Until now, looking at a finished session was resolving it.
  `ALTER TABLE sessions ADD COLUMN done INTEGER NOT NULL DEFAULT 0;
   UPDATE sessions SET done = 1
     WHERE unread = 1 OR COALESCE(last_settled_at, 0) > COALESCE(last_seen_at, 0)`,
];

interface Row {
  id: string;
  origin: string;
  parent_id: string | null;
  source: string | null;
  key: string | null;
  mode: string;
  cwd: string | null;
  branch: string | null;
  worktree_path: string | null;
  trusted: number | null;
  unread: number;
  archived: number;
  done: number;
  last_settled_at: number | null;
  last_seen_at: number | null;
  panel_layout: string | null;
  created_at: number;
  updated_at: number;
}

export class MetadataStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(path: string, options: { now?: () => number } = {}) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.now = options.now ?? Date.now;
    // A second daemon on the same file, briefly during a restart, waits
    // rather than failing a write.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 2000;");
    this.migrate();
  }

  get version(): number {
    return (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  }

  private migrate(): void {
    const from = this.version;
    if (from > MIGRATIONS.length) {
      throw new Error(`picode.db is schema v${from}, newer than this daemon (v${MIGRATIONS.length})`);
    }
    for (let v = from; v < MIGRATIONS.length; v++) {
      this.db.exec("BEGIN");
      try {
        this.db.exec(MIGRATIONS[v]!);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
  }

  get(id: string): SessionMeta | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as Row | undefined;
    return row ? fromRow(row) : undefined;
  }

  all(): SessionMeta[] {
    return (this.db.prepare("SELECT * FROM sessions").all() as unknown as Row[]).map(fromRow);
  }

  /** Inserts the row a new session starts with; an existing one is kept. */
  create(meta: {
    id: string;
    origin: SessionOrigin;
    mode: SessionMode;
    cwd: string;
    branch?: string | null;
    worktreePath?: string | null;
    parentId?: string | null;
    trusted?: boolean | null;
    source?: string | null;
    key?: string | null;
  }): SessionMeta {
    const now = this.now();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO sessions
           (id, origin, parent_id, mode, cwd, branch, worktree_path, trusted, source, key, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        meta.id,
        meta.origin,
        meta.parentId ?? null,
        meta.mode,
        meta.cwd,
        meta.branch ?? null,
        meta.worktreePath ?? null,
        meta.trusted === undefined || meta.trusted === null ? null : meta.trusted ? 1 : 0,
        meta.source ?? null,
        meta.key ?? null,
        now,
        now,
      );
    return this.get(meta.id)!;
  }

  /**
   * A session first seen running here (e.g. a TUI session prompted from
   * picode) gets a row so its unread and archive state can be kept.
   */
  ensure(id: string, defaults: { origin: SessionOrigin; mode: SessionMode; cwd: string }): SessionMeta {
    return this.get(id) ?? this.create({ id, ...defaults });
  }

  /** The newest session an external program started for this topic. */
  findByKey(source: string, key: string): SessionMeta | undefined {
    const row = this.db
      .prepare("SELECT * FROM sessions WHERE source = ? AND key = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(source, key) as Row | undefined;
    return row ? fromRow(row) : undefined;
  }

  /** Oldest first. */
  childrenOf(parentId: string): SessionMeta[] {
    const rows = this.db.prepare("SELECT * FROM sessions WHERE parent_id = ? ORDER BY created_at, rowid").all(parentId);
    return (rows as unknown as Row[]).map(fromRow);
  }

  /** The session an external event already reached. */
  deliveredTo(source: string, eventId: string): string | undefined {
    const row = this.db
      .prepare("SELECT session_id FROM trigger_deliveries WHERE source = ? AND event_id = ?")
      .get(source, eventId) as { session_id: string } | undefined;
    return row?.session_id;
  }

  recordDelivery(source: string, eventId: string, sessionId: string): void {
    const now = this.now();
    this.db.prepare("DELETE FROM trigger_deliveries WHERE delivered_at < ?").run(now - DELIVERY_TTL_MS);
    this.db
      .prepare("INSERT OR IGNORE INTO trigger_deliveries (source, event_id, session_id, delivered_at) VALUES (?, ?, ?, ?)")
      .run(source, eventId, sessionId, now);
  }

  setArchived(id: string, archived: boolean): void {
    this.update(id, "archived = ?", archived ? 1 : 0);
  }

  setUnread(id: string, unread: boolean): void {
    this.update(id, unread ? "unread = 1, done = 1" : "unread = 0");
  }

  settled(id: string, at = this.now()): void {
    this.update(id, "last_settled_at = ?, done = 1", at);
  }

  resolve(id: string, at = this.now()): void {
    this.update(id, "done = 0, unread = 0, last_seen_at = ?", at);
  }

  /** Opening a session reads it: the explicit unread mark goes too. */
  seen(id: string, at = this.now()): void {
    this.update(id, "last_seen_at = ?, unread = 0", at);
  }

  setPanelLayout(id: string, layout: PanelLayout): void {
    this.update(id, "panel_layout = ?", JSON.stringify(layout));
  }

  /** Oldest first. */
  panelItems(sessionId: string): PanelItemRow[] {
    const rows = this.db
      .prepare(
        `SELECT 'p' || id AS id, kind, title, path, line, content, updated_at AS updatedAt
         FROM panel_items WHERE session_id = ? ORDER BY panel_items.id`,
      )
      .all(sessionId);
    return rows as unknown as PanelItemRow[];
  }

  /** Replaces the item with this id, or adds one without, and returns its id. */
  putPanelItem(sessionId: string, item: Omit<PanelItemRow, "id" | "updatedAt"> & { id?: string }): string {
    const values = [item.kind, item.title, item.path, item.line, item.content, this.now()];
    if (item.id) {
      this.db
        .prepare(
          `UPDATE panel_items SET kind = ?, title = ?, path = ?, line = ?, content = ?, updated_at = ?
           WHERE id = ? AND session_id = ?`,
        )
        .run(...values, rowIdOf(item.id), sessionId);
      return item.id;
    }
    const { lastInsertRowid } = this.db
      .prepare(
        "INSERT INTO panel_items (kind, title, path, line, content, updated_at, session_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(...values, sessionId);
    return `p${lastInsertRowid}`;
  }

  removePanelItem(sessionId: string, id: string): boolean {
    const { changes } = this.db
      .prepare("DELETE FROM panel_items WHERE id = ? AND session_id = ?")
      .run(rowIdOf(id), sessionId);
    return changes > 0;
  }

  remove(id: string): void {
    this.db.prepare("DELETE FROM panel_items WHERE session_id = ?").run(id);
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  close(): void {
    this.db.close();
  }

  private update(id: string, assignments: string, ...values: (string | number | null)[]): void {
    this.db
      .prepare(`UPDATE sessions SET ${assignments}, updated_at = ? WHERE id = ?`)
      .run(...values, this.now(), id);
  }
}

/** `p12` is row 12; anything else is no row. */
function rowIdOf(itemId: string): number {
  return Number(/^p(\d+)$/.exec(itemId)?.[1] ?? -1);
}

function fromRow(row: Row): SessionMeta {
  return {
    id: row.id,
    origin: row.origin as SessionOrigin,
    parentId: row.parent_id,
    source: row.source,
    key: row.key,
    mode: row.mode as SessionMode,
    cwd: row.cwd,
    branch: row.branch,
    worktreePath: row.worktree_path,
    trusted: row.trusted === null ? null : row.trusted === 1,
    unread: row.unread === 1,
    archived: row.archived === 1,
    done: row.done === 1,
    lastSettledAt: row.last_settled_at,
    lastSeenAt: row.last_seen_at,
    panelLayout: parseLayout(row.panel_layout),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** A layout written by an older or newer client degrades to the default. */
function parseLayout(raw: string | null): PanelLayout | null {
  if (!raw) return null;
  try {
    const parsed = PanelLayoutSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function layoutOrDefault(meta: SessionMeta | undefined): PanelLayout {
  return meta?.panelLayout ?? DEFAULT_PANEL_LAYOUT;
}
