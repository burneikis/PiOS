import type { EditorView } from "@codemirror/view";
import { CodeMirror, Vim } from "@replit/codemirror-vim";

/** Where the vim library strays from vim. These hold for every editor using it. */

/** The motions after which `j`, `k`, `gj` and `gk` go on as far across as before. */
const KEEP = ["moveByLines", "moveByDisplayLines", "moveByScroll", "moveToColumn", "moveToEol"];
const keeps = (motions: Record<string, unknown>, last: unknown) => KEEP.some((name) => motions[name] === last);

// The library goes to the end of the last line when there is none below, and to
// the start of the first when there is none above. Vim stays put, and an
// operator waiting on it does nothing.
Vim.defineMotion("moveByLines", function (this: Record<string, unknown>, cm, head, args, vim) {
  if (!keeps(this, vim.lastMotion)) vim.lastHPos = head.ch;
  const by = (args.repeat ?? 1) + (args.repeatOffset ?? 0);
  const line = Math.max(0, Math.min(cm.lastLine(), head.line + (args.forward ? by : -by)));
  if (line === head.line && by !== 0) return undefined;
  if (args.toFirstChar) vim.lastHPos = cm.getLine(line).search(/\S|$/);
  const to = new CodeMirror.Pos(line, vim.lastHPos);
  vim.lastHSPos = cm.charCoords(to, "div").left;
  return to;
});

// The library mistakes the first character of a wrapped row for the end of the
// row above, and won't go up to the very first character.
Vim.defineMotion("moveByDisplayLines", function (this: Record<string, unknown>, cm, head, args, vim) {
  const view = cm.cm6;
  const from = cm.indexFromPos(head);
  const left = view.contentDOM.getBoundingClientRect().left;
  if (!keeps(this, vim.lastMotion)) vim.lastHSPos = (view.coordsAtPos(from, 1)?.left ?? left) - left;
  const first = rowAt(view, from);
  let row = first;
  for (let i = 0; i < (args.repeat ?? 1); i++) {
    if (args.forward ? row.to >= view.state.doc.length : row.from === 0) break;
    // A row ends either at a line break, to step over, or where the next begins.
    row = rowAt(view, args.forward ? (view.state.doc.lineAt(row.to).to === row.to ? row.to + 1 : row.to) : row.from - 1);
  }
  if (row === first) return undefined;
  const past = firstIn(row.from, row.to, (at) => (view.coordsAtPos(at, 1)?.left ?? 0) - left > vim.lastHSPos + 0.5);
  const to = cm.posFromIndex(Math.max(row.from, past - 1));
  vim.lastHPos = to.ch;
  return to;
});

Vim.defineMotion("moveToStartOfDisplayLine", (cm, head) => cm.posFromIndex(rowAt(cm.cm6, cm.indexFromPos(head)).from));

Vim.defineMotion("moveToEndOfDisplayLine", (cm, head) => {
  const { from, to } = rowAt(cm.cm6, cm.indexFromPos(head));
  return cm.posFromIndex(Math.max(from, to - 1));
});
Vim.mapCommand("g$", "motion", "moveToEndOfDisplayLine", { inclusive: true }, {});

/** The row on screen a character is on: a line, or the part of one it wraps into. */
function rowAt(view: EditorView, index: number): { from: number; to: number } {
  const line = view.state.doc.lineAt(index);
  const at = Math.max(line.from, Math.min(index, line.to - 1));
  const here = view.coordsAtPos(at, 1);
  if (!here || line.length === 0) return { from: line.from, to: line.to };
  const half = (here.bottom - here.top) / 2;
  const top = (i: number) => view.coordsAtPos(i, 1)?.top ?? here.top;
  return {
    from: firstIn(line.from, at, (i) => top(i) > here.top - half),
    to: firstIn(at, line.to, (i) => top(i) > here.top + half),
  };
}

/** The first index from `low` the test holds for, given that it holds from there on; else `high`. */
function firstIn(low: number, high: number, test: (index: number) => boolean): number {
  while (low < high) {
    const middle = (low + high) >> 1;
    if (test(middle)) high = middle;
    else low = middle + 1;
  }
  return low;
}

// Deleting several lines at the end of the text, the library leaves an empty
// one behind. The line break to take is then the one before them.
Vim.defineOperator("delete", (cm, args, ranges) => {
  const { anchor, head } = ranges[0]!;
  const register = Vim.getRegisterController();
  const block = Boolean(cm.state.vim?.visualBlock);
  if (block) {
    const text = cm.getSelection();
    cm.replaceSelections(ranges.map(() => ""));
    register.pushText(args.registerName, "delete", text, args.linewise, true);
    return earlier(anchor, head);
  }
  const text = cm.getRange(anchor, head);
  const above = args.linewise && head.line > cm.lastLine() && anchor.line > 0;
  cm.replaceRange("", above ? new CodeMirror.Pos(anchor.line - 1, cm.getLine(anchor.line - 1).length) : anchor, head);
  register.pushText(args.registerName, "delete", text, args.linewise, false);
  const line = Math.min(anchor.line, cm.lastLine());
  const left = cm.getLine(line);
  return new CodeMirror.Pos(line, args.linewise ? left.search(/\S|$/) : Math.max(0, Math.min(anchor.ch, left.length - 1)));
});

function earlier<P extends { line: number; ch: number }>(a: P, b: P): P {
  return a.line < b.line || (a.line === b.line && a.ch < b.ch) ? a : b;
}

// `*` and `+` are both the clipboard. Over plain http there is none to be had,
// and the library throws at `+`, so there both are a register like any other.
const [missing, instead] = navigator.clipboard ? ["*", "+"] : ["+", "*"];
for (const context of ["normal", "visual"]) Vim.noremap(`"${missing}`, `"${instead}`, context);
