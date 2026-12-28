import { TODO_CHARS, type SubSession, type Todo, type TodoChange } from "@pios/protocol";
import { useRef, useState, type ReactNode, type RefObject } from "react";
import { useClient, useProjects, useSubSessions, useTodos } from "../client-provider.tsx";
import { useFileAccess } from "../files.ts";
import { useSessionLinks } from "../open-session.tsx";
import { CheckIcon, PlusIcon, TodoIcon, TrashIcon } from "./icons.tsx";

/** One of the user's lists: pilot's, or a project's, whose chat reads and works from it too. */
export function TodoList({ title, icon, todos, onChange }: {
  title: string;
  icon: ReactNode;
  todos: readonly Todo[];
  /** False when it could not be sent, so what was typed stays. */
  onChange: (change: TodoChange) => boolean;
}) {
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const newTodo = useRef<HTMLInputElement>(null);
  const add = () => {
    setAdding(true);
    newTodo.current?.focus();
  };
  return (
    <section className="sub-card todo-card" aria-label={`${title} todos`}>
      <h2 className="sub-card-head">
        {icon}
        {title}
        <button type="button" className="ghost icon sm" aria-label="add a todo" onClick={add}>
          <PlusIcon />
        </button>
      </h2>
      {todos.map((todo) =>
        editing === todo.number ? (
          <TodoField
            key={todo.number}
            text={todo.text}
            label={`todo ${todo.number}`}
            onSave={(text) => {
              const saved = text === todo.text || onChange({ update: [{ number: todo.number, text }] });
              if (saved) setEditing(null);
              return saved;
            }}
            onClose={() => setEditing(null)}
            onDelete={() => {
              if (onChange({ remove: [todo.number] })) setEditing(null);
            }}
          />
        ) : (
          <TodoRow key={todo.number} todo={todo} onChange={onChange} onEdit={() => setEditing(todo.number)} />
        ),
      )}
      {adding || !todos.length ? (
        <TodoField
          text=""
          label="new todo"
          focus={adding}
          input={newTodo}
          onSave={(text) => {
            setAdding(true);
            return onChange({ add: [text] });
          }}
          onClose={() => setAdding(false)}
        />
      ) : null}
    </section>
  );
}

/** One line of text being written. Enter saves it, and a new one then asks for the next. */
function TodoField({ text, label, focus = true, input, onSave, onClose, onDelete }: {
  text: string;
  label: string;
  focus?: boolean;
  input?: RefObject<HTMLInputElement | null>;
  onSave: (text: string) => boolean;
  onClose: () => void;
  onDelete?: () => void;
}) {
  const [value, setValue] = useState(text);
  const save = () => {
    if (!value.trim()) return true;
    const saved = onSave(value.trim());
    if (saved) setValue("");
    return saved;
  };
  return (
    <form
      className="todo-row"
      onSubmit={(event) => {
        event.preventDefault();
        if (!value.trim()) onClose();
        else save();
      }}
      onBlur={(event) => {
        // Moving to the row's own delete button is not leaving it.
        if (event.currentTarget.contains(event.relatedTarget)) return;
        if (save()) onClose();
      }}
    >
      <span className="todo-box" aria-hidden="true" />
      <input
        ref={input}
        aria-label={label}
        autoFocus={focus}
        value={value}
        maxLength={TODO_CHARS}
        placeholder="Add a todo"
        enterKeyHint="done"
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          setValue("");
          onClose();
        }}
      />
      {onDelete ? (
        <button type="button" className="ghost icon sm" aria-label={`delete ${label}`} onClick={onDelete}>
          <TrashIcon />
        </button>
      ) : null}
    </form>
  );
}

function TodoRow({ todo, onChange, onEdit }: {
  todo: Todo;
  onChange?: (change: TodoChange) => boolean;
  onEdit?: () => void;
}) {
  const links = useSessionLinks();
  const session = useSubSessions().find((s) => s.sessionId === todo.sessionId);
  const doing = session && !todo.done ? doingOf(session) : null;
  return (
    <div className={`todo-row${todo.done ? " done" : ""}`}>
      <button
        type="button"
        role="checkbox"
        aria-checked={todo.done}
        aria-label={`todo ${todo.number}, ${todo.text}`}
        className="todo-box"
        disabled={!onChange}
        onClick={() => onChange?.({ update: [{ number: todo.number, done: !todo.done }] })}
      >
        {todo.done ? <CheckIcon width={13} height={13} strokeWidth={2.5} /> : null}
      </button>
      <span className="todo-text">
        {onEdit ? (
          <button type="button" className="link" title="Edit" onClick={onEdit}>
            {todo.text}
          </button>
        ) : (
          todo.text
        )}
        {doing ? (
          <button type="button" className={`link todo-doing ${doing.tone}`} onClick={() => links.open(session!.sessionId)}>
            {doing.dot ? <span className={doing.dot} /> : <CheckIcon className="job-icon ok" width={12} height={12} />}
            <span className="line">{`${doing.text} · ${session!.name}`}</span>
          </button>
        ) : null}
      </span>
      <span className="muted todo-number">{todo.number}</span>
    </div>
  );
}

function doingOf(session: SubSession) {
  if (session.waiting) return { text: "asks a question", tone: "asking", dot: "sub-dot asking" };
  if (session.busy) return { text: "working", tone: "busy", dot: "job-dot" };
  return { text: "finished", tone: "muted", dot: null };
}

/** The todos a chat read out or changed, tickable while they still say the same. */
export function TodosCard({ todos }: { todos: Todo[] }) {
  const client = useClient();
  const chatId = useFileAccess()?.sessionId;
  const project = useProjects()?.find((p) => p.projectId === chatId);
  const main = useTodos();
  const now = project?.todos ?? main;
  const change = (next: TodoChange) => (project ? client.projects.changeTodos(project.projectId, next) : client.todos.change(next));
  return (
    <div className="sub-card todo-card">
      <div className="sub-card-head muted">
        <TodoIcon width={14} height={14} />
        {todos.length === 1 ? `Todo ${todos[0]!.number}` : todos.length ? `${todos.length} todos` : "No todos"}
      </div>
      {todos.map((todo) => {
        const live = now.find((t) => t.number === todo.number && t.text === todo.text);
        return <TodoRow key={todo.number} todo={live ?? todo} onChange={live ? change : undefined} />;
      })}
    </div>
  );
}
