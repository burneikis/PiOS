import { useState } from "react";
import type { SubSession, SubSessionResult, ToolExecution } from "@pios/protocol";
import { useSubSessions } from "../client-provider.tsx";
import { useFileAccess } from "../files.ts";
import { useSessionLinks } from "../open-session.tsx";
import { folderOf } from "../format.ts";
import { ArtifactRow } from "./artifact-card.tsx";
import { BranchIcon, CheckIcon, ChevronRightIcon, CloseIcon } from "./icons.tsx";
import { useElapsed } from "./job-cards.tsx";
import { Resize } from "./fold.tsx";
import { ToolCard } from "./tool-card.tsx";

/**
 * Sub-sessions in the chat: the sessions an agent started, with what each is
 * doing now, and the answer each sent back. A row opens its session.
 */

/**
 * The sub-session a `session_start` call started, once its result has said
 * which: by id from the call's details, or by the handle ("s1") its text
 * gave the model, which is all a call read back without details has.
 */
function startedBy(tool: ToolExecution): { id?: string; handle?: string } {
  const result = tool.result as { details?: { sessionId?: unknown }; content?: { text?: string }[] } | undefined;
  const id = result?.details?.sessionId;
  if (typeof id === "string") return { id };
  const text = Array.isArray(result?.content) ? result.content.map((part) => part.text ?? "").join("") : "";
  return { handle: /^Started session (s\d+)\b/.exec(text)?.[1] };
}

/** One of this chat's sub-sessions, by id or by the handle its agent knows it by. */
function useSubSession(ref: { id?: string; handle?: string }): SubSession | undefined {
  const parent = useFileAccess()?.sessionId;
  return useSubSessions().find((s) =>
    ref.id ? s.sessionId === ref.id : Boolean(ref.handle) && s.handle === ref.handle && s.parentId === parent,
  );
}

/**
 * One or more `session_start` calls in a row, as one card: a call that
 * failed, or has not answered yet, keeps its plain tool row.
 */
export function SessionStartGroup({ tools, cwd }: { tools: ToolExecution[]; cwd?: string }) {
  const all = useSubSessions();
  const parent = useFileAccess()?.sessionId;
  const rows = tools.map((tool) => {
    const ref = startedBy(tool);
    const session = all.find((s) =>
      ref.id ? s.sessionId === ref.id : Boolean(ref.handle) && s.handle === ref.handle && s.parentId === parent,
    );
    return { tool, session };
  });
  const started = rows.filter((row) => row.session);
  if (!started.length) {
    return (
      <>
        {tools.map((tool) => (
          <ToolCard key={tool.toolCallId} tool={tool} cwd={cwd} />
        ))}
      </>
    );
  }
  return (
    <>
      <div className="sub-card">
        <div className="sub-card-head muted">
          <BranchIcon width={14} height={14} aria-hidden="true" />
          {started.length === 1 ? "1 session started" : `${started.length} sessions started`}
        </div>
        {started.map(({ session }) => (
          <SubSessionRow key={session!.sessionId} session={session!} here={cwd} />
        ))}
      </div>
      {rows
        .filter((row) => !row.session)
        .map(({ tool }) => (
          <ToolCard key={tool.toolCallId} tool={tool} cwd={cwd} />
        ))}
    </>
  );
}

/** The folder a session works in, when it is not the one this chat is in. */
function elsewhere(session: SubSession | undefined, here: string | undefined): string | undefined {
  return session?.cwd && session.cwd !== here ? folderOf(session) : undefined;
}

function SubSessionRow({ session, here }: { session: SubSession; here?: string }) {
  const links = useSessionLinks();
  const running = session.status === "running";
  const elapsed = useElapsed(session.startedAt);
  const ended = session.endedAt ? clockOf(session.endedAt - session.startedAt) : "";
  const icon = session.waiting ? (
    <span className="sub-dot asking" aria-hidden="true" />
  ) : running ? (
    <span className="job-dot" aria-hidden="true" />
  ) : session.status === "done" ? (
    <CheckIcon className="job-icon ok" width={15} height={15} />
  ) : (
    <CloseIcon className="job-icon bad" width={15} height={15} />
  );
  const now = session.waiting
    ? "asked you a question"
    : running
      ? (session.activity ?? "starting")
      : endedText(session.status);
  const meta = session.waiting ? "waiting on you" : running ? `running ${elapsed}` : ended;
  return (
    <button type="button" className="sub-row" onClick={() => links.open(session.sessionId)}>
      <span className="sub-icon">{icon}</span>
      <span className="sub-text">
        <span className="line">{session.name}</span>
        <span className="muted line">{[elsewhere(session, here), now].filter(Boolean).join(" · ")}</span>
      </span>
      <span className={`sub-meta${session.waiting ? " asking" : ""}`}>{meta}</span>
      <ChevronRightIcon className="caret" width={14} height={14} />
    </button>
  );
}

/** A sub-session's answer, where it came back into the parent. */
export function SessionResultCard({ result, cwd }: { result: SubSessionResult; cwd?: string }) {
  const links = useSessionLinks();
  const session = useSubSession({ handle: result.handle });
  const [open, setOpen] = useState(false);
  const folder = elsewhere(session, cwd);
  const ok = result.status === "done";
  const long = result.answer.length > 280 || result.answer.split("\n").length > 4;
  return (
    <div className={`job-card result sub-result ${ok ? "ok" : "bad"}`}>
      <button
        type="button"
        className="job-head"
        disabled={!session}
        onClick={() => session && links.open(session.sessionId)}
      >
        {ok ? <CheckIcon className="job-icon" width={15} height={15} /> : <CloseIcon className="job-icon" width={15} height={15} />}
        <span className="sub-name line">
          {result.name}
          {folder ? <span className="muted"> · {folder}</span> : null}
        </span>
        <span className="job-status">{resultStatus(result)}</span>
        <ChevronRightIcon className="caret" width={14} height={14} />
      </button>
      <Resize id={open ? "whole" : "clipped"}>
        <div className={`sub-answer${open || !long ? "" : " clipped"}`}>{result.answer || "No answer."}</div>
      </Resize>
      {long ? (
        <button type="button" className="ghost small sub-more" onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Show all"}
        </button>
      ) : null}
      {result.artifacts?.map((artifact) => <ArtifactRow key={artifact.id} artifact={artifact} />)}
    </div>
  );
}

/**
 * At the top of a sub-session: which session started it, and that its
 * answer goes back there. A link back, since that is where the user came from.
 */
export function ParentBanner({ sessionId }: { sessionId: string }) {
  const links = useSessionLinks();
  const sub = useSubSessions().find((s) => s.sessionId === sessionId);
  if (!sub) return null;
  const parent = links.label(sub.parentId) ?? "Another session";
  const pending = sub.status === "running";
  return (
    <p className="sub-banner muted">
      <button type="button" className="link" onClick={() => links.open(sub.parentId)}>
        {parent}
      </button>{" "}
      started this session. {pending ? "When it finishes, its last answer goes back there." : "Its answer went back there."}
    </p>
  );
}

/** The parent's name, for the label over the first prompt it sent. */
export function useParentLabel(sessionId: string): string | undefined {
  const links = useSessionLinks();
  const sub = useSubSessions().find((s) => s.sessionId === sessionId);
  return sub ? (links.label(sub.parentId) ?? "another session") : undefined;
}

function endedText(status: SubSession["status"]): string {
  switch (status) {
    case "done":
      return "finished";
    case "failed":
      return "stopped on an error";
    case "stopped":
      return "stopped by you";
    case "interrupted":
      return "stopped by a restart";
    default:
      return "";
  }
}

function resultStatus(result: SubSessionResult): string {
  switch (result.status) {
    case "done":
      return `done · ${result.duration}`;
    case "failed":
      return `error · ${result.duration}`;
    case "stopped":
      return `stopped · ${result.duration}`;
    case "interrupted":
      return "stopped by a restart";
    default:
      return "running";
  }
}

function clockOf(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}
