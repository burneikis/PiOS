import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { Annotation, Compartment, EditorState, Prec } from "@codemirror/state";
import { drawSelection, EditorView, keymap, placeholder as placeholderText } from "@codemirror/view";
import { getCM, Vim, vim } from "@replit/codemirror-vim";
import { useEffect, useLayoutEffect, useRef, type Ref } from "react";
import type { MessageField } from "./composer.tsx";

/** On text put in by the composer, which needs no telling of it. */
const given = Annotation.define<boolean>();

/**
 * The composer's field with vim keys: CodeMirror in place of the textarea, in
 * a chunk of its own that only a computer with the setting on downloads.
 *
 * It opens in insert mode, so a message is typed as ever until Escape.
 */
export default function VimField({ text, placeholder, focus, field, onEdit, onCaret, onMode }: {
  text: string;
  placeholder: string;
  /** Take the keyboard from the textarea this replaced. */
  focus: boolean;
  field: Ref<MessageField>;
  onEdit: (text: string, caret: number) => void;
  /** The caret moved without the text changing. */
  onCaret: (caret: number) => void;
  /** Null while inserting, when the field is like any other. */
  onMode: (mode: string | null) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const hint = useRef(new Compartment());
  // In refs, so a new callback never rebuilds the editor and drops its undo.
  const told = useRef({ onEdit, onCaret, onMode });
  told.current = { onEdit, onCaret, onMode };

  // Layout effects: the composer measures the field in its own, which runs after.
  useLayoutEffect(() => {
    const instance = new EditorView({ parent: host.current! });
    view.current = instance;
    start(instance, text);
    if (focus) instance.focus();

    const handle: MessageField = {
      focus: () => instance.focus(),
      setCaret: (at) => instance.dispatch({ selection: { anchor: Math.min(at, instance.state.doc.length) }, scrollIntoView: true }),
      wraps: () => {
        // Not the editor's own measure, which it has yet to take on the first layout.
        const line = parseFloat(getComputedStyle(instance.contentDOM).lineHeight);
        return instance.contentDOM.scrollHeight - PADDING > line * 1.5;
      },
      idle: () => idle(instance),
    };
    if (typeof field === "function") field(handle);
    else if (field) field.current = handle;
    return () => {
      if (typeof field === "function") field(null);
      else if (field) field.current = null;
      told.current.onMode(null);
      view.current = null;
      instance.destroy();
    };
  }, []);

  /** A fresh editor on `doc`, with nothing to undo, ready to type at its end. */
  function start(instance: EditorView, doc: string) {
    instance.setState(
      EditorState.create({
        doc,
        selection: { anchor: doc.length },
        extensions: [
          // Before vim's own theme, which claims the same precedence for its colours.
          Prec.highest(theme),
          // What a command had to say goes with the next key, as in vim.
          EditorView.domEventHandlers({
            keydown: (_event, editor) => getCM(editor)?.state.currentNotificationClose?.(),
          }),
          vim(),
          history(),
          // Visual mode is drawn, not selected, so the block cursor can sit in it.
          drawSelection(),
          keymap.of([...defaultKeymap, ...historyKeymap]),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ "aria-label": placeholder, spellcheck: "true" }),
          hint.current.of(placeholderText(placeholder)),
          EditorView.updateListener.of((update) => {
            if (update.transactions.some((tr) => tr.annotation(given))) return;
            const caret = update.state.selection.main.head;
            if (update.docChanged) told.current.onEdit(update.state.doc.toString(), caret);
            else if (update.selectionSet) told.current.onCaret(caret);
          }),
        ],
      }),
    );
    getCM(instance)?.on("vim-mode-change", ({ mode, subMode }: { mode: string; subMode?: string }) => {
      told.current.onMode(mode === "insert" ? null : subMode ? `${mode} ${subMode === "linewise" ? "line" : "block"}` : mode);
    });
    insertMode(instance);
  }

  // The text changed from outside: a message sent, a draft brought back, a
  // completion picked. Either way the next thing is to type.
  useLayoutEffect(() => {
    const instance = view.current;
    if (!instance || instance.state.doc.toString() === text) return;
    if (text === "") {
      // Sent. Undo must not bring the message back a piece at a time.
      const focused = instance.hasFocus;
      start(instance, "");
      if (focused) instance.focus();
      return;
    }
    instance.dispatch({
      changes: { from: 0, to: instance.state.doc.length, insert: text },
      selection: { anchor: text.length },
      annotations: given.of(true),
      scrollIntoView: true,
    });
    insertMode(instance);
  }, [text]);

  useEffect(() => {
    view.current?.dispatch({ effects: hint.current.reconfigure(placeholderText(placeholder)) });
  }, [placeholder]);

  return <div ref={host} />;
}

function insertMode(view: EditorView): void {
  const editor = getCM(view);
  if (!editor || editor.state.vim?.insertMode) return;
  Vim.handleKey(editor, "<Esc>", "api");
  Vim.handleKey(editor, "i", "api");
  // Normal mode kept the caret on the last character, not after it.
  view.dispatch({ selection: { anchor: view.state.doc.length }, annotations: given.of(true) });
}

/** In normal mode with no command begun, so Enter and Escape are free. */
function idle(view: EditorView): boolean {
  const state = getCM(view)?.state.vim;
  return Boolean(state && !state.insertMode && !state.visualMode && !state.status);
}

const PADDING = 12;

const theme = EditorView.theme(
  {
    "&": { backgroundColor: "transparent", color: "var(--text)" },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": {
      fontFamily: "inherit",
      lineHeight: "inherit",
      maxHeight: "calc(var(--app-height) * 0.4)",
      overflowY: "auto",
      position: "relative",
    },
    ".cm-content": { padding: `${PADDING / 2}px 0`, caretColor: "var(--accent)" },
    ".cm-line": { padding: "0 8px" },
    ".cm-placeholder": { color: "var(--muted)" },
    ".cm-cursor": { borderLeftColor: "var(--accent)" },
    ".cm-fat-cursor": { background: "var(--accent)", color: "var(--on-accent) !important" },
    "&:not(.cm-focused) .cm-fat-cursor": { background: "none", outline: "1px solid var(--accent)" },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground": {
      backgroundColor: "#31506e",
    },
    ".cm-searchMatch": { backgroundColor: "#6b5520" },
    ".cm-vim-panel": { padding: "0", fontFamily: "inherit", minHeight: "0", alignItems: "center" },
    ".cm-vim-panel input": { color: "var(--text)", font: "inherit", minHeight: "0", padding: "0", width: "min(50ch, 50vw)" },
    // The library colours its own messages inline.
    ".cm-vim-message": { color: "var(--warn) !important" },
  },
  { dark: true },
);
