import type { GitFile } from "@pios/protocol";

/**
 * Changed files as a folder tree, for the changes list.
 *
 * Folders come before files at each level, each group sorted by name. A folder
 * holding nothing but one other folder shares its row (`apps/web/src`), so a
 * deep path does not cost a row per level before reaching a file.
 */

export type TreeRow =
  | { kind: "folder"; key: string; path: string; label: string; depth: number; count: number; open: boolean; rows: TreeRow[] }
  | { kind: "file"; key: string; file: GitFile; label: string; depth: number };

interface Node {
  folders: Map<string, Node>;
  files: GitFile[];
}

function node(): Node {
  return { folders: new Map(), files: [] };
}

function count(n: Node): number {
  let total = n.files.length;
  for (const child of n.folders.values()) total += count(child);
  return total;
}

function name(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Rows for `files`, each folder holding its own; one in `closed` holds none.
 *
 * `closed` holds folder paths (`apps/web/src`), so a fold survives the list
 * changing around it. A rename is placed by its new path and keeps its old
 * one in the label, since that is what changed.
 */
export function fileTree(files: readonly GitFile[], closed: ReadonlySet<string> = new Set()): TreeRow[] {
  const root = node();
  for (const file of files) {
    const parts = file.path.split("/").filter(Boolean);
    let at = root;
    for (const part of parts.slice(0, -1)) {
      let next = at.folders.get(part);
      if (!next) at.folders.set(part, (next = node()));
      at = next;
    }
    at.files.push(file);
  }

  const walk = (at: Node, depth: number, prefix: string): TreeRow[] => {
    const rows: TreeRow[] = [];
    for (const part of [...at.folders.keys()].sort(byName)) {
      let folder = at.folders.get(part)!;
      let label = part;
      while (folder.files.length === 0 && folder.folders.size === 1) {
        const [only, inner] = [...folder.folders][0]!;
        label += `/${only}`;
        folder = inner;
      }
      const path = prefix + label;
      const open = !closed.has(path);
      const inside = open ? walk(folder, depth + 1, `${path}/`) : [];
      rows.push({ kind: "folder", key: `d:${path}`, path, label, depth, count: count(folder), open, rows: inside });
    }
    for (const file of [...at.files].sort((a, b) => byName(name(a.path), name(b.path)))) {
      const label = file.from ? `${file.from} → ${name(file.path)}` : name(file.path);
      rows.push({ kind: "file", key: `f:${file.path}`, file, label, depth });
    }
    return rows;
  };
  return walk(root, 0, "");
}

/** Folds or unfolds `path`, returning a new set so React sees the change. */
export function toggleFolder(closed: ReadonlySet<string>, path: string): Set<string> {
  const next = new Set(closed);
  if (next.has(path)) next.delete(path);
  else next.add(path);
  return next;
}
