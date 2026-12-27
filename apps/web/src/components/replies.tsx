import { quoteLine, type ReplyTarget, type Speaker } from "@pios/protocol";
import type { ReactNode } from "react";
import { useSwipeReply } from "../swipe-reply.ts";
import { CloseIcon, ReplyIcon } from "./icons.tsx";

/** What the messages of a chat that steers need to be replied to. Stable, so finished ones are not redrawn. */
export interface SteeringTurns {
  /** Who the agent goes by: pilot, or its project. */
  agent: string;
  reply: (target: ReplyTarget) => void;
  /** Shows the message a reply answers, wherever in the chat it is. */
  jump: (entryId: string) => void;
}

function speakerName(from: Speaker, agent: string): string {
  return { user: "You", agent, session: "Session", pilot: "pilot" }[from];
}

/** One message with the ways to reply to it: a button beside it for a mouse, a swipe for a finger. */
export function MessageRow({ side, target, chat, children }: {
  side: "user" | "agent";
  /** Absent while there is nothing to reply to: it is not on disk yet, or has no words. */
  target?: ReplyTarget;
  chat: SteeringTurns;
  children: ReactNode;
}) {
  const reply = target && (() => chat.reply(target));
  const swipe = useSwipeReply(reply);
  return (
    <div className={`message-row ${side}`} data-entry={target?.entryId} {...swipe}>
      {children}
      {reply ? (
        <button type="button" className="reply-button icon ghost" aria-label="Reply" title="Reply" onClick={reply}>
          <ReplyIcon />
        </button>
      ) : null}
    </div>
  );
}

/** What a reply answers, over its words. A tap goes to the message itself. */
export function ReplyQuote({ to, chat }: { to: ReplyTarget; chat: SteeringTurns }) {
  return (
    <button type="button" className="reply-quote" onClick={() => chat.jump(to.entryId)}>
      <span className="reply-from">{speakerName(to.from, chat.agent)}</span>
      <span className="reply-text">{quoteLine(to.text)}</span>
    </button>
  );
}

/** The same over the field, while the reply is being written. */
export function ReplyBar({ to, chat, onCancel }: { to: ReplyTarget; chat: SteeringTurns; onCancel: () => void }) {
  return (
    <div className="reply-bar">
      <ReplyQuote to={to} chat={chat} />
      <button
        type="button"
        className="icon ghost"
        aria-label="cancel reply"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onCancel}
      >
        <CloseIcon />
      </button>
    </div>
  );
}
