import { messageText, type AgentMessage } from "./messages.ts";
import { parsePilotMessage, parseSessionQuestion } from "./pilot.ts";
import { parseSessionResult } from "./sub-sessions.ts";
import { parseTagged, taggedMessage } from "./tagged.ts";

/**
 * Replies: a message of the user's that answers one particular message of a
 * chat that steers, however old. The daemon puts what it answers in front of
 * the user's words, since the agent may be sessions past having seen it.
 */
export const REPLY_TAG = "pios-reply";

const SAID_MARK = "It said:";
/** Enough to know the message by. The rest of it is in the chat's history. */
const QUOTE_CHARS = 500;

/** Who a message in a steering chat is from: `pilot` is pilot speaking for the user in a project's chat. */
export type Speaker = "user" | "agent" | "session" | "pilot";

/** A message that can be replied to, as a client holds it before the reply is sent. */
export interface ReplyTarget {
  entryId: string;
  from: Speaker;
  text: string;
}

export interface Reply {
  to: ReplyTarget & { number: number };
  /** The user's own words. */
  text: string;
}

export function replyMessage({ to, text }: Reply, on?: string): string {
  const wrote = { user: "the user wrote", agent: "you wrote", session: "came from a session", pilot: "pilot passed on" }[to.from];
  // Nothing quoted may end the quote.
  const quote = clip(to.text.trim()).replaceAll(`</${REPLY_TAG}`, `</ ${REPLY_TAG}`);
  const head = taggedMessage(REPLY_TAG, { entry: to.entryId, number: String(to.number), from: to.from }, [
    `The user is replying to #${to.number} in this chat, which ${wrote}${on ? ` on ${on}` : ""}. chat_history with around=${to.number} reads what was said there.`,
    SAID_MARK,
    quote,
  ]);
  return `${head}\n\n${text}`;
}

/** What a message replies to, and its own words, when it is a reply. */
export function parseReply(text: string): Reply | null {
  const close = `\n</${REPLY_TAG}>`;
  const end = text.startsWith(`<${REPLY_TAG} `) ? text.indexOf(close) + close.length : 0;
  const tagged = end >= close.length ? parseTagged(REPLY_TAG, text.slice(0, end)) : null;
  const number = Number(tagged?.attrs.number);
  if (!tagged?.attrs.entry || !Number.isInteger(number)) return null;
  const at = tagged.body.indexOf(`\n${SAID_MARK}\n`);
  return {
    to: {
      entryId: tagged.attrs.entry,
      number,
      from: SPEAKERS.find((from) => from === tagged.attrs.from) ?? "agent",
      text: at >= 0 ? tagged.body.slice(at + SAID_MARK.length + 2).trim() : "",
    },
    text: text.slice(end).trimStart(),
  };
}

const SPEAKERS: Speaker[] = ["user", "agent", "session", "pilot"];

/** The words the user typed, without what they reply to. */
export function typedText(text: string): string {
  return parseReply(text)?.text ?? text;
}

/** What a message in a steering chat says and who says it, or null when there are no words in it to reply to. */
export function spoken(message: AgentMessage): { from: Speaker; text: string } | null {
  if (message.role !== "user" && message.role !== "assistant") return null;
  const text = messageText(message).trim();
  if (!text) return null;
  if (message.role === "assistant") return { from: "agent", text };
  const result = parseSessionResult(text);
  if (result) return { from: "session", text: `${result.handle} "${result.name}" ${result.status}: ${result.answer}` };
  const question = parseSessionQuestion(text);
  if (question) return { from: "session", text: `${question.handle} "${question.name}" asked: ${question.text}` };
  const passedOn = parsePilotMessage(text);
  if (passedOn !== null) return { from: "pilot", text: passedOn };
  return { from: "user", text: typedText(text) };
}

/** A quoted message as a line of plain text, for showing small. */
export function quoteLine(text: string): string {
  return text.replace(/^\s*(#+|>|```.*$)\s*/gm, "").replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim();
}

function clip(text: string): string {
  return text.length > QUOTE_CHARS ? `${text.slice(0, QUOTE_CHARS - 1)}…` : text;
}
