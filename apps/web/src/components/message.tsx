import {
  messageText,
  parseJobResult,
  parsePilotMessage,
  parseReply,
  parseSessionQuestion,
  parseSessionResult,
  listedSessions,
  shownTodos,
  parsePartialJson,
  spoken,
  turnFailure,
  type AgentMessage,
  type ImageContent,
  type PartialMessage,
  type ReplyTarget,
  type ToolExecution,
} from "@pios/protocol";
import { memo, useState, type ReactNode } from "react";
import { useLongPress } from "../long-press.ts";
import { useSettings } from "../settings.ts";
import { PartImage } from "./image-view.tsx";
import { Markdown } from "./markdown.tsx";
import { ToolCard } from "./tool-card.tsx";
import { Fold } from "./fold.tsx";
import { BackgroundToolCard, JobResultCard } from "./job-cards.tsx";
import { PassedOnCard, projectOf, SessionListCard, SessionQuestionCard } from "./pilot-cards.tsx";
import { MessageRow, ReplyQuote, type SteeringTurns } from "./replies.tsx";
import { TodosCard } from "./todos-view.tsx";
import { ArtifactCard } from "./artifact-card.tsx";
import { SessionResultCard, SessionStartGroup } from "./sub-session-cards.tsx";

type MessageBubbleProps = {
  message: AgentMessage;
  /** Earlier attempts at this turn that pi retried. */
  failedAttempts?: number;
  tools: Map<string, ToolExecution>;
  cwd?: string;
  /** A dialog is waiting on the user, so running timers must not advance. */
  blocked?: boolean;
  /** Persisted turns only: there is nothing to rewind to before that. */
  entryId?: string;
  /** Press and hold this turn to drop it and everything after it. */
  onRewind?: (entryId: string) => void;
  /** Set on the first prompt of a sub-session: the session that sent it. */
  from?: string;
  /** Set in a chat that steers, which shows what was said and not the work behind it. */
  chat?: SteeringTurns;
};

/**
 * A finished turn never changes, so it re-renders only when one of its own
 * tool calls does. The view hands out a fresh tool map on every delta, and
 * without this every bubble above the stream would redraw with it.
 */
export const MessageBubble = memo(MessageBubbleImpl, (before, after) =>
  before.message === after.message &&
  before.failedAttempts === after.failedAttempts &&
  before.cwd === after.cwd &&
  before.blocked === after.blocked &&
  before.entryId === after.entryId &&
  before.onRewind === after.onRewind &&
  before.from === after.from &&
  before.chat === after.chat &&
  sameTools(after.message, before.tools, after.tools),
);

function sameTools(
  message: AgentMessage,
  before: Map<string, ToolExecution>,
  after: Map<string, ToolExecution>,
): boolean {
  if (message.role !== "assistant") return true;
  return message.content.every(
    (part) => part.type !== "toolCall" || sameTool(before.get(part.id), after.get(part.id)),
  );
}

// Rebuilt from scratch on every view, so compared by what the card shows.
function sameTool(a: ToolExecution | undefined, b: ToolExecution | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.status === b.status &&
    a.isError === b.isError &&
    a.args === b.args &&
    a.partialResult === b.partialResult &&
    a.startedAt === b.startedAt &&
    a.durationMs === b.durationMs &&
    resultContent(a.result) === resultContent(b.result)
  );
}

// A result rebuilt from history is a fresh wrapper around the same content.
function resultContent(result: unknown): unknown {
  return result && typeof result === "object" && "content" in result ? result.content : result;
}

function MessageBubbleImpl({ message, failedAttempts, tools, cwd, blocked, entryId, onRewind, from, chat }: MessageBubbleProps) {
  const rewind = onRewind && entryId ? () => onRewind(entryId) : undefined;
  // Hooks run for every role, so the gesture is bound before the role branch.
  const press = useLongPress(message.role === "user" ? rewind : undefined);
  const said = chat && entryId ? spoken(message) : null;
  const target: ReplyTarget | undefined = said && entryId ? { entryId, ...said } : undefined;
  const row = (side: "user" | "agent", content: ReactNode, key?: number) =>
    chat ? <MessageRow key={key} side={side} target={target} chat={chat}>{content}</MessageRow> : content;
  if (message.role === "user") {
    const text = messageText(message);
    // The daemon's word that a background job ended, not something typed.
    const job = parseJobResult(text);
    if (job) return <JobResultCard result={job} />;
    // Likewise a sub-session's answer coming back.
    const answer = parseSessionResult(text);
    if (answer) return row("agent", <SessionResultCard result={answer} cwd={cwd} />);
    // And, in pilot, a question one of its sessions asked.
    const question = parseSessionQuestion(text);
    if (question) return row("agent", <SessionQuestionCard question={question} />);
    // What the user told pilot, in a project's chat.
    const passedOn = parsePilotMessage(text);
    const reply = chat ? parseReply(text) : null;
    const bubble = (
      <div className={`bubble user${rewind ? " pressable" : ""}`} {...press}>
        {chat && reply ? <ReplyQuote to={reply.to} chat={chat} /> : null}
        {userImages(message).map((image, index) => (
          <PartImage key={index} alt="attachment" image={image} />
        ))}
        {passedOn ?? reply?.text ?? text}
      </div>
    );
    const sender = passedOn === null ? from : "pilot";
    if (!sender) return row("user", bubble);
    return row(
      "user",
      <div className="from-parent">
        <span className="muted">from {sender}</span>
        {bubble}
      </div>,
    );
  }
  if (message.role === "bashExecution") {
    return (
      <BashCard
        command={message.command}
        output={message.output}
        exitCode={message.exitCode ?? undefined}
        cancelled={message.cancelled}
        excludeFromContext={message.excludeFromContext}
      />
    );
  }
  if (message.role === "toolResult" || message.role === "system") {
    // Tool results are folded into their tool card, the system prompt is not
    // conversation: the view model drops both before they reach here.
    return null;
  }

  const toolOf = (part: Extract<(typeof message.content)[number], { type: "toolCall" }>): ToolExecution =>
    tools.get(part.id) ?? {
      toolCallId: part.id,
      toolName: part.name,
      args: part.arguments,
      isError: false,
      status: "running" as const,
    };
  const parts = message.content.map((part, index) => {
    if (part.type === "text") {
      if (!chat) return <Markdown key={index} text={part.text} />;
      return part.text.trim() ? row("agent", <AgentBubble text={part.text} />, index) : null;
    }
    if (part.type === "thinking") return chat ? null : <Thinking key={index} text={part.thinking} />;
    if (part.type === "image") {
      return <PartImage key={index} alt="" image={part} />;
    }
    const tool = toolOf(part);
    if (tool.toolName === "bash_background") return <BackgroundToolCard key={part.id} tool={tool} cwd={cwd} />;
    if (tool.toolName === "artifact" && !chat) return <ArtifactCard key={part.id} tool={tool} cwd={cwd} />;
    if (tool.toolName === "sessions_list") {
      const listed = listedSessions(tool.result);
      if (listed) return <SessionListCard key={part.id} sessions={listed} />;
    }
    if (tool.toolName === "project_message") {
      const project = projectOf(tool.result);
      if (project) return <PassedOnCard key={part.id} {...project} />;
    }
    if (tool.toolName === "todos") {
      const todos = shownTodos(tool.result);
      if (todos) return <TodosCard key={part.id} todos={todos} />;
    }
    if (tool.toolName === "session_start") {
      // Sessions started together read as one card, drawn at the first.
      const previous = message.content[index - 1];
      if (previous?.type === "toolCall" && previous.name === "session_start") return null;
      const run = [];
      for (let i = index; i < message.content.length; i++) {
        const next = message.content[i]!;
        if (next.type !== "toolCall" || next.name !== "session_start") break;
        run.push(toolOf(next));
      }
      return <SessionStartGroup key={part.id} tools={run} cwd={cwd} />;
    }
    // What it looked up is not an answer; what it asked the user, and heard, is part of the chat.
    if (chat && tool.toolName !== "ask_user") return null;
    return <ToolCard key={part.id} tool={tool} cwd={cwd} blocked={blocked} />;
  });
  const note = stopNote(message, failedAttempts ?? 0);
  // A turn of nothing but look-ups leaves no gap in the chat either.
  if (chat && !note && parts.every((part) => part === null)) return null;
  return (
    <div className={chat ? "steering-turn" : "bubble assistant"}>
      {parts}
      {note}
    </div>
  );
}

function AgentBubble({ text }: { text: string }) {
  return (
    <div className="bubble agent">
      <Markdown text={text} />
    </div>
  );
}

/** Dots where the answer will be: the thinking and look-ups that come first are not shown. */
export function TypingBubble() {
  return (
    <div className="bubble agent typing" role="status" aria-label="working">
      <span />
      <span />
      <span />
    </div>
  );
}

/**
 * How a turn ended, when that is not the normal way.
 *
 * A failed turn often has no content at all, so without this it renders as
 * nothing and the transcript just stops, with no hint that it will not go on.
 */
function stopNote(message: Extract<AgentMessage, { role: "assistant" }>, failedAttempts: number): ReactNode {
  const failure = turnFailure(message);
  if (failure) {
    const attempts = failedAttempts > 0 ? ` (after ${failedAttempts + 1} attempts)` : "";
    return <p className="error">{`Failed${attempts}: ${failure}`}</p>;
  }
  if (message.stopReason === "aborted") return <p className="muted">Stopped.</p>;
  if (message.stopReason === "length") {
    return <p className="muted">Cut off: the model reached its output limit.</p>;
  }
  return null;
}

/**
 * One `!` command: what ran, what it printed, how it ended.
 *
 * Shared by the live run and the entry pi persists for it, so the card does
 * not change shape underneath the reader when the command finishes.
 */
export function BashCard({
  command,
  output,
  exitCode,
  cancelled,
  excludeFromContext,
  running,
  onAbort,
}: {
  command: string;
  output: string;
  exitCode?: number;
  cancelled?: boolean;
  /** Ran with `!!`: shown here, never sent to the model. */
  excludeFromContext?: boolean;
  running?: boolean;
  onAbort?: () => void;
}) {
  return (
    <div className={`bubble bash${excludeFromContext ? " excluded" : ""}`}>
      <div className="row">
        <span className="muted line">$ {command}</span>
        <span className="spacer" />
        {/* Beside the command, not under the output: a line of its own would
            go when the command ends, and take the card's height with it. */}
        <span className="muted bash-state">{bashState({ running, cancelled, exitCode, excludeFromContext })}</span>
        {running && onAbort ? (
          <button type="button" className="ghost bash-stop" onClick={onAbort}>
            stop
          </button>
        ) : null}
      </div>
      {output ? <pre>{output}</pre> : null}
    </div>
  );
}

function bashState(state: {
  running?: boolean;
  cancelled?: boolean;
  exitCode?: number;
  excludeFromContext?: boolean;
}): string {
  const parts: string[] = [];
  if (state.running) parts.push("running");
  else if (state.cancelled) parts.push("cancelled");
  else if (state.exitCode !== undefined && state.exitCode !== 0) {
    parts.push(`exit ${state.exitCode}`);
  }
  if (state.excludeFromContext) parts.push("not in context");
  return parts.join(" \u00b7 ");
}

/** The words of an answer on its way, in a chat that steers. */
export function StreamingReply({ partial }: { partial: PartialMessage }) {
  const texts = spokenParts(partial);
  return (
    <div className="steering-turn">
      {texts.map((text, index) => (
        <div key={index} className="message-row agent">
          <AgentBubble text={text} />
        </div>
      ))}
    </div>
  );
}

export function spokenParts(partial: PartialMessage): string[] {
  return partial.content.flatMap((part) => (part.type === "text" && part.text.trim() ? [part.text] : []));
}

/** The in-flight assistant message: same shapes, none of them final. */
export function StreamingBubble({ partial, tools, cwd, blocked }: {
  partial: PartialMessage;
  tools: Map<string, ToolExecution>;
  cwd?: string;
  blocked?: boolean;
}) {
  return (
    <div className="bubble assistant streaming">
      {partial.content.map((part, index) => {
        if (part.type === "text") return <Markdown key={index} text={part.text} />;
        if (part.type === "thinking") return <Thinking key={index} text={part.thinking} />;
        // The card is drawn from the first delta: arguments are re-parsed on
        // every one, so a path or a command fills in as it is typed instead of
        // appearing whole once the closing brace lands.
        const tool: ToolExecution = (part.id ? tools.get(part.id) : undefined) ?? {
          toolCallId: part.id ?? `pending-${index}`,
          toolName: part.name ?? "tool",
          args: part.arguments ?? parsePartialJson(part.argsText),
          isError: false,
          status: "running",
        };
        if (tool.toolName === "artifact") return <ArtifactCard key={index} tool={tool} cwd={cwd} />;
        return <ToolCard key={index} tool={tool} cwd={cwd} blocked={blocked} />;
      })}
      <span className="cursor" />
    </div>
  );
}

function userImages(message: AgentMessage): ImageContent[] {
  const content = "content" in message ? message.content : undefined;
  if (!Array.isArray(content)) return [];
  return content.filter((part): part is ImageContent => part.type === "image");
}


/**
 * Reasoning reads as prose, so it is shown, not filed away behind a control.
 * The label is the only control: no icon competes with the text it heads.
 */
function Thinking({ text }: { text: string }) {
  const [shown, setShown] = useState(useSettings().showThinking);
  // A reasoning part can arrive before any of its text does; heading an empty
  // block would announce thinking that is not on screen yet.
  if (text.trim() === "") return null;
  return (
    <div className={`thinking ${shown ? "" : "hidden"}`}>
      <button
        type="button"
        className="thinking-head"
        aria-expanded={shown}
        onClick={() => setShown(!shown)}
      >
        {shown ? "Thinking:" : "Thinking\u2026"}
      </button>
      {/* Collapsing from the body is a convenience, not the accessible path:
          the header button owns that. Prose stays selectable, so a tap that
          ends a selection must not also fold the block away. */}
      <Fold open={shown}>
        <div
          className="thinking-text"
          onClick={() => {
            if (window.getSelection()?.isCollapsed !== false) setShown(false);
          }}
        >
          {text}
        </div>
      </Fold>
    </div>
  );
}
