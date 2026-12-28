import type { BackgroundJob, ServerFrame } from "@pios/protocol";
import { onLocalClock } from "./clock.ts";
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
    this.jobs = onLocalClock(frame.jobs, frame.now);
    this.handlers.emit(this.jobs);
    return true;
  }
}
