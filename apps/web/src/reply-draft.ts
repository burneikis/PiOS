import type { ReplyTarget } from "@pios/protocol";
import { useCallback, useEffect, useState } from "react";
import { browserStorage } from "./storage.ts";

const PREFIX = "pios.reply.";

/** What the message being written replies to, kept with its text for when the tab is evicted. */
export function useReplyDraft(sessionId: string): [ReplyTarget | null, (target: ReplyTarget | null) => void] {
  const [held, setHeld] = useState(() => ({ sessionId, target: load(sessionId) }));
  useEffect(() => setHeld({ sessionId, target: load(sessionId) }), [sessionId]);
  const set = useCallback(
    (target: ReplyTarget | null) => {
      if (target) browserStorage.set(PREFIX + sessionId, JSON.stringify(target));
      else browserStorage.remove(PREFIX + sessionId);
      setHeld({ sessionId, target });
    },
    [sessionId],
  );
  return [held.sessionId === sessionId ? held.target : null, set];
}

function load(sessionId: string): ReplyTarget | null {
  try {
    const target = JSON.parse(browserStorage.get(PREFIX + sessionId) ?? "null") as ReplyTarget | null;
    return target?.entryId ? target : null;
  } catch {
    return null;
  }
}
