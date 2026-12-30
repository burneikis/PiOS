import { useEffect, useState } from "react";
import { useFileAccess } from "../files.ts";
import { searchFiles } from "../file-edit.ts";

/** A token being completed: what was typed, and where it sits in the text. */
export interface Mention {
  query: string;
  start: number;
  end: number;
}

/**
 * The `@token` under the caret, or null.
 *
 * Anchored to a word start so an email address or a `foo@bar` argument does
 * not open the picker, and stopped at whitespace so only the token being
 * typed is replaced. Quotes hold a path with spaces, `@"my notes.txt"`; one
 * around a directory can be typed on after, which goes on into it.
 */
export function mentionAt(text: string, caret: number): Mention | null {
  const token = /(?:^|\s)@(?:"([^"\n]*)(?:(")([^\s"]*))?|((?:[^\s"]\S*)?))$/.exec(text.slice(0, caret));
  if (!token) return null;
  const [whole, quoted = "", closed, after = "", bare = ""] = token;
  // The quotes closed on a file: it is finished.
  if (closed && !quoted.endsWith("/")) return null;
  const start = token.index + whole.indexOf("@");
  // A caret put back inside the quotes: the closing one is part of the token.
  const inside = whole.slice(whole.indexOf("@") + 1).startsWith('"') && !closed && text[caret] === '"';
  return { query: quoted + after + bare, start, end: inside ? caret + 1 : caret };
}

/** A query up to the name being typed: the directory it is in. */
const directoryOf = (query: string) => query.slice(0, query.lastIndexOf("/") + 1);

/** Matching paths for a mention, directories with a trailing slash, or an empty list while it is not open. */
export function useFileMatches(mention: Mention | null): string[] {
  const access = useFileAccess();
  const query = mention?.query ?? null;
  const [matches, setMatches] = useState<{ query: string; paths: string[] } | null>(null);

  useEffect(() => {
    if (query === null || !access?.baseUrl) {
      setMatches(null);
      return;
    }
    let live = true;
    // Typing outruns the index on a big repo; a short debounce keeps the
    // request rate at roughly one per pause rather than one per keystroke.
    const timer = setTimeout(() => {
      void searchFiles(access, query, { mention: true })
        .then((paths) => live && setMatches({ query, paths }))
        // A failed lookup shows no menu: the text typed is still valid input.
        .catch(() => live && setMatches(null));
    }, 80);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, access?.baseUrl, access?.deviceToken, access?.sessionId, access?.cwd]);

  // Kept while a name is typed on, so the menu doesn't blink, but not into
  // another directory: a second Enter would pick from the one just left.
  if (query === null || !matches || directoryOf(matches.query) !== directoryOf(query)) return [];
  return matches.paths;
}

/**
 * Replaces the mention token with the chosen path, which the caret goes after.
 * A file is followed by a space, which ends it; a directory isn't, so what is
 * in it is offered next.
 */
export function applyMention(text: string, mention: Mention, path: string): { text: string; caret: number } {
  // Quoted only when it has to be: the agent reads `@src/app.ts` fine, but a
  // path with a space would otherwise be split by whatever parses the line.
  const token = /\s/.test(path) ? `@"${path}"` : `@${path}`;
  const before = `${text.slice(0, mention.start)}${token}${path.endsWith("/") ? "" : " "}`;
  return { text: before + text.slice(mention.end), caret: before.length };
}
