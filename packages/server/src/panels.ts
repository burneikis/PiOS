import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import type { ClientFrame, PanelItem, PanelItemKind, PanelLayout, PanelTab } from "@pios/protocol";
import { readTextFile, writeTextFile } from "./file-edit.ts";
import { gitDiffFromHead } from "./git.ts";
import { layoutOrDefault, type MetadataStore, type PanelItemRow } from "./metadata.ts";
import { containedPath } from "./paths.ts";

export type PanelRequest = Omit<Extract<ClientFrame, { type: "panel" }>, "v" | "type" | "commandId">;

/** The caller's mistake, worded for a model or a person to correct. */
export class PanelRequestError extends Error {}

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const BROWSER = "browser";
const TITLE_CHARS = 60;

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

export type PanelWrite = { ok: true; etag: string } | { ok: false; error: "not_found" | "conflict" | "too_large" };

export interface PanelsDeps {
  metadata: MetadataStore;
  cwdOf(sessionId: string): Promise<string | undefined>;
  /** Tells every client that has the session open about its new layout. */
  announce(sessionId: string): void;
}

/**
 * What a session's panel shows besides its fixed tabs.
 *
 * The daemon owns the items and a layout only arranges them, so a client
 * saving an older layout cannot drop a tab the agent just opened. A client
 * asks for an item by tab, never by path: the paths are the ones shown here.
 */
export class Panels {
  private readonly deps: PanelsDeps;

  constructor(deps: PanelsDeps) {
    this.deps = deps;
  }

  /**
   * Opens, updates or closes a tab and returns its id. `anywhere` lets the
   * path leave the session's folder, for callers already on this machine.
   */
  async handle(request: PanelRequest, anywhere: boolean): Promise<string> {
    const { sessionId, tabId } = request;
    const tab =
      request.action === "close" ? this.close(sessionId, tabId) : await this.show(request, anywhere);
    this.deps.announce(sessionId);
    return tab;
  }

  /** The stored arrangement, with a tab for every item and none without one. */
  layout(sessionId: string): PanelLayout {
    const { metadata } = this.deps;
    return arrange(layoutOrDefault(metadata.get(sessionId)), metadata.panelItems(sessionId));
  }

  async read(sessionId: string, tabId: string, knownEtag: string | null): Promise<PanelItem | null> {
    const row = this.deps.metadata.panelItems(sessionId).find((item) => item.id === tabId);
    if (!row) return null;
    const cwd = (await this.deps.cwdOf(sessionId)) ?? "/";
    const etag = await etagOf(row);
    const item: PanelItem = {
      kind: row.kind,
      title: row.title,
      etag,
      ...(row.path ? { path: shownPath(cwd, row.path) } : {}),
      ...(row.line ? { line: row.line } : {}),
    };
    // A working-tree diff changes without its path doing so.
    const live = row.kind === "diff" && row.path && !isPatch(row.path);
    if (!live && etag === knownEtag) return { ...item, unchanged: true };
    const content = await contentOf(row, cwd);
    if (!live) return { ...item, ...content };
    const diffTag = createHash("sha256").update(etag).update(content.text ?? "").digest("hex");
    return { ...item, etag: diffTag, ...(diffTag === knownEtag ? { unchanged: true } : content) };
  }

  /**
   * Saves a file tab. `etag` is the one its text was read with, or `*` to
   * overwrite whatever is there: a file that changed since, most likely by
   * the agent, is a conflict for the user to settle. Line endings and the
   * last newline stay as the file has them.
   */
  async write(sessionId: string, tabId: string, text: string, etag: string): Promise<PanelWrite> {
    const row = this.deps.metadata.panelItems(sessionId).find((item) => item.id === tabId);
    if (!row?.path || row.kind !== "file") return { ok: false, error: "not_found" };
    if (etag !== "*" && fileTag(etag) !== fileTag(await etagOf(row))) return { ok: false, error: "conflict" };
    const current = await readTextFile(row.path);
    const endsInNewline = !current || current.bytes === 0 || current.trailingNewline;
    const outcome = await writeTextFile(row.path, endsInNewline ? `${text}\n` : text, {
      ifMatch: "*",
      eol: current?.eol,
    });
    if (!outcome.ok) return { ok: false, error: "too_large" };
    return { ok: true, etag: await etagOf(row) };
  }

  private close(sessionId: string, tabId: string | undefined): string {
    if (!tabId || !this.deps.metadata.removePanelItem(sessionId, tabId)) {
      throw new PanelRequestError(`no tab ${tabId ?? "given"}`);
    }
    return tabId;
  }

  private async show(request: PanelRequest, anywhere: boolean): Promise<string> {
    const { sessionId } = request;
    const cwd = await this.deps.cwdOf(sessionId);
    if (!cwd) throw new PanelRequestError(`no session ${sessionId}`);
    if (request.kind === "url") return this.browse(sessionId, request.path ?? request.content);

    const items = this.deps.metadata.panelItems(sessionId);
    const updated = request.tabId ? items.find((item) => item.id === request.tabId) : undefined;
    if (request.tabId && !updated) throw new PanelRequestError(`no tab ${request.tabId}`);
    if (!request.path && request.content === undefined) throw new PanelRequestError("give content or a path");

    const place = request.path ? await locate(cwd, request.path, anywhere) : undefined;
    const kind = request.kind ?? updated?.kind ?? kindOf(place?.path);
    if (kind === "image" && !place) throw new PanelRequestError("an image needs a path");
    if (place?.directory && kind !== "diff") throw new PanelRequestError(`${request.path} is a directory`);
    // Showing a file again goes back to its tab.
    const again = place && items.find((item) => item.kind === kind && item.path === place.path);
    const target = updated ?? again;
    const id = this.deps.metadata.putPanelItem(sessionId, {
      id: target?.id,
      kind,
      title: request.title ?? target?.title ?? titleOf(kind, place, request.content),
      path: place?.path ?? null,
      line: place?.line ?? null,
      content: place ? null : request.content!,
    });
    if (!updated) this.activate(sessionId, id);
    return id;
  }

  private browse(sessionId: string, url: string | undefined): string {
    if (!url) throw new PanelRequestError("give the url as path");
    const layout = this.layout(sessionId);
    const browser = { id: BROWSER, kind: BROWSER, state: { url } };
    const tabs = layout.tabs.some((tab) => tab.kind === BROWSER)
      ? layout.tabs.map((tab) => (tab.kind === BROWSER ? { ...tab, state: { ...tab.state, url } } : tab))
      : [...layout.tabs, browser];
    const active = tabs.find((tab) => tab.kind === BROWSER)!.id;
    this.deps.metadata.setPanelLayout(sessionId, { ...layout, tabs, active });
    return active;
  }

  private activate(sessionId: string, tabId: string): void {
    this.deps.metadata.setPanelLayout(sessionId, { ...this.layout(sessionId), active: tabId });
  }
}

const ITEM_KINDS = new Set<string>(["markdown", "file", "diff", "image", "output"] satisfies PanelItemKind[]);

function arrange(layout: PanelLayout, items: PanelItemRow[]): PanelLayout {
  const unplaced = new Map(items.map((item) => [item.id, item]));
  const tabs: PanelTab[] = [];
  for (const tab of layout.tabs) {
    const item = unplaced.get(tab.id);
    unplaced.delete(tab.id);
    if (item) tabs.push(tabFor(item));
    else if (!ITEM_KINDS.has(tab.kind)) tabs.push(tab);
  }
  tabs.push(...[...unplaced.values()].map(tabFor));
  const active = tabs.some((tab) => tab.id === layout.active) ? layout.active : (tabs[0]?.id ?? null);
  return { ...layout, tabs, active };
}

function tabFor({ id, kind, title }: PanelItemRow): PanelTab {
  return { id, kind, state: { title } };
}

interface Place {
  path: string;
  line?: number;
  directory: boolean;
}

/** `src/a.rs`, or `src/a.rs:54` for a place in it. */
async function locate(cwd: string, given: string, anywhere: boolean): Promise<Place> {
  const [, bare, line] = /^(.+?):(\d+)$/.exec(given) ?? [];
  const candidates = bare ? [{ path: given }, { path: bare, line: Number(line) }] : [{ path: given }];
  for (const candidate of candidates) {
    const path = anywhere ? resolve(cwd, candidate.path) : containedPath(cwd, candidate.path);
    const info = path ? await stat(path).catch(() => null) : null;
    if (path && info) return { ...candidate, path, directory: info.isDirectory() };
  }
  throw new PanelRequestError(`no file ${given}`);
}

function kindOf(path: string | undefined): PanelItemKind {
  if (!path) return "markdown";
  const extension = extname(path).toLowerCase();
  if (extension === ".md") return "markdown";
  if (extension in IMAGE_TYPES) return "image";
  return isPatch(path) ? "diff" : "file";
}

function isPatch(path: string): boolean {
  return /\.(diff|patch)$/i.test(path);
}

function titleOf(kind: PanelItemKind, place: Place | undefined, content: string | undefined): string {
  if (place) return place.directory ? "Changes" : basename(place.path);
  const heading = kind === "markdown" ? /^#+\s+(.+)$/m.exec(content ?? "")?.[1] : undefined;
  return (heading ?? kind).trim().slice(0, TITLE_CHARS);
}

function shownPath(cwd: string, path: string): string {
  const inside = relative(cwd, path);
  return inside.startsWith("..") || isAbsolute(inside) ? path : inside || ".";
}

async function etagOf(row: PanelItemRow): Promise<string> {
  const info = row.path ? await stat(row.path).catch(() => null) : null;
  return `${row.updatedAt}/${info ? `${info.mtimeMs}:${info.size}` : "-"}`;
}

/** The part of an etag that speaks of the file rather than the tab. */
function fileTag(etag: string): string | undefined {
  return etag.split("/")[1];
}

type Content = Pick<PanelItem, "text" | "image" | "problem">;

async function contentOf(row: PanelItemRow, cwd: string): Promise<Content> {
  if (!row.path) return { text: row.content ?? "" };
  if (row.kind === "image") return imageOf(row.path);
  if (row.kind === "diff" && !isPatch(row.path)) {
    return gitDiffFromHead(cwd, row.path).then(
      (text) => ({ text }),
      (error: Error) => ({ problem: error.message }),
    );
  }
  const file = await readTextFile(row.path);
  if (!file) return { problem: "The file is gone." };
  if (file.reason === "binary") return { problem: "This is a binary file." };
  return { text: file.text, ...(file.reason ? { problem: "Too large to show whole: this is its start." } : {}) };
}

async function imageOf(path: string): Promise<Content> {
  const mediaType = IMAGE_TYPES[extname(path).toLowerCase()];
  if (!mediaType) return { problem: "This is not an image picode can show." };
  const info = await stat(path).catch(() => null);
  if (!info) return { problem: "The file is gone." };
  if (info.size > MAX_IMAGE_BYTES) return { problem: "This image is too large to show." };
  return { image: { mediaType, data: (await readFile(path)).toString("base64") } };
}
