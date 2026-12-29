import { useEffect, useRef, useState } from "react";
import type { BackgroundJob, JobResult, ToolExecution } from "@pios/protocol";
import { useClient, useJobs } from "../client-provider.tsx";
import { CheckIcon, ChevronRightIcon, CloseIcon } from "./icons.tsx";
import { Fold } from "./fold.tsx";
import { ToolCard } from "./tool-card.tsx";

/**
 * Background jobs in the chat: the call that started one, the result that
 * came back, and the chip that says one is still going.
 *
 * Kept short on purpose: a job runs beside the conversation, so its card
 * shows the last few lines and no more until it is asked for.
 */

/** The job a `bash_background` call started, once its result has said which. */
export function startedJobId(tool: ToolExecution): string | undefined {
  const result = tool.result as { details?: { jobId?: unknown }; content?: { text?: string }[] } | undefined;
  const id = result?.details?.jobId;
  if (typeof id === "string") return id;
  // A result read back from the transcript may have lost its details; the
  // text the model got always names the job.
  const text = Array.isArray(result?.content) ? result.content.map((part) => part.text ?? "").join("") : "";
  return /background job (\w+)/.exec(text)?.[1];
}

/**
 * A `bash_background` call. While its job runs, a live card with the latest
 * output and a Stop; once it has ended, the plain tool row, since the result
 * shows where it came back.
 */
export function BackgroundToolCard({ tool, cwd }: { tool: ToolExecution; cwd?: string }) {
  const jobs = useJobs();
  const jobId = startedJobId(tool);
  const job = jobId ? jobs.find((j) => j.jobId === jobId) : undefined;
  if (!job || job.status !== "running") return <ToolCard tool={tool} cwd={cwd} />;
  return <RunningJobCard job={job} />;
}

const COLLAPSED_LINES = 3;

function RunningJobCard({ job }: { job: BackgroundJob }) {
  const client = useClient();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const elapsed = useElapsed(job.startedAt);

  return (
    <div className="job-card">
      <div className="job-head">
        <span className="job-dot" aria-hidden="true" />
        <button
          type="button"
          className="job-command line plain-button"
          aria-expanded={open}
          title={job.command}
          onClick={() => setOpen(!open)}
        >
          {oneLine(job.command)}
        </button>
        {confirming ? (
          <>
            <button type="button" className="ghost small" onClick={() => setConfirming(false)}>
              Keep
            </button>
            <button
              type="button"
              className="danger small"
              onClick={() => {
                setConfirming(false);
                client.jobs.stop(job.jobId);
              }}
            >
              Stop job
            </button>
          </>
        ) : (
          <>
            <span className="muted job-meta">in background · {elapsed}</span>
            <button type="button" className="small" onClick={() => setConfirming(true)}>
              Stop
            </button>
          </>
        )}
      </div>
      <Fold open={open}>
        <FullCommand command={job.command} />
      </Fold>
      <button
        type="button"
        className="job-tail"
        aria-expanded={open}
        aria-label={open ? "Show less output" : "Show more output"}
        onClick={() => setOpen(!open)}
      >
        {job.tail.length ? <TailLines tail={job.tail} always={COLLAPSED_LINES} open={open} /> : <div>No output yet</div>}
      </button>
    </div>
  );
}

/**
 * A job's result, where it came back into the conversation. One row; a
 * failure also shows its last two lines, since that is usually the reason.
 */
export function JobResultCard({ result }: { result: JobResult }) {
  const [open, setOpen] = useState(false);
  const ok = result.status === "done";
  return (
    <div className={`job-card result ${ok ? "ok" : "bad"}`}>
      <button type="button" className="job-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        {ok ? <CheckIcon className="job-icon" width={15} height={15} /> : <CloseIcon className="job-icon" width={15} height={15} />}
        <span className="job-command line" title={result.command}>{oneLine(result.command)}</span>
        <span className="job-status">{statusText(result)}</span>
        <ChevronRightIcon className={`caret ${open ? "open" : ""}`} width={14} height={14} />
      </button>
      <Fold open={open}>
        <FullCommand command={result.command} />
      </Fold>
      <Fold open={result.tail.length > 0 && (open || !ok)}>
        <div className="job-tail static">
          <TailLines tail={result.tail} always={ok ? result.tail.length : 2} open={open} />
        </div>
      </Fold>
    </div>
  );
}

/** The newest `always` lines, with the ones before them folded above. */
function TailLines({ tail, always, open }: { tail: string[]; always: number; open: boolean }) {
  const split = Math.max(0, tail.length - always);
  const row = (line: string, index: number) => (
    <div key={index} className="job-line">
      {line || " "}
    </div>
  );
  return (
    <>
      <Fold open={open && split > 0}>{tail.slice(0, split).map(row)}</Fold>
      {tail.slice(split).map(row)}
    </>
  );
}

/** The command as typed, wrapped and selectable, for when the row cuts it. */
function FullCommand({ command }: { command: string }) {
  return <pre className="job-full-command">{command}</pre>;
}

/** A row shows one line; a command over several reads as its first, with a mark. */
function oneLine(command: string): string {
  const lines = command.split("\n");
  return lines.length > 1 ? `${lines[0]} …` : command;
}

export function statusText(result: Pick<JobResult, "status" | "exitCode" | "duration">): string {
  switch (result.status) {
    case "done":
      return `job done · ${result.duration}`;
    case "failed":
      return `job failed · exit ${result.exitCode ?? "?"}`;
    case "stopped":
      return `job stopped · ${result.duration}`;
    case "timed_out":
      return "job timed out";
    case "interrupted":
      return "stopped by a restart";
    default:
      return "running";
  }
}

/** "1 job" in the chat header while any job of this session runs. */
export function JobsChip({ sessionId }: { sessionId: string }) {
  const client = useClient();
  const jobs = useJobs().filter((job) => job.sessionId === sessionId);
  const running = jobs.filter((job) => job.status === "running");
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  if (running.length === 0) return null;
  return (
    <div className="menu" ref={root}>
      <button
        type="button"
        className="chip jobs-chip"
        aria-expanded={open}
        aria-label={`${running.length} background ${running.length === 1 ? "job" : "jobs"} running`}
        onClick={() => setOpen(!open)}
      >
        <span className="job-dot" aria-hidden="true" />
        {running.length} {running.length === 1 ? "job" : "jobs"}
      </button>
      {open ? (
        <div className="menu-popover jobs-popover">
          <div className="jobs-popover-head">Background jobs</div>
          {jobs.slice(0, 8).map((job) => (
            <div key={job.jobId} className="jobs-row">
              {job.status === "running" ? <span className="job-dot" aria-hidden="true" /> : <JobMarkIcon job={job} />}
              <span className="jobs-row-text">
                <span className="job-command line" title={job.command}>{oneLine(job.command)}</span>
                <span className="muted line">
                  {job.status === "running" ? <Elapsed since={job.startedAt} prefix="running " /> : endedText(job)}
                </span>
              </span>
              {job.status === "running" ? (
                <button type="button" className="small" onClick={() => client.jobs.stop(job.jobId)}>
                  Stop
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function JobMarkIcon({ job }: { job: BackgroundJob }) {
  return job.status === "done" ? (
    <CheckIcon className="job-icon ok" width={14} height={14} />
  ) : (
    <CloseIcon className="job-icon bad" width={14} height={14} />
  );
}

function endedText(job: BackgroundJob): string {
  const label = statusText({
    status: job.status,
    exitCode: job.exitCode,
    duration: job.endedAt ? clock(job.endedAt - job.startedAt) : "",
  });
  return label.replace(/^job /, "");
}

/** "1 job" on a session's row while any of its jobs runs. */
export function JobsMark({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <span className="jobs-mark" title={`${count} background ${count === 1 ? "job" : "jobs"} running`}>
      <span className="job-dot" aria-hidden="true" />
      {count} {count === 1 ? "job" : "jobs"}
    </span>
  );
}

function Elapsed({ since, prefix = "" }: { since: number; prefix?: string }) {
  return (
    <>
      {prefix}
      {useElapsed(since)}
    </>
  );
}

/** m:ss since `since`, ticking once a second. */
export function useElapsed(since: number): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return clock(now - since);
}

function clock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}
