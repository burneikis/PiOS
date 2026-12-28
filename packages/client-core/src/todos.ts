import type { ServerFrame, Todo, TodoChange } from "@pios/protocol";
import { Listeners } from "./listeners.ts";
import { readVersioned, writeVersioned, type StorageAdapter } from "./storage.ts";

const KEY = "pios.todos";
const VERSION = 1;

/**
 * The user's todo list, as the daemon last sent it with this app's own
 * changes already in it, so a tick shows at once. The daemon's next list
 * replaces it, which is also what undoes a change that was refused.
 */
export class TodoStore {
  private todos: readonly Todo[];
  private readonly storage: StorageAdapter;
  private readonly send: (change: TodoChange) => boolean;
  private readonly handlers = new Listeners<[readonly Todo[]]>();

  constructor(storage: StorageAdapter, send: (change: TodoChange) => boolean) {
    this.storage = storage;
    this.send = send;
    this.todos = readVersioned<Todo[]>(storage, KEY, VERSION, []);
  }

  all(): readonly Todo[] {
    return this.todos;
  }

  subscribe(handler: (todos: readonly Todo[]) => void): () => void {
    return this.handlers.add(handler);
  }

  /** False when it could not be sent; then nothing changed. */
  change(change: TodoChange): boolean {
    if (!this.send(change)) return false;
    this.set(applied(this.todos, change));
    return true;
  }

  /** True when the frame was the todo list. */
  onFrame(frame: ServerFrame): boolean {
    if (frame.type !== "todos") return false;
    this.set(frame.todos);
    writeVersioned(this.storage, KEY, VERSION, this.todos);
    return true;
  }

  private set(todos: readonly Todo[]): void {
    this.todos = todos;
    this.handlers.emit(todos);
  }
}

/** What the daemon will make of a change, near enough to show until it says. */
export function applied(todos: readonly Todo[], change: TodoChange): Todo[] {
  const next = todos
    .filter((todo) => !change.remove?.includes(todo.number))
    .map((todo) => {
      const update = change.update?.find((u) => u.number === todo.number);
      return update ? { ...todo, text: update.text?.trim() || todo.text, done: update.done ?? todo.done } : todo;
    });
  for (const text of change.add ?? []) {
    if (text.trim()) next.push({ number: Math.max(0, ...next.map((t) => t.number)) + 1, text: text.trim(), done: false });
  }
  return next;
}
