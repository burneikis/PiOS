import type { PiSession } from "@pios/pi-host";
import { sessionQuestionMessage, type ExtensionUiRequest } from "@pios/protocol";
import type { ArtifactStore } from "./artifacts.ts";
import { resultMessage, type JobHost, type JobRecord } from "./jobs.ts";
import { questionText } from "./pilot.ts";
import type { SubSessionHost, SubSessionRecord } from "./sub-sessions.ts";

export interface DeliveryDeps {
  jobs: JobHost;
  subSessions: SubSessionHost;
  artifacts: ArtifactStore;
  /** The session under an id, woken if it has to be. Undefined when it is gone. */
  session: (sessionId: string) => Promise<PiSession | undefined>;
  /** Whether a session still waits on a dialog. */
  isAsking: (sessionId: string, requestId: string) => boolean;
}

const MAX_TRIES = 3;
const RETRY_STEP_MS = 10_000;

/**
 * Messages the daemon owes a session: a job's result, a sub-session's answer,
 * a task's question. Each is a steer when the agent is mid-turn, a new turn
 * when it is not, and a wake first when its pi was stopped.
 */
export class Deliveries {
  private readonly deps: DeliveryDeps;

  constructor(deps: DeliveryDeps) {
    this.deps = deps;
  }

  /** What ended with the daemon: whoever waits for it is told so now. */
  sendOwed(): void {
    for (const job of this.deps.jobs.undelivered()) this.jobResult(job);
    for (const record of this.deps.subSessions.undelivered()) this.answer(record, record.answer ?? "");
  }

  /** Tells a session one of its jobs ended. */
  jobResult(job: JobRecord): void {
    const { jobs } = this.deps;
    void this.attempt(`job ${job.id} result not delivered`, async () => {
      const session = await this.deps.session(job.sessionId);
      // With the session gone, nobody is left to tell.
      if (session) await steer(session, resultMessage(job, jobs.tail(job.id)));
      jobs.markDelivered(job.id);
    });
  }

  /** Gives a parent its sub-session's answer. */
  answer(record: SubSessionRecord, answer: string): void {
    const { subSessions } = this.deps;
    void this.attempt(`sub-session ${record.id} answer not delivered`, async () => {
      const parent = await this.deps.session(record.parentId);
      if (parent) await steer(parent, subSessions.message(record, answer, this.deps.artifacts.madeBy(record.id)));
      subSessions.markDelivered(record.id);
    });
  }

  /** Passes a task's question on to its chat. */
  question(record: SubSessionRecord, request: ExtensionUiRequest): void {
    const passOn = async () => {
      const chat = await this.deps.session(record.parentId);
      if (!chat) throw new Error("the chat could not be started");
      const text = questionText(request, "\n");
      await steer(chat, sessionQuestionMessage({ handle: record.handle, name: record.name, requestId: request.id, text }));
    };
    // Answered in the meantime, there is nothing left to pass on.
    const stillOpen = () => this.deps.isAsking(record.id, request.id);
    void this.attempt(`question from ${record.id} not passed on`, passOn, stillOpen);
  }

  private async attempt(failure: string, deliver: () => Promise<void>, worthRetrying = () => true, tries = 1): Promise<void> {
    try {
      await deliver();
    } catch (error) {
      console.warn(`[pios] ${failure} (try ${tries})`, error);
      if (tries >= MAX_TRIES) return;
      const retry = () => {
        if (worthRetrying()) void this.attempt(failure, deliver, worthRetrying, tries + 1);
      };
      setTimeout(retry, RETRY_STEP_MS * tries).unref();
    }
  }
}

async function steer(session: PiSession, text: string): Promise<void> {
  const result = await session.prompt(text, { streamingBehavior: "steer" });
  if (!result.accepted) throw new Error(result.error ?? "prompt refused");
}
