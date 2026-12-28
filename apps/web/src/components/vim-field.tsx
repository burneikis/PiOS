import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { Annotation, Compartment, EditorState, Prec } from "@codemirror/state";
import { drawSelection, EditorView, keymap, placeholder as placeholderText } from "@codemirror/view";
import { getCM, Vim, vim } from "@replit/codemirror-vim";
import { useEffect, useLayoutEffect, useRef, type Ref } from "react";
import type { MessageField } from "./composer.tsx";
import "./vim-fixes.ts";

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
  // What was typed here and has yet to come back as `text`. Typing can be
  // ahead of the render, and an echo put in the field would undo the newest.
  const echoes = useRef<string[]>([]);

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
    let replacing: Replacing | null = null;
    instance.setState(
      EditorState.create({
        doc,
        selection: { anchor: doc.length },
        extensions: [
          // Before vim's own theme, which claims the same precedence for its colours.
          Prec.highest(theme),
          // What a command had to say goes with the next key, as in vim.
          EditorView.domEventHandlers({
            keydown: (event, editor) => {
              getCM(editor)?.state.currentNotificationClose?.();
              return changeLines(event, editor) || putBack(event, editor, replacing);
            },
          }),
          vim(),
          history(),
          // Visual mode is drawn, not selected, so the block cursor can sit in it.
          drawSelection(),
          // A block is a selection on each line; a click never adds another.
          EditorState.allowMultipleSelections.of(true),
          EditorView.clickAddsSelectionRange.of(() => false),
          keymap.of([...defaultKeymap, ...historyKeymap]),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ "aria-label": placeholder, spellcheck: "true" }),
          hint.current.of(placeholderText(placeholder)),
          EditorView.updateListener.of((update) => {
            if (update.transactions.some((tr) => tr.annotation(given))) return;
            const caret = update.state.selection.main.head;
            if (update.docChanged) {
              const typed = update.state.doc.toString();
              echoes.current.push(typed);
              told.current.onEdit(typed, caret);
            } else if (update.selectionSet) told.current.onCaret(caret);
          }),
        ],
      }),
    );
    const editor = getCM(instance)!;
    // The library asks past the end after a paste over the last line, which
    // the editor answers with an exception, halfway through the command.
    const position = editor.posFromIndex.bind(editor);
    editor.posFromIndex = (at) => position(Math.min(at, instance.state.doc.length));
    editor.on("vim-mode-change", ({ mode, subMode }: { mode: string; subMode?: string }) => {
      replacing = mode === "replace" ? { text: instance.state.doc.toString(), from: instance.state.selection.main.head } : null;
      told.current.onMode(mode === "insert" ? null : subMode ? `${mode} ${subMode === "linewise" ? "line" : "block"}` : mode);
    });
    insertMode(instance);
  }

  // The text changed from outside: a message sent, a draft brought back, a
  // completion picked. Either way the next thing is to type.
  useLayoutEffect(() => {
    const instance = view.current;
    const echo = echoes.current.lastIndexOf(text);
    echoes.current = echo < 0 ? [] : echoes.current.slice(echo + 1);
    if (!instance || echo >= 0 || instance.state.doc.toString() === text) return;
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

/**
 * Change on whole lines leaves an empty one to type on. The library takes the
 * line break too, except with `R`, which is otherwise the same command.
 */
function changeLines(event: KeyboardEvent, view: EditorView): boolean {
  const editor = getCM(view);
  const vim = editor?.state.vim;
  if (!editor || !vim?.visualLine || !/^[csCS]$/.test(event.key) || event.ctrlKey || event.metaKey || event.altKey) return false;
  // Partway through a command the key is that command's, unless all it has is a register.
  if (!/^(".)?$/.test(vim.status ?? "")) return false;
  Vim.handleKey(editor, "R", "user");
  vim.status = "";
  return true;
}

/** The text when replace mode began, and where. */
interface Replacing {
  text: string;
  from: number;
}

/** Backspace in replace mode, which the library only moves left with. */
function putBack(event: KeyboardEvent, view: EditorView, replacing: Replacing | null): boolean {
  if (!replacing || event.key !== "Backspace") return false;
  const { text, from } = replacing;
  const rest = Array.from(text.slice(from).split("\n", 1)[0]!);
  const after = (typed: string[]) => {
    // A line break goes in between; anything else covers a character, if one is left.
    const covered = rest.slice(0, typed.filter((one) => one !== "\n").length).join("").length;
    return typed.join("") + text.slice(from + covered);
  };
  const now = view.state.doc.toString();
  const typed = Array.from(now.slice(from, view.state.selection.main.head));
  // Moved by hand, or changed some other way: there is no telling what was there.
  if (typed.length === 0 || now !== text.slice(0, from) + after(typed)) return false;
  const left = typed.slice(0, -1);
  view.dispatch({
    changes: { from, to: now.length, insert: after(left) },
    selection: { anchor: from + left.join("").length },
    userEvent: "delete.backward",
  });
  return true;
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
