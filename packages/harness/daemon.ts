type Env = Record<string, string | undefined>;

export interface JobsClient {
  call(path: "start" | "status" | "stop", body: Record<string, unknown>, signal?: AbortSignal): Promise<JobView>;
}

export interface JobView {
  id: string;
  command: string;
  cwd: string;
  status: string;
  startedAt: number;
  endedAt?: number;
  exitCode?: number;
  logPath: string;
  tail: string[];
}

/** The daemon's job routes, when this pi was started by the daemon. */
export function jobsClient(env: Env, fetcher: typeof fetch = fetch): JobsClient | null {
  const post = daemonPost(env, fetcher);
  if (!post) return null;
  return {
    async call(path, body, signal) {
      const { job } = await post<{ job?: JobView }>(`/jobs/${path}`, body, signal);
      if (!job) throw new Error("pios answered 200");
      return job;
    },
  };
}

export interface SubSessionView {
  /** "s1": what the model calls it. */
  handle: string;
  /** The full id, kept in the call's details for the apps, never in the text. */
  sessionId: string;
  name: string;
  cwd: string;
  status: string;
  waitingOnUser?: boolean;
  activity?: string;
  startedAt: number;
  endedAt?: number;
  answer?: string;
  /** Set when pilot started it for a project, whose chat it answers to. */
  project?: string;
}

export interface StoppedView {
  /** Whether the session itself was at work. */
  working: boolean;
  jobs: number;
  sessions: number;
}

export interface SessionsClient {
  call<T>(
    path: "start" | "result" | "read" | "list" | "answer" | "stop" | "history" | "todos" | "projects" | "message" | "notes" | "artifact",
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T>;
}

/** The daemon's sub-session routes, when this pi was started by the daemon. */
export function sessionsClient(env: Env, fetcher: typeof fetch = fetch): SessionsClient | null {
  const post = daemonPost(env, fetcher);
  return post && { call: (path, body, signal) => post(`/agent/sessions/${path}`, body, signal) };
}

/** Posts JSON to the daemon as this pi, or null when no daemon started it. A refusal throws in the daemon's own words. */
function daemonPost(env: Env, fetcher: typeof fetch) {
  const base = env.PIOS_JOBS_URL;
  const token = env.PIOS_JOBS_TOKEN;
  if (!base || !token) return null;
  return async <T>(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
    const response = await fetcher(new URL(path, base), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    const data = (await response.json().catch(() => ({}))) as { message?: string; error?: string };
    if (!response.ok) throw new Error(data.message ?? data.error ?? `pios answered ${response.status}`);
    return data as T;
  };
}
