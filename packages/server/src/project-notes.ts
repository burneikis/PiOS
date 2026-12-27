import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** They are read whole each time, so they have to stay short. */
export const NOTES_CHARS = 20_000;

/**
 * What a project's agents leave for each other: one text, in a file.
 *
 * Reads and writes wait their turn, so none meets another half done. A write
 * replaces the whole text, so whoever writes has to have read it as it stands:
 * neither their own last write nor another's can be written over unseen.
 */
export class ProjectNotes {
  private readonly path: string;
  private last: Promise<unknown> = Promise.resolve();
  /** What each reader read, until they write. */
  private readonly readers = new Map<string, string>();

  constructor(path: string) {
    this.path = path;
  }

  read(reader: string): Promise<string> {
    return this.inTurn(async () => {
      const text = await this.load();
      this.readers.set(reader, text);
      return text;
    });
  }

  write(writer: string, text: string): Promise<{ ok: true } | { error: string }> {
    return this.inTurn(async () => {
      if (text.length > NOTES_CHARS) return { error: `The notes would be ${text.length} characters, and ${NOTES_CHARS} is the most. Shorten them.` };
      const read = this.readers.get(writer);
      if (read === undefined) return { error: "Read the notes before you write them, each time." };
      if (read !== (await this.load())) return { error: "The notes have changed since you read them. Read them again first." };
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      // Renamed into place, so nothing else that opens the file finds half of it.
      const temporary = `${this.path}.${process.pid}.tmp`;
      await writeFile(temporary, text, { mode: 0o600 });
      await rename(temporary, this.path);
      this.readers.delete(writer);
      return { ok: true };
    });
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = this.last.then(work);
    this.last = result.catch(() => {});
    return result;
  }

  private async load(): Promise<string> {
    try {
      return await readFile(this.path, "utf8");
    } catch (error) {
      // Only none yet reads as empty: a write after any other failure would lose them.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }
}
