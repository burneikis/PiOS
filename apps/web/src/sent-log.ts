/** A message that left this device, and the chat it was written in. */
export interface SentMessage {
  id: string;
  sessionId: string;
}

export interface SentLog {
  add(message: SentMessage): void;
  /** What earlier launches sent. Empty when it cannot be read. */
  load(): Promise<SentMessage[]>;
}

const DB_NAME = "pios-sent";
const STORE = "messages";
/** Storage only ever goes back a minute or so; the rest is for a clock that was wrong. */
const KEPT_MS = 7 * 24 * 3_600_000;

/**
 * In IndexedDB, unlike the drafts: a browser saves localStorage when it gets
 * round to it, up to half a minute late, while a transaction here is written
 * when it completes. That is what makes it news to a relaunch.
 */
class IndexedSentLog implements SentLog {
  #db: Promise<IDBDatabase> | null = null;

  add(message: SentMessage): void {
    this.#store("readwrite")
      .then((store) => store.put({ ...message, at: Date.now() }))
      .catch(() => {
        // Private mode: nothing there outlives the browser anyway.
      });
  }

  async load(): Promise<SentMessage[]> {
    try {
      const store = await this.#store("readwrite");
      return await new Promise((resolve, reject) => {
        const request = store.getAll() as IDBRequest<(SentMessage & { at: number })[]>;
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          for (const { id, at } of request.result) if (at < Date.now() - KEPT_MS) store.delete(id);
          resolve(request.result);
        };
      });
    } catch {
      return [];
    }
  }

  async #store(mode: IDBTransactionMode): Promise<IDBObjectStore> {
    this.#db ??= new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "id" });
      request.onsuccess = () => {
        // A browser may close it under a page left in the background.
        request.result.onclose = () => (this.#db = null);
        resolve(request.result);
      };
      request.onerror = () => {
        this.#db = null;
        reject(request.error);
      };
    });
    return (await this.#db).transaction(STORE, mode, { durability: "strict" }).objectStore(STORE);
  }
}

export const sentLog: SentLog = new IndexedSentLog();
