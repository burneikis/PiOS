import { createContext, useContext } from "react";

/**
 * Opening another session from inside a chat, as a sub-session's card does,
 * and naming one in a line of text. The app supplies both, since it owns
 * which session is open and the list the names come from.
 */
export interface SessionLinks {
  open: (sessionId: string) => void;
  /** A session's name as the list shows it, when the list has it. */
  label: (sessionId: string) => string | undefined;
}

export const SessionLinksContext = createContext<SessionLinks>({ open: () => {}, label: () => undefined });

export function useSessionLinks(): SessionLinks {
  return useContext(SessionLinksContext);
}
