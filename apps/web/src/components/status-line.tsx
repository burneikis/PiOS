import { statusLineParts, type SessionStats } from "@pios/protocol";
import { useEffect, useState } from "react";
import { useClient } from "../client-provider.tsx";
import { usePlanUsage, useStatusLineItems } from "../status-line.ts";

/**
 * The line under the composer, as pi-status draws it under pi's editor:
 * session cost, context used, and plan usage with its resets. Which parts
 * show is the machine's setting.
 */
export function StatusLine({ sessionId, running, draft, baseUrl, token }: {
  sessionId: string;
  running: boolean;
  /** A draft has no session to account for yet, but plan usage still applies. */
  draft: boolean;
  baseUrl: string | null;
  token: string;
}) {
  const client = useClient();
  const items = useStatusLineItems(baseUrl, token);
  const [stats, setStats] = useState<SessionStats | null>(() => client.getStats(sessionId));

  useEffect(() => {
    setStats(client.getStats(sessionId));
    return client.onStats((changed, next) => {
      if (changed === sessionId) setStats(next);
    });
  }, [client, sessionId]);

  // The numbers settle between turns, so they are asked for when one ends.
  useEffect(() => {
    if (running || draft) return;
    client.requestStats(sessionId);
  }, [client, sessionId, running, draft]);

  const usage = usePlanUsage(items.length ? baseUrl : null, token, running);
  const parts = statusLineParts(items, draft ? null : stats, usage);
  if (!items.length) return null;
  // There before its numbers are, and while there are none: it sits under the
  // composer, which would otherwise move up as they come in.
  return (
    <div className="status-line" aria-label="session status">
      {parts.map((part, index) => (
        <span key={index} className={part.tone === "plain" ? undefined : part.tone}>
          {part.text}
        </span>
      ))}
    </div>
  );
}
