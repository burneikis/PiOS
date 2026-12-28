import { Prec, type Extension } from "@codemirror/state";
import { drawSelection, EditorView, ViewPlugin } from "@codemirror/view";
import { getCM, Vim, vim } from "@replit/codemirror-vim";

/**
 * Vim keys for the code editor, a chunk of its own: only a computer with the
 * setting on downloads it.
 */

/** What `:w` and its relatives do to the open file. */
export interface VimHost {
  dirty(): boolean;
  /** Resolves to whether the file reached the machine. */
  save(force: boolean): Promise<boolean>;
  /** Drops the unsaved edits and reads the file again. */
  reload(): Promise<void>;
  /** Leaves the file. Without `discard`, unsaved edits stay on this device. */
  close(discard: boolean): void;
}

type VimEditor = NonNullable<ReturnType<typeof getCM>>;

// The Vim object is one per page while files come and go, so a command finds
// its file through the editor it was typed in.
const hosts = new WeakMap<object, { current: VimHost }>();

const UNSAVED = "Unsaved changes. :w saves them, or add ! to drop them.";

function say(editor: Pick<VimEditor, "openNotification">, message: string): void {
  const line = document.createElement("span");
  line.className = "cm-vim-message";
  line.textContent = message;
  editor.openNotification(line, { bottom: true, duration: 5000 });
}

async function write(host: VimHost, force = false): Promise<boolean> {
  return !host.dirty() || host.save(force);
}

function defineCommand(
  name: string,
  short: string,
  run: (host: VimHost, bang: boolean, refuse: (message: string) => void) => void,
): void {
  Vim.defineEx(name, short, (editor, params) => {
    const host = hosts.get(editor)?.current;
    if (!host) return;
    const args = (params.argString ?? "").trim();
    const refuse = (message: string) => say(editor, message);
    // `:w other.txt` must not quietly write this file instead.
    if (args && args !== "!") return refuse(`:${short} takes no file name here.`);
    run(host, args === "!", refuse);
  });
}

function writeAndClose(host: VimHost, force = false): void {
  void write(host, force).then((saved) => {
    if (saved) host.close(false);
  });
}

defineCommand("write", "w", (host, bang) => void write(host, bang));
defineCommand("wq", "wq", writeAndClose);
defineCommand("xit", "x", writeAndClose);
defineCommand("quit", "q", (host, bang, refuse) => {
  if (host.dirty() && !bang) refuse(UNSAVED);
  else host.close(bang);
});
defineCommand("edit", "e", (host, bang, refuse) => {
  if (host.dirty() && !bang) refuse(UNSAVED);
  else void host.reload();
});

Vim.defineAction("writeAndClose", (editor) => {
  const host = hosts.get(editor)?.current;
  if (host) writeAndClose(host);
});
Vim.defineAction("discardAndClose", (editor) => hosts.get(editor)?.current.close(true));
Vim.mapCommand("ZZ", "action", "writeAndClose", {}, { context: "normal" });
Vim.mapCommand("ZQ", "action", "discardAndClose", {}, { context: "normal" });

/** Goes ahead of every other keymap: what vim does not take falls through. */
export function vimKeys(host: { current: VimHost }): Extension {
  return [
    // Before vim's own theme, which claims the same precedence for its colours.
    Prec.highest(theme),
    vim({ status: true }),
    // Visual mode is drawn, not selected, so the block cursor can sit in it.
    drawSelection(),
    ViewPlugin.define((view) => {
      const editor = getCM(view);
      if (editor) hosts.set(editor, host);
      return {};
    }),
  ];
}

const theme = EditorView.theme(
  {
    ".cm-fat-cursor": { background: "var(--accent)", color: "var(--on-accent) !important" },
    "&:not(.cm-focused) .cm-fat-cursor": { background: "none", outline: "1px solid var(--accent)" },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground": {
      backgroundColor: "#31506e",
    },
    ".cm-searchMatch": { backgroundColor: "#6b5520" },
    ".cm-panels": { backgroundColor: "transparent", color: "var(--muted)" },
    ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--line)" },
    ".cm-vim-panel": {
      alignItems: "center",
      minHeight: "26px",
      padding: "0 4px",
      fontFamily: "var(--mono, ui-monospace, monospace)",
    },
    ".cm-vim-panel input": { color: "var(--text)", font: "inherit" },
    // The library colours its own messages inline.
    ".cm-vim-message": { color: "var(--warn) !important" },
  },
  { dark: true },
);
