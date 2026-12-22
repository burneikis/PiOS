import { z } from "zod";

/**
 * A mode is only a set of pi flags at spawn; nothing else differs between
 * sessions. Fixed for the life of the session, because pi reads them once.
 */
export const SessionModeSchema = z.enum(["full", "plain", "bare"]);
export type SessionMode = z.infer<typeof SessionModeSchema>;

/** Who started the session. Sessions found only in pi's store are `tui`. */
export const SessionOriginSchema = z.enum(["alex", "tui", "subagent", "schedule", "hook"]);
export type SessionOrigin = z.infer<typeof SessionOriginSchema>;

/** In sort order: what needs Alex first. Archived is a flag, not a state. */
export const InboxStateSchema = z.enum(["needs_you", "done_unread", "running", "idle"]);
export type InboxState = z.infer<typeof InboxStateSchema>;

export const NeedsReasonSchema = z.enum(["ask", "dialog", "error"]);
export type NeedsReason = z.infer<typeof NeedsReasonSchema>;

export const LAST_LINE_MAX = 120;

/** One inbox row: everything a list needs without opening the session. */
export const SessionRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  cwd: z.string(),
  branch: z.string().optional(),
  /** The worktree path, when the session runs in one picode made. */
  worktree: z.string().optional(),
  mode: SessionModeSchema,
  origin: SessionOriginSchema,
  /** The external program that started it, for `hook` sessions. */
  source: z.string().optional(),
  state: InboxStateSchema,
  archived: z.boolean(),
  unread: z.boolean(),
  needsReason: NeedsReasonSchema.optional(),
  lastLine: z.string().max(LAST_LINE_MAX),
  parentId: z.string().optional(),
  /** Daemon epoch ms. */
  updatedAt: z.number(),
});
export type SessionRow = z.infer<typeof SessionRowSchema>;

export const AgentActionSchema = z.enum(["spawn", "status", "result", "send", "stop"]);
export type AgentAction = z.infer<typeof AgentActionSchema>;

/** How a subagent stands, as its parent is told. */
export const AgentStateSchema = z.enum(["running", "needs_user", "done", "failed", "stopped"]);
export type AgentState = z.infer<typeof AgentStateSchema>;

export const AgentSummarySchema = z.object({
  sessionId: z.string(),
  title: z.string(),
  state: AgentStateSchema,
});
export type AgentSummary = z.infer<typeof AgentSummarySchema>;

/**
 * One tab in a session's side panel. `state` is the tab's own memory, such
 * as the browser's URL, kept opaque so new tab types need no schema change.
 */
export const PanelTabSchema = z.object({
  id: z.string(),
  kind: z.string(),
  state: z.record(z.string(), z.unknown()).optional(),
});
export type PanelTab = z.infer<typeof PanelTabSchema>;

/** Tabs whose content the daemon keeps, as opposed to git, terminal and browser. */
export const PanelItemKindSchema = z.enum(["markdown", "file", "diff", "image", "output"]);
export type PanelItemKind = z.infer<typeof PanelItemKindSchema>;

/** `GET /panel/item?session=&tab=&etag=`: what such a tab shows right now. */
export const PanelItemSchema = z.object({
  kind: PanelItemKindSchema,
  title: z.string(),
  etag: z.string(),
  /** Set, with no content, when `etag` is the one the client sent. */
  unchanged: z.boolean().optional(),
  /** Relative to the session's folder when inside it. */
  path: z.string().optional(),
  /** Where to look, from 1. */
  line: z.number().optional(),
  text: z.string().optional(),
  image: z.object({ mediaType: z.string(), data: z.string() }).optional(),
  /** Why there is less to see than expected, in a sentence. */
  problem: z.string().optional(),
});
export type PanelItem = z.infer<typeof PanelItemSchema>;

export const PanelLayoutSchema = z.object({
  tabs: z.array(PanelTabSchema),
  /** Id of the active tab, null when the panel has none. */
  active: z.string().nullable(),
  maximized: z.boolean(),
});
export type PanelLayout = z.infer<typeof PanelLayoutSchema>;

/** What a fresh session's panel looks like before anyone changes it. */
export const DEFAULT_PANEL_LAYOUT: PanelLayout = {
  tabs: [
    { id: "terminal", kind: "terminal" },
    { id: "git", kind: "git" },
    { id: "browser", kind: "browser" },
  ],
  active: "git",
  maximized: false,
};

/**
 * An HTTP route carried as a frame, for transports that only carry frames.
 * The local socket has no HTTP beside it, so git and files ride here; the
 * daemon answers it from the same routes a browser calls.
 */
export const HttpRequestSchema = z.object({
  method: z.enum(["GET", "POST"]),
  /** Path and query, e.g. `/git/status?session=...`. */
  path: z.string().startsWith("/"),
  body: z.string().optional(),
});
export type HttpRequest = z.infer<typeof HttpRequestSchema>;

/** Identifies the daemon's machine, for a host list that names it. */
export const HostInfoSchema = z.object({
  name: z.string(),
  platform: z.string(),
  /** True on a connection over the local socket. */
  local: z.boolean(),
});
export type HostInfo = z.infer<typeof HostInfoSchema>;
