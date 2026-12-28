import { z } from "zod";

/**
 * The user's todos, one list per machine. They edit it in the apps and pilot
 * edits it when asked, so both sides send the same kind of change.
 */
export const TodoSchema = z.object({
  /** What the user calls it: "todo 2". Never changes while it is in the list. */
  number: z.number().int().positive(),
  text: z.string(),
  done: z.boolean().default(false),
  /** Daemon epoch ms. */
  doneAt: z.number().optional(),
  /** The session pilot last started on it. */
  sessionId: z.string().optional(),
});
export type Todo = z.infer<typeof TodoSchema>;

export const TODO_CHARS = 1_000;

export const TodoChangeSchema = z.object({
  add: z.array(z.string()).optional(),
  update: z.array(z.object({ number: z.number().int(), text: z.string().optional(), done: z.boolean().optional() })).optional(),
  remove: z.array(z.number().int()).optional(),
});
export type TodoChange = z.infer<typeof TodoChangeSchema>;

/** The todos a `todos` call leaves for the apps to show, or null when it has none to show. */
export function shownTodos(result: unknown): Todo[] | null {
  const details = (result as { details?: { todos?: unknown } } | null | undefined)?.details;
  const parsed = z.array(TodoSchema).safeParse(details?.todos);
  return parsed.success ? parsed.data : null;
}
