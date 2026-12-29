import { questionsOf, type ListedSession, type SessionQuestion } from "@pios/protocol";
import { useState } from "react";
import { useClient, useSubSessions } from "../client-provider.tsx";
import { useFileAccess } from "../files.ts";
import { basename } from "../format.ts";
import { useSessionLinks } from "../open-session.tsx";
import { Fold } from "./fold.tsx";
import { CheckIcon, ChevronRightIcon, FolderIcon, ListIcon } from "./icons.tsx";
import { QuestionCard } from "./question-card.tsx";

/** Pilot's cards: the list it looked up, and a question one of its sessions asked. */

const GROUPS = [
  { state: "needs_you", title: "Needs you" },
  { state: "running", title: "Running" },
  { state: "unread", title: "Finished" },
  { state: "idle", title: "Recent" },
] as const;

/** What `sessions_list` found when it ran. Idle sessions only stand in when there is nothing else. */
export function SessionListCard({ sessions }: { sessions: ListedSession[] }) {
  const links = useSessionLinks();
  const busy = sessions.filter((s) => s.state !== "idle");
  const shown = busy.length ? busy : sessions.slice(0, 5);
  const folders = new Set(shown.map((s) => s.cwd)).size;
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  return (
    <div className="sub-card">
      <div className="sub-card-head muted">
        <ListIcon width={14} height={14} />
        {busy.length
          ? `${count(shown.length, "session")} in ${count(folders, "folder")}`
          : shown.length
            ? "Nothing running or waiting"
            : "No sessions yet"}
      </div>
      {GROUPS.map(({ state, title }) => {
        const rows = shown.filter((s) => s.state === state);
        if (!rows.length) return null;
        return (
          <section key={state} className="listed-group" aria-label={title}>
            <h4 className="muted">{title}</h4>
            {rows.map((s) => (
              <button key={s.sessionId} type="button" className="sub-row" onClick={() => links.open(s.sessionId)}>
                <span className="sub-icon">{markOf(state)}</span>
                <span className="sub-text">
                  <span className="line">{s.name}</span>
                  <span className="muted line">{`${s.project ?? basename(s.cwd)}${detailOf(s)}`}</span>
                </span>
                <span className={`sub-meta${state === "needs_you" ? " asking" : ""}`}>{metaOf(s)}</span>
                <ChevronRightIcon className="caret" width={14} height={14} />
              </button>
            ))}
          </section>
        );
      })}
    </div>
  );
}

/** Which project a `project_message` call wrote to, once it has. */
export function projectOf(result: unknown): { projectId: string; name: string } | null {
  const details = (result as { details?: { projectId?: unknown; name?: unknown } } | undefined)?.details;
  if (typeof details?.projectId !== "string" || typeof details.name !== "string") return null;
  return { projectId: details.projectId, name: details.name };
}

/** Something pilot passed on to a project's chat, and the way there. */
export function PassedOnCard({ projectId, name }: { projectId: string; name: string }) {
  const links = useSessionLinks();
  return (
    <div className="sub-card">
      <button type="button" className="sub-row" onClick={() => links.open(projectId)}>
        <span className="sub-icon">
          <FolderIcon width={15} height={15} />
        </span>
        <span className="sub-text">
          <span className="line">{name}</span>
          <span className="muted line">Passed on to its chat</span>
        </span>
        <ChevronRightIcon className="caret" width={14} height={14} />
      </button>
    </div>
  );
}

function markOf(state: ListedSession["state"]) {
  if (state === "needs_you") return <span className="sub-dot asking" />;
  if (state === "running") return <span className="sub-dot busy" />;
  if (state === "unread") return <CheckIcon className="job-icon ok" width={15} height={15} />;
  return <span className="sub-dot" />;
}

function detailOf(session: ListedSession): string {
  if (!session.detail) return "";
  return ` · ${session.state === "needs_you" ? "asks: " : ""}${session.detail}`;
}

function metaOf(session: ListedSession): string {
  if (session.state === "needs_you") return "question";
  if (session.state === "running") return "running";
  return session.state === "unread" ? "unread" : "";
}

/** Answers sent from this page, by request id, so a settled card can say what was said. */
const answered = new Map<string, string>();

/**
 * A question from a session pilot started. While it is open the card takes the
 * answer, which goes straight to that session; once it is settled, here or
 * anywhere else, the card keeps the question.
 */
export function SessionQuestionCard({ question }: { question: SessionQuestion }) {
  const client = useClient();
  const links = useSessionLinks();
  const pilot = useFileAccess()?.sessionId;
  const session = useSubSessions().find((s) => s.handle === question.handle && s.parentId === pilot);
  const [sent, setSent] = useState(() => answered.get(question.requestId));
  const dialog = sent === undefined && session?.dialog?.id === question.requestId ? session.dialog : undefined;
  const questions = dialog ? questionsOf(dialog) : null;
  const open = session ? () => links.open(session.sessionId) : undefined;
  const settle = (note: string, answer: { value?: string; cancelled?: boolean }) => {
    if (!session || !client.answerDialog(session.sessionId, question.requestId, answer)) return;
    answered.set(question.requestId, note);
    setSent(note);
  };

  const row = (
    <div className="sub-card settled">
      <button type="button" className="sub-row" disabled={!open} onClick={open}>
        <span className="sub-icon">
          {dialog ? <span className="sub-dot asking" /> : <CheckIcon className="job-icon" width={15} height={15} />}
        </span>
        <span className="sub-text">
          <span className="line">{`${question.name} ${dialog ? "asks" : "asked"}`}</span>
          <span className="muted asked">{question.text}</span>
        </span>
        {/* Another kind of dialog, a permission say, is answered in the session itself. */}
        <span className={`sub-meta${dialog ? " asking" : ""}`}>{dialog ? "Open to answer" : (sent ?? "settled")}</span>
        <ChevronRightIcon className="caret" width={14} height={14} />
      </button>
    </div>
  );
  // One folds away as the other opens, so an answered card shrinks to its row.
  return (
    <div className="session-question">
      <Fold open={Boolean(dialog && questions)}>
        {dialog && questions ? (
          <QuestionCard
            request={dialog}
            questions={questions}
            asker={{ name: question.name, onOpen: open }}
            onAnswer={(value) => settle("Answered", { value })}
            onDecline={() => settle("Not answered", { cancelled: true })}
          />
        ) : null}
      </Fold>
      <Fold open={!(dialog && questions)}>{row}</Fold>
    </div>
  );
}
