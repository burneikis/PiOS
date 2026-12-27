import { joinTranscript, readTranscript, type FileTranscript, type PiSession, type SessionIndex, type SessionRegistry } from "@pios/pi-host";
import { replyMessage, type SessionEntry } from "@pios/protocol";
import { chatLines, handover, historyPage, stamp, type HistoryQuery } from "./pilot-history.ts";
import type { SteeringChat } from "./steering-chat.ts";
import type { SubSessionHost } from "./sub-sessions.ts";

export interface ChatRunnerDeps {
  index: SessionIndex;
  registry: SessionRegistry;
  subSessions: SubSessionHost;
  launchExtras: (sessionId: string) => { extraArgs: string[]; extraEnv: Record<string, string> };
  /** How long a chat has to have been quiet to be started over. */
  freshMs: () => number;
}

/** Runs a steering chat's pi: starts it, starts it over after a quiet spell, and reads the chat back whole. */
export class ChatRunner {
  readonly chat: SteeringChat;
  /** The last thing worth a notification, for apps that notify from their open socket. */
  alert: { text: string; at: number } | undefined;
  private readonly deps: ChatRunnerDeps;
  /** The pi on its way up, and a start over that everything else waits for. */
  private starting: Promise<PiSession> | null = null;
  private freshening: Promise<void> | null = null;

  constructor(chat: SteeringChat, deps: ChatRunnerDeps) {
    this.chat = chat;
    this.deps = deps;
  }

  /** The chat's pi, started from its latest file if it is not running. */
  async start(): Promise<PiSession> {
    await this.freshening;
    return (
      this.deps.registry.get(this.chat.id) ??
      (await (this.starting ??= this.launch().finally(() => {
        this.starting = null;
      })))
    );
  }

  /** For a message of the user's, which after a quiet spell starts the chat over. */
  async startForUser(): Promise<PiSession> {
    this.freshening ??= this.freshen()
      .catch((error: unknown) => console.warn(`[pios] ${this.chat.name} goes on in the session it had`, error))
      .finally(() => {
        this.freshening = null;
      });
    return await this.start();
  }

  /** The whole chat, or null when nothing of it is on disk or in a process. */
  async transcript(): Promise<Pick<FileTranscript, "entries" | "leafId"> | null> {
    const { earlier, current } = await this.files();
    const latest = current ? readTranscript(current) : null;
    const live = this.deps.registry.get(this.chat.id);
    // pi writes a file with its first answer; until then only pi has the rest.
    if (!latest && live && ["running", "idle"].includes(live.info.status)) {
      const page = await live.getEntries().catch(() => null);
      if (page) return page;
    }
    return latest || earlier.length ? joinTranscript(earlier, latest) : null;
  }

  /** What `chat_history` shows the agent of its own chat. */
  async history(query: HistoryQuery): Promise<string> {
    return historyPage(chatLines((await this.transcript())?.entries ?? []), query);
  }

  /** A message of the user's with what it replies to in front, or null when that is not in the chat. */
  async reply(entryId: string, text: string): Promise<string | null> {
    const line = chatLines((await this.transcript())?.entries ?? []).find((line) => line.entryId === entryId);
    if (!line) return null;
    const to = { entryId, number: line.n, from: line.from, text: line.text };
    return replyMessage({ to, text }, line.at === undefined ? undefined : stamp(line.at));
  }

  private async launch(): Promise<PiSession> {
    const { chat, deps } = this;
    const { earlier, current } = await this.files();
    return await deps.registry.create({
      id: chat.id,
      fileId: chat.current.id,
      cwd: chat.cwd,
      name: chat.name,
      // It only steers, so it has no use for a project's code.
      trustProject: false,
      resumeFrom: current,
      earlierFiles: earlier,
      ...(current ? {} : lastModel(joinTranscript(earlier, null).entries)),
      ...deps.launchExtras(chat.id),
    });
  }

  /**
   * Moves the chat on to an empty context when it has been quiet for long
   * enough. Never while it is at work or has a question open: that would lose
   * what it is in the middle of.
   */
  private async freshen(): Promise<void> {
    const { chat, deps } = this;
    await this.starting?.catch(() => {});
    const live = deps.registry.get(chat.id);
    if (live && (live.pendingDialogs.length || !["idle", "cold"].includes(live.info.status))) return;
    const { earlier, current } = await this.files();
    const latest = current ? readTranscript(current) : null;
    const lastAt = latest ? chatLines(latest.entries).at(-1)?.at : undefined;
    if (lastAt === undefined || Date.now() - lastAt < deps.freshMs()) return;

    const open = deps.subSessions
      .list()
      .filter((sub) => sub.parentId === chat.id && sub.status === "running")
      .map((sub) => ({ handle: sub.handle, name: sub.name, cwd: sub.cwd ?? "", waiting: sub.waiting ?? false }));
    const { id } = chat.begin(handover(chatLines(joinTranscript(earlier, latest).entries), open));
    if (!live) return;
    if (!(await deps.registry.startOver(chat.id, { fileId: id, extraArgs: deps.launchExtras(chat.id).extraArgs }))) chat.undo();
  }

  /** Where the chat is on disk: the file its pi is in, and the ones before it. */
  private async files(): Promise<{ earlier: string[]; current?: string }> {
    const { index, registry } = this.deps;
    const live = registry.get(this.chat.id)?.info;
    if (live) return { earlier: live.earlierFiles ?? [], current: live.sessionFile };
    const { fileIds } = this.chat;
    if (fileIds.some((id) => !index.recordFor(id))) await index.warm();
    const paths = fileIds.map((id) => index.recordFor(id)?.path);
    return { earlier: paths.slice(0, -1).filter((path) => path !== undefined), current: paths.at(-1) };
  }
}

/** The model a chat was last on, for the next file of it to start with. */
function lastModel(entries: readonly SessionEntry[]): { model?: string; thinkingLevel?: string } {
  let model: string | undefined;
  let thinkingLevel: string | undefined;
  for (const entry of entries as readonly Record<string, any>[]) {
    if (entry.type === "model_change") model = `${entry.provider}/${entry.modelId}`;
    else if (entry.message?.role === "assistant" && entry.message.model) model = `${entry.message.provider}/${entry.message.model}`;
    else if (entry.type === "thinking_level_change") thinkingLevel = entry.thinkingLevel;
  }
  return { model, thinkingLevel };
}
