import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createWriteStream, mkdirSync, readFileSync, type WriteStream } from "node:fs";
import { join } from "node:path";
import { JOB_RESULT_TAG, type BackgroundJob, type JobStatus } from "@pios/protocol";
import { writePrivateJson } from "./private-file.ts";

/**
 * Commands the agent runs in the background, owned by the daemon.
 *
 * Not by pi: a session's pi is stopped once it has been idle a while, and a
 * test run that died with it would never come back. The daemon outlives
 * every session, so it runs the command, keeps the log, and hands the result
 * to the session when it ends, waking the session first if it has to.
 */

export interface JobHostOptions {
  /** Logs and the record of jobs that still owe their session a result. */
  dir: string;
  maxPerSession?: number;
  maxTotal?: number;
  /** Laid over the daemon's own environment for every command. */
  env?: Record<string, string>;
  /** Any change worth showing: a start, an end, new output. */
  onChange?: () => void;
  /** A job ended and its session should hear about it. */
  onFinish?: (job: JobRecord) => void;
}

export interface JobRecord {
  id: string;
  sessionId: string;
  command: string;
  cwd: string;
  status: JobStatus;
  startedAt: number;
  endedAt?: number;
  exitCode?: number;
  /** Who stopped it, when it was stopped rather than ending by itself. */
  stoppedBy?: "user" | "agent";
  logPath: string;
  /** The result has reached the session, or nobody needs it to. */
  delivered: boolean;
  /**
   * Stopped along with the turn the user stopped. The session hears about it
   * when its next turn starts, not at once: a result now would start a turn
   * the user has just stopped.
   */
  held?: boolean;
  /** Stopped because the user stopped the turn, for the wording of its result. */
  withTurn?: boolean;
}

interface Running {
  proc: ChildProcess;
  log: WriteStream;
  logBytes: number;
  lines: string[];
  partial: string;
  timer: NodeJS.Timeout;
}

export const DEFAULT_TIMEOUT_MINUTES = 60;
export const MAX_TIMEOUT_MINUTES = 24 * 60;
const DEFAULT_PER_SESSION = 4;
const DEFAULT_TOTAL = 16;
/** Lines kept in memory per job: the result message's tail and the card's. */
const TAIL_LINES = 50;
/**
 * Characters kept of each of those lines, from its end. Output with no
 * newline is one endless line, and the tail goes to the model and every app.
 */
const MAX_LINE_CHARS = 500;
/** A log past this keeps its start and drops the rest: the tail is in memory. */
const MAX_LOG_BYTES = 50 * 1024 * 1024;
/** Finished jobs kept for the apps, newest last. */
const KEEP_FINISHED = 40;
const KILL_GRACE_MS = 5_000;
const VERSION = 1;

export class JobLimitError extends Error {}

export class JobHost {
  private readonly options: JobHostOptions;
  private readonly jobs = new Map<string, JobRecord>();
  private readonly running = new Map<string, Running>();
  /** The tail of each finished job, which no longer has a process to read. */
  private readonly finishedTail = new Map<string, string[]>();
  /** New on every start: pi is restarted with the daemon, and gets the new one. */
  private readonly secretToken = randomBytes(32).toString("base64url");
  private counter = 0;
  private changeTimer: NodeJS.Timeout | null = null;

  constructor(options: JobHostOptions) {
    this.options = options;
    mkdirSync(options.dir, { recursive: true, mode: 0o700 });
    this.load();
  }

  /**
   * What the daemon's own pi processes show to reach the job routes. Only a
   * session started by this daemon has it in its environment, so pi run from
   * the TUI has no background jobs.
   */
  get token(): string {
    return this.secretToken;
  }

  checkToken(given: string | undefined): boolean {
    if (!given) return false;
    const a = Buffer.from(given);
    const b = Buffer.from(this.secretToken);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  start(input: { sessionId: string; command: string; cwd: string; timeoutMinutes?: number }): JobRecord {
    const live = [...this.running.keys()].map((id) => this.jobs.get(id)!);
    const perSession = this.options.maxPerSession ?? DEFAULT_PER_SESSION;
    if (live.filter((job) => job.sessionId === input.sessionId).length >= perSession) {
      throw new JobLimitError(`${perSession} background jobs are already running in this session; wait for one or stop one`);
    }
    const total = this.options.maxTotal ?? DEFAULT_TOTAL;
    if (live.length >= total) {
      throw new JobLimitError(`${total} background jobs are already running on this machine`);
    }

    const id = this.nextId();
    const job: JobRecord = {
      id,
      sessionId: input.sessionId,
      command: input.command,
      cwd: input.cwd,
      status: "running",
      startedAt: Date.now(),
      logPath: join(this.options.dir, `${id}.log`),
      delivered: false,
    };
    const log = createWriteStream(job.logPath, { mode: 0o600 });
    // A full disk or a removed directory loses the log, not the job: the
    // tail is kept in memory and is what the result carries.
    log.on("error", (error) => console.warn(`[pios] job ${id} log: ${error.message}`));
    // Its own process group, so a stop reaches what the command started too:
    // `pnpm test` is a tree of processes, and killing the shell alone leaves
    // the tests running with nobody to report them.
    const proc = spawn("bash", ["-c", input.command], {
      cwd: input.cwd,
      env: { ...process.env, ...this.options.env, PIOS_BACKGROUND_JOB: id },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const minutes = clampTimeout(input.timeoutMinutes);
    const state: Running = {
      proc,
      log,
      logBytes: 0,
      lines: [],
      partial: "",
      timer: setTimeout(() => this.kill(id, "timed_out"), minutes * 60_000),
    };
    this.jobs.set(id, job);
    this.running.set(id, state);

    const onData = (chunk: Buffer) => this.output(id, chunk);
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);
    proc.on("error", (error) => {
      this.output(id, Buffer.from(`pios: could not start the command: ${error.message}\n`));
      this.finish(id, 127);
    });
    proc.on("close", (code, signal) => this.finish(id, code ?? (signal ? 128 + signalNumber(signal) : 1)));

    this.trim();
    this.save();
    this.changed(true);
    return job;
  }

  /** Stops a running job; false when there is none by that id. */
  stop(id: string, by: "user" | "agent"): boolean {
    const job = this.jobs.get(id);
    if (!job || !this.running.has(id)) return false;
    job.stoppedBy = by;
    // An agent that stopped its own job already knows; telling it again
    // would start a turn to say nothing new.
    if (by === "agent") job.delivered = true;
    this.kill(id, "stopped");
    return true;
  }

  /**
   * The user stopped this session's turn, and its running jobs go with it.
   * Their results wait for the session's next turn; see `release`.
   */
  stopSession(sessionId: string): number {
    let stopped = 0;
    for (const job of this.jobs.values()) {
      if (job.sessionId !== sessionId || !this.running.has(job.id)) continue;
      job.stoppedBy = "user";
      job.held = true;
      job.withTurn = true;
      this.kill(job.id, "stopped");
      stopped++;
    }
    if (stopped) this.save();
    return stopped;
  }

  /**
   * The session has a new turn: the results held back since its last stop
   * are due now. Returns the ones that have ended; one still shutting down
   * goes out as usual when it does.
   */
  release(sessionId: string): JobRecord[] {
    const due: JobRecord[] = [];
    for (const job of this.jobs.values()) {
      if (job.sessionId !== sessionId || !job.held) continue;
      job.held = false;
      if (!this.running.has(job.id) && !job.delivered) due.push(job);
    }
    if (due.length) this.save();
    return due;
  }

  get(id: string): JobRecord | undefined {
    return this.jobs.get(id);
  }

  /** The last lines of output, for a result or a card. */
  tail(id: string, lines = TAIL_LINES): string[] {
    const state = this.running.get(id);
    const kept = state ? [...state.lines, ...(state.partial ? [state.partial] : [])] : this.finishedTail.get(id) ?? [];
    return kept.slice(-lines);
  }

  /** Every job the apps should show: all running ones and the recent finished. */
  list(tailLines = 10): BackgroundJob[] {
    return [...this.jobs.values()].map((job) => ({
      jobId: job.id,
      sessionId: job.sessionId,
      command: job.command,
      status: job.status,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      exitCode: job.exitCode,
      stoppedBy: job.stoppedBy,
      tail: job.status === "running" ? this.tail(job.id, tailLines) : [],
    }));
  }

  /** Finished jobs whose session has not heard about them yet, and should now. */
  undelivered(): JobRecord[] {
    return [...this.jobs.values()].filter((job) => job.status !== "running" && !job.delivered && !job.held);
  }

  markDelivered(id: string): void {
    const job = this.jobs.get(id);
    if (!job || job.delivered) return;
    job.delivered = true;
    this.save();
  }

  /** Stops every job of a session that is gone for good. */
  forgetSession(sessionId: string): void {
    for (const job of this.jobs.values()) {
      if (job.sessionId !== sessionId) continue;
      job.delivered = true;
      if (this.running.has(job.id)) this.kill(job.id, "stopped");
    }
    this.save();
  }

  /**
   * The daemon is stopping, and every job with it. Each is recorded as
   * interrupted and still owed to its session, which hears about it once the
   * daemon is back.
   */
  closeAll(): void {
    for (const id of [...this.running.keys()]) {
      const state = this.running.get(id)!;
      const job = this.jobs.get(id)!;
      clearTimeout(state.timer);
      killGroup(state.proc, "SIGKILL");
      state.log.end();
      this.finishedTail.set(id, this.tail(id));
      this.running.delete(id);
      job.status = "interrupted";
      job.endedAt = Date.now();
    }
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.save();
  }

  private output(id: string, chunk: Buffer): void {
    const state = this.running.get(id);
    if (!state) return;
    if (state.logBytes < MAX_LOG_BYTES) {
      const room = MAX_LOG_BYTES - state.logBytes;
      state.log.write(chunk.length <= room ? chunk : chunk.subarray(0, room));
      state.logBytes += chunk.length;
      if (state.logBytes >= MAX_LOG_BYTES) state.log.write("\n[pios: log cut at 50 MB; the end is in the result]\n");
    }
    // Carriage returns redraw a line in place, as progress bars do; only the
    // last drawing of each line is worth keeping.
    const text = state.partial + chunk.toString("utf8");
    const pieces = text.split("\n");
    state.partial = clipLine(lastDrawn(pieces.pop() ?? ""));
    for (const piece of pieces) state.lines.push(clipLine(lastDrawn(piece)));
    if (state.lines.length > TAIL_LINES) state.lines.splice(0, state.lines.length - TAIL_LINES);
    this.changed(false);
  }

  private kill(id: string, status: "stopped" | "timed_out"): void {
    const state = this.running.get(id);
    const job = this.jobs.get(id);
    if (!state || !job) return;
    job.status = status;
    killGroup(state.proc, "SIGTERM");
    setTimeout(() => {
      if (this.running.has(id)) killGroup(state.proc, "SIGKILL");
    }, KILL_GRACE_MS).unref();
  }

  private finish(id: string, exitCode: number): void {
    const state = this.running.get(id);
    const job = this.jobs.get(id);
    if (!state || !job) return;
    clearTimeout(state.timer);
    state.log.end();
    this.finishedTail.set(id, this.tail(id));
    this.running.delete(id);
    job.exitCode = exitCode;
    job.endedAt = Date.now();
    if (job.status === "running") job.status = exitCode === 0 ? "done" : "failed";
    this.save();
    this.changed(true);
    if (!job.delivered && !job.held) this.options.onFinish?.(job);
  }

  /** Starts and ends go out at once; output at most once a second. */
  private changed(now: boolean): void {
    if (now) {
      if (this.changeTimer) clearTimeout(this.changeTimer);
      this.changeTimer = null;
      this.options.onChange?.();
      return;
    }
    if (this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      this.options.onChange?.();
    }, 1_000);
    this.changeTimer.unref();
  }

  /** Drops the oldest finished jobs that nobody is owed. */
  private trim(): void {
    const finished = [...this.jobs.values()].filter((job) => job.status !== "running" && job.delivered);
    for (const job of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED))) {
      this.jobs.delete(job.id);
      this.finishedTail.delete(job.id);
    }
  }

  private nextId(): string {
    this.counter += 1;
    return `j${Date.now().toString(36)}${this.counter.toString(36)}`;
  }

  private get statePath(): string {
    return join(this.options.dir, "jobs.json");
  }

  private save(): void {
    const jobs = [...this.jobs.values()].map((job) => ({ ...job, tail: this.tail(job.id) }));
    writePrivateJson(this.statePath, { v: VERSION, jobs });
  }

  /** Jobs from before a restart: none still runs, but some are still owed. */
  private load(): void {
    try {
      const data = JSON.parse(readFileSync(this.statePath, "utf8")) as { v?: unknown; jobs?: unknown };
      if (data.v !== VERSION || !Array.isArray(data.jobs)) return;
      for (const raw of data.jobs as (JobRecord & { tail?: string[] })[]) {
        if (typeof raw?.id !== "string" || typeof raw.sessionId !== "string") continue;
        const { tail, ...job } = raw;
        if (job.status === "running") {
          // The daemon died without closing: the process is gone with it.
          job.status = "interrupted";
          job.endedAt = job.endedAt ?? Date.now();
        }
        this.jobs.set(job.id, job);
        this.finishedTail.set(job.id, Array.isArray(tail) ? tail : []);
      }
    } catch {
      // Missing or unreadable: nothing is owed.
    }
  }
}

function clampTimeout(minutes: number | undefined): number {
  if (minutes === undefined || !Number.isFinite(minutes) || minutes <= 0) return DEFAULT_TIMEOUT_MINUTES;
  return Math.min(MAX_TIMEOUT_MINUTES, Math.max(1, Math.round(minutes)));
}

function lastDrawn(line: string): string {
  const cut = line.lastIndexOf("\r", line.length - 2);
  return (cut >= 0 ? line.slice(cut + 1) : line).replace(/\r$/, "");
}

function clipLine(line: string): string {
  return line.length > MAX_LINE_CHARS ? `...${line.slice(-MAX_LINE_CHARS)}` : line;
}

function killGroup(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (proc.pid === undefined) return;
  try {
    process.kill(-proc.pid, signal);
  } catch {
    try {
      proc.kill(signal);
    } catch {
      // Already gone.
    }
  }
}

function signalNumber(signal: NodeJS.Signals): number {
  const numbers: Partial<Record<NodeJS.Signals, number>> = { SIGINT: 2, SIGKILL: 9, SIGTERM: 15, SIGHUP: 1 };
  return numbers[signal] ?? 0;
}

/** Minutes and seconds, as a person reads a run time. */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * What the session is told when a job ends. A marker the apps recognise,
 * so they can show it as a result rather than as something the user typed.
 */
export function resultMessage(job: JobRecord, tail: string[]): string {
  const duration = formatDuration((job.endedAt ?? Date.now()) - job.startedAt);
  const headline: Record<JobStatus, string> = {
    running: "is still running",
    done: "finished",
    failed: `failed with exit code ${job.exitCode}`,
    stopped: job.withTurn
      ? "was stopped when the user stopped your turn"
      : job.stoppedBy === "user"
        ? "was stopped by the user"
        : "was stopped",
    timed_out: "was stopped because it ran past its time limit",
    interrupted: "was stopped because pios restarted; run it again if you still need it",
  };
  const attrs = [
    `id="${job.id}"`,
    `status="${job.status}"`,
    job.exitCode !== undefined ? `exit="${job.exitCode}"` : "",
    `duration="${duration}"`,
  ].filter(Boolean).join(" ");
  const lines = [
    `<${JOB_RESULT_TAG} ${attrs}>`,
    `Background job ${job.id} ${headline[job.status]} after ${duration}: ${job.command}`,
    `Full log: ${job.logPath}`,
  ];
  if (tail.length) lines.push(`Last ${tail.length} lines:`, ...tail);
  lines.push(`</${JOB_RESULT_TAG}>`);
  return lines.join("\n");
}
