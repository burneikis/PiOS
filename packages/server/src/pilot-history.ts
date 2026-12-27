import { messageText, parsePilotMessage, parseSessionQuestion, parseSessionResult, type SessionEntry } from "@pios/protocol";

/**
 * A steering chat as text for its own agent.
 *
 * The user sees one chat. The agent runs it over many pi sessions, one after
 * another, so its context stays small; what came before the current one it
 * reads here.
 */

export interface ChatLine {
  /** Its place in the whole chat, from 1. */
  n: number;
  at?: number;
  who: "User" | "You" | "Session" | "Pilot";
  text: string;
  /** For a session's report, what happened in our words alone. */
  brief?: string;
}

/** Every message with words in it, a session's reports included. */
export function chatLines(entries: readonly SessionEntry[]): ChatLine[] {
  const lines: ChatLine[] = [];
  for (const { message, timestamp } of entries) {
    if (message?.role !== "user" && message?.role !== "assistant") continue;
    let text = messageText(message).trim();
    if (!text) continue;
    let who: ChatLine["who"] = message.role === "user" ? "User" : "You";
    let brief: string | undefined;
    if (who === "User") {
      const result = parseSessionResult(text);
      const question = parseSessionQuestion(text);
      const passedOn = parsePilotMessage(text);
      if (passedOn !== null) [who, text] = ["Pilot", passedOn];
      if (result) text = `${result.handle} "${result.name}" ${result.status}: ${result.answer}`;
      else if (question) text = `${question.handle} "${question.name}" asked: ${question.text}`;
      if (result || question) {
        who = "Session";
        brief = result ? `${result.handle} "${result.name}" ${result.status}` : `${question!.handle} "${question!.name}" asked the user something`;
      }
    }
    lines.push({ n: lines.length + 1, at: timeOf(message.timestamp ?? timestamp), who, text, brief });
  }
  return lines;
}

function timeOf(value: string | number | undefined): number | undefined {
  const at = typeof value === "string" ? Date.parse(value) : value;
  return at !== undefined && Number.isFinite(at) ? at : undefined;
}

export interface HistoryQuery {
  /** Words that must all be in a message. */
  query?: string;
  /** Only messages numbered below this one. */
  before?: number;
  limit?: number;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
/** Shared by the messages on a page, so asking for fewer shows more of each. */
const PAGE_CHARS = 12_000;

export function historyPage(lines: readonly ChatLine[], { query, before, limit }: HistoryQuery): string {
  const words = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const found = lines.filter(
    (line) => (before === undefined || line.n < before) && words.every((word) => line.text.toLowerCase().includes(word)),
  );
  if (!found.length) return words.length ? "No message has all those words." : "There is nothing earlier.";
  const page = found.slice(-Math.min(Math.max(Math.round(limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT));
  const each = Math.floor(PAGE_CHARS / page.length);
  const text = page.map((line) => format(line, each, words[0]));
  const more = found.length - page.length;
  if (more > 0) text.push(`(${more} more before these: before=${page[0]!.n})`);
  return text.join("\n\n");
}

function format(line: ChatLine, chars: number, around?: string): string {
  const when = line.at === undefined ? "" : ` ${stamp(line.at)}`;
  return `#${line.n}${when} ${line.who}: ${clip(line.text, chars, around)}`;
}

/** The machine's own clock, which is the user's more often than UTC is. */
export function stamp(at: number): string {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** Cut to fit, from a little before the word that was looked for. */
function clip(text: string, chars: number, around?: string): string {
  if (text.length <= chars) return text;
  const hit = around ? text.toLowerCase().indexOf(around) : 0;
  const from = hit < chars / 2 ? 0 : Math.min(hit - Math.floor(chars / 4), text.length - chars);
  return `${from ? "…" : ""}${text.slice(from, from + chars)}${from + chars < text.length ? "…" : ""}`;
}

/** The last messages that say where the user and pilot had got to. */
const LAST_LINES = 6;
const LAST_CHARS = 3_000;

export interface OpenSession {
  handle: string;
  name: string;
  cwd: string;
  waiting: boolean;
}

/**
 * What pilot is told as it starts over: how the chat ended, so "yes, do that"
 * still means something, and which sessions it is still to hear from. It goes
 * in the system prompt, so nothing a session wrote is in it.
 */
export function handover(lines: readonly ChatLine[], open: readonly OpenSession[]): string {
  const asked = lines.findLastIndex((line) => line.who === "User" || line.who === "Pilot");
  const last = lines.slice(Math.max(asked, lines.length - LAST_LINES, 0));
  if (asked >= 0 && !last.includes(lines[asked]!)) last.unshift(lines[asked]!);
  const each = Math.floor(LAST_CHARS / Math.max(last.length, 1));
  const parts = [
    "This chat goes back further than you can see, though the user sees all of it as one. chat_history reads it back.",
    ["How it ended:", ...last.map((line) => format({ ...line, text: line.brief ?? line.text }, each))].join("\n\n"),
  ];
  if (open.length) {
    const rows = open.map((s) => `- ${s.handle} "${s.name}" in ${s.cwd}${s.waiting ? ", waiting on the user to answer it" : ""}`);
    parts.push(["Sessions you started that are still going:", ...rows].join("\n"));
  }
  return parts.join("\n\n");
}
