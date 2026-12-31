import { defaultId, type OutboxEntry, type StorageAdapter } from "@pios/client-core";
import { COMPOSER_TEXT_PREFIX } from "./drafts.ts";
import { sentLog, type SentLog } from "./sent-log.ts";
import { browserStorage } from "./storage.ts";

/** Which message a chat's unsent text is, kept beside it. It becomes the `messageId` it is sent with. */
const ID_PREFIX = "pios.draft-id.";
/** The last text an extension put in a chat's composer. */
const FILLED_PREFIX = "pios.draft-filled.";

/** Text an extension asked to have in the composer. */
export interface Fill {
  /** Of the request. Missing from an older daemon. */
  id?: string;
  text: string;
}

/**
 * Unsent text, one per chat.
 *
 * Each has an id from its first character on. A browser killed soon after a
 * send can come back with what its storage held before it, and the id is how
 * text that was sent is told from the same words typed anew.
 */
export class ComposerDrafts {
  readonly #storage: StorageAdapter;
  readonly #log: SentLog;
  /** Messages known to be sent or thrown away. Their text is no draft. */
  readonly #done = new Set<string>();
  /** Beside the one in storage, which may keep nothing in a private window. */
  readonly #filled = new Map<string, string>();
  /** Chats whose text came from a rewind and has not been sent. */
  readonly #rewound = new Set<string>();
  readonly #listeners = new Set<(sessionId: string) => void>();

  constructor(storage: StorageAdapter, log: SentLog) {
    this.#storage = storage;
    this.#log = log;
    void log.load().then((sent) => {
      for (const { id, sessionId } of sent) this.#settle(sessionId, id);
    });
  }

  read(sessionId: string): string {
    return this.#storage.get(COMPOSER_TEXT_PREFIX + sessionId) ?? "";
  }

  /** The message being written, once there is something in it. */
  id(sessionId: string): string | undefined {
    return this.#storage.get(ID_PREFIX + sessionId) ?? undefined;
  }

  write(sessionId: string, text: string): void {
    const id = this.id(sessionId);
    if (!text) {
      // Emptied by hand, or a command that ran: no outbox holds it, so it is done with now.
      if (id) {
        this.#done.add(id);
        this.#log.add({ id, sessionId });
      }
      return this.#drop(sessionId);
    }
    this.#keep(sessionId, id && !this.#done.has(id) ? id : defaultId(), text);
  }

  /** What a rewind took back, to be edited and sent from the branch. */
  rewind(sessionId: string, text: string): void {
    this.write(sessionId, text);
    if (text) this.#rewound.add(sessionId);
  }

  /**
   * Puts an extension's text in the draft, once: the daemon says it again on
   * every subscription. Returns the text to show, or null to leave things be.
   */
  fill(sessionId: string, { id, text }: Fill): string | null {
    const mark = id ?? `text:${text}`;
    if (this.#filled.get(sessionId) === mark || this.#storage.get(FILLED_PREFIX + sessionId) === mark) return null;
    this.#filled.set(sessionId, mark);
    this.#storage.set(FILLED_PREFIX + sessionId, mark);
    // One that fills every new session must not replace what was asked back.
    if (this.#rewound.has(sessionId) || (id && this.#done.has(id))) return null;
    if (text) this.#keep(sessionId, id ?? defaultId(), text);
    else this.#drop(sessionId);
    return text;
  }

  /**
   * Notes which messages are sent. Until the daemon has one the outbox holds
   * it, and a draft that comes back may be the only copy, so it is logged for
   * the next launch only on leaving the outbox.
   */
  follow(outbox: { subscribe(listener: (entries: OutboxEntry[]) => void): () => void }): () => void {
    let held = new Map<string, string>();
    return outbox.subscribe((entries) => {
      const now = new Map(entries.map((entry) => [entry.messageId, entry.sessionId]));
      for (const [id, sessionId] of now) if (!held.has(id)) this.#settle(sessionId, id);
      for (const [id, sessionId] of held) if (!now.has(id)) this.#log.add({ id, sessionId });
      held = now;
    });
  }

  /** Fires when a chat's text changed by anything but the calls above. */
  onChanged(listener: (sessionId: string) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Another tab wrote to the storage they share. */
  storageChanged(key: string | null): void {
    if (key?.startsWith(COMPOSER_TEXT_PREFIX)) this.#changed(key.slice(COMPOSER_TEXT_PREFIX.length));
  }

  #keep(sessionId: string, id: string, text: string): void {
    this.#storage.set(ID_PREFIX + sessionId, id);
    this.#storage.set(COMPOSER_TEXT_PREFIX + sessionId, text);
  }

  #drop(sessionId: string): void {
    this.#storage.remove(ID_PREFIX + sessionId);
    this.#storage.remove(COMPOSER_TEXT_PREFIX + sessionId);
    this.#rewound.delete(sessionId);
  }

  #settle(sessionId: string, id: string): void {
    this.#done.add(id);
    if (this.id(sessionId) !== id) return;
    this.#drop(sessionId);
    this.#changed(sessionId);
  }

  #changed(sessionId: string): void {
    for (const listener of this.#listeners) listener(sessionId);
  }
}

export const composerDrafts = new ComposerDrafts(browserStorage, sentLog);
if (typeof window !== "undefined") window.addEventListener("storage", (event) => composerDrafts.storageChanged(event.key));
