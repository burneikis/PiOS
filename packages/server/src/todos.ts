import { readFileSync } from "node:fs";
import { TODO_CHARS, TodoSchema, type Todo, type TodoChange } from "@pios/protocol";
import { writePrivateJson } from "./private-file.ts";

const VERSION = 1;
/** Ticked todos leave the list after a week, so it stays short and its numbers small. */
const KEEP_DONE_MS = 7 * 24 * 60 * 60_000;

/** The user's todo list on this machine, in the order it was written. */
export class TodoStore {
  private readonly path: string;
  private readonly onChange: () => void;
  private readonly now: () => number;
  private todos: Todo[];
  /** Ticked ones that have left the list. Kept on disk only: they are the user's words. */
  private past: Todo[];

  constructor(path: string, options: { onChange?: () => void; now?: () => number } = {}) {
    this.path = path;
    this.onChange = options.onChange ?? (() => {});
    this.now = options.now ?? Date.now;
    ({ todos: this.todos, past: this.past } = read(path));
  }

  list(): Todo[] {
    const old = this.todos.filter((todo) => todo.done && this.now() - (todo.doneAt ?? 0) > KEEP_DONE_MS);
    if (old.length) {
      this.todos = this.todos.filter((todo) => !old.includes(todo));
      this.past.push(...old);
      this.save();
    }
    return this.todos;
  }

  get(number: number): Todo | undefined {
    return this.list().find((todo) => todo.number === number);
  }

  /** Makes a change whole or not at all, and says which todos it touched. */
  apply(change: TodoChange): { changed: Todo[] } | { error: string } {
    const next = this.list().map((todo) => ({ ...todo }));
    const changed: Todo[] = [];
    const find = (number: number) => next.find((todo) => todo.number === number);
    const missing = [...(change.update ?? []).map((u) => u.number), ...(change.remove ?? [])].find((number) => !find(number));
    if (missing !== undefined) return { error: `There is no todo ${missing}.` };

    for (const { number, text, done } of change.update ?? []) {
      const todo = find(number)!;
      if (text !== undefined && tidy(text)) todo.text = tidy(text);
      if (done !== undefined && done !== todo.done) {
        todo.done = done;
        todo.doneAt = done ? this.now() : undefined;
      }
      changed.push(todo);
    }
    for (const number of change.remove ?? []) {
      const at = next.findIndex((todo) => todo.number === number);
      if (at >= 0) next.splice(at, 1);
    }
    for (const text of change.add ?? []) {
      if (!tidy(text)) continue;
      const todo: Todo = { number: Math.max(0, ...next.map((t) => t.number)) + 1, text: tidy(text), done: false };
      next.push(todo);
      changed.push(todo);
    }
    this.todos = next;
    this.save();
    this.onChange();
    return { changed };
  }

  /** Remembers which session works on a todo. */
  link(number: number, sessionId: string): void {
    const todo = this.get(number);
    if (!todo) return;
    todo.sessionId = sessionId;
    this.save();
    this.onChange();
  }

  private save(): void {
    writePrivateJson(this.path, { v: VERSION, todos: this.todos, past: this.past });
  }
}

function tidy(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, TODO_CHARS);
}

function read(path: string): { todos: Todo[]; past: Todo[] } {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as { v?: unknown; todos?: unknown; past?: unknown };
    if (data.v !== VERSION) return { todos: [], past: [] };
    const valid = (list: unknown) =>
      (Array.isArray(list) ? list : []).flatMap((raw) => {
        const parsed = TodoSchema.safeParse(raw);
        return parsed.success ? [parsed.data] : [];
      });
    return { todos: valid(data.todos), past: valid(data.past) };
  } catch {
    return { todos: [], past: [] };
  }
}
