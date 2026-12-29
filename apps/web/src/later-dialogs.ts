import { ChangeNotifier, useChanges } from "./change-notifier.ts";

/**
 * Questions the reader has put off on this device.
 *
 * Putting a question off answers nothing: the agent stays stopped on it, the
 * session stays under Needs you, and every other device still shows it. It
 * only stops this device from opening the question over the chat until the
 * reader asks for it again. Kept in memory, so a reload shows it again.
 */
export class LaterDialogs extends ChangeNotifier {
  #ids = new Set<string>();

  putOff(id: string): void {
    if (this.#ids.has(id)) return;
    this.#ids.add(id);
    this.changed();
  }

  bringBack(id: string): void {
    if (this.#ids.delete(id)) this.changed();
  }

  has(id: string): boolean {
    return this.#ids.has(id);
  }
}

export const laterDialogs = new LaterDialogs();

/** Re-renders when a question is put off or brought back. */
export function useLaterDialogs(store: LaterDialogs = laterDialogs): LaterDialogs {
  return useChanges(store);
}

/**
 * Which question to open, and which one waits behind a banner. Questions come
 * one at a time, oldest first, so a later one stays closed while the first is
 * put off rather than jumping the queue.
 */
export function splitDialogs<T extends { id: string }>(
  dialogs: readonly T[],
  later: Pick<LaterDialogs, "has">,
): { open: T | undefined; waiting: T | undefined } {
  const first = dialogs[0];
  if (!first) return { open: undefined, waiting: undefined };
  return later.has(first.id) ? { open: undefined, waiting: first } : { open: first, waiting: undefined };
}
