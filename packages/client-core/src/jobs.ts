import type { BackgroundJob, ServerFrame } from "@pios/protocol";
import { Listeners } from "./listeners.ts";

/**
 * Background jobs on the machine, as the daemon last reported them.
 *
 * The daemon sends the whole list on connect and on every change, so this
 * only ever replaces it; nothing here is worked out locally.
 */
export class JobStore {
  private jobs: BackgroundJob[] = [];
  private readonly handlers = new Listeners<[readonly BackgroundJob[]]>();

  private readonly sendStop: (jobId: string) => boolean;

  constructor(sendStop: (jobId: string) => boolean) {
    this.sendStop = sendStop;
  }

  all(): readonly BackgroundJob[] {
    return this.jobs;
  }

  get(jobId: string): BackgroundJob | undefined {
    return this.jobs.find((job) => job.jobId === jobId);
  }

  /** A session's jobs, running ones first, then the newest. */
  forSession(sessionId: string): BackgroundJob[] {
    return this.jobs
      .filter((job) => job.sessionId === sessionId)
      .sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || b.startedAt - a.startedAt);
  }

  running(sessionId: string): number {
    return this.jobs.filter((job) => job.sessionId === sessionId && job.status === "running").length;
  }

  /** Stops a job for every device; the agent is told the user stopped it. */
  stop(jobId: string): boolean {
    return this.sendStop(jobId);
  }

  subscribe(handler: (jobs: readonly BackgroundJob[]) => void): () => void {
    return this.handlers.add(handler);
  }

  /** True when the frame was the job list. */
  onFrame(frame: ServerFrame): boolean {
    if (frame.type !== "jobs") return false;
    // Times are the daemon's; moved onto this clock so a run time counted
    // here does not start minutes off on a device whose clock is.
    const skew = frame.now === undefined ? 0 : Date.now() - frame.now;
    this.jobs = frame.jobs.map((job) => ({
      ...job,
      startedAt: job.startedAt + skew,
      endedAt: job.endedAt === undefined ? undefined : job.endedAt + skew,
    }));
    this.handlers.emit(this.jobs);
    return true;
  }
}
