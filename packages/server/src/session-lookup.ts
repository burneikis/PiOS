import type { SessionIndex, SessionRegistry } from "@pios/pi-host";
import type { AgentChats } from "./server.ts";
import type { SubSessionHost } from "./sub-sessions.ts";

interface KnownSession {
  id: string;
  name?: string;
  cwd: string;
}

export interface FoundSession extends KnownSession {
  file?: string;
}

interface LookupContext {
  registry: SessionRegistry;
  index: SessionIndex;
  chats?: AgentChats;
}

/** Shorter than this, a prefix is more likely a name. */
const MIN_ID_PREFIX = 4;

/**
 * The session an agent means: one of its own sub-sessions by handle ("s1"),
 * a session by id or by the start of one (8 characters is plenty, as with
 * git commits), or by its exact name. A prefix or name that fits two
 * sessions is refused rather than guessed.
 */
export async function findSession(
  ctx: LookupContext,
  host: SubSessionHost,
  askerId: string,
  target: string,
  /** To act on it without a look inside, for which knowing how it stands is enough. */
  { unseen = false }: { unseen?: boolean } = {},
): Promise<FoundSession | { error: string }> {
  if (!target) return { error: "name a session: s1, the start of its id, or its name" };
  const found = await matchSession(ctx, host, askerId, target);
  if ("error" in found || unseen || ctx.chats?.sight(askerId, found) !== "state") return found;
  return { error: `that is a task of the project "${ctx.chats.projectOf(found.id)}", whose own chat knows what is in it` };
}

async function matchSession(
  ctx: LookupContext,
  host: SubSessionHost,
  askerId: string,
  target: string,
): Promise<FoundSession | { error: string }> {
  const visible = (id: string, cwd: string) => ctx.chats?.sight(askerId, { id, cwd }) !== "none";
  const byId = async (id: string): Promise<FoundSession | null> => {
    const live = ctx.registry.get(id);
    const record = await ctx.index.find(id);
    const cwd = live?.info.cwd || record?.cwd || "";
    // Not there, as far as the one asking may know.
    if ((!live && !record) || !visible(id, cwd)) return null;
    return { id, name: live?.info.name ?? record?.name, cwd, file: live?.info.sessionFile ?? record?.path };
  };
  const exact = await byId(host.find(askerId, target)?.id ?? target);
  if (exact) return exact;

  const all = (await allSessions(ctx)).filter((s) => visible(s.id, s.cwd));
  const only = onlyMatch(all, target);
  if ("error" in only) return only;
  return (await byId(only.id)) ?? { error: `no session ${target}` };
}

/** The one session whose id starts with the target, or whose name it is. */
function onlyMatch(sessions: KnownSession[], target: string): { id: string } | { error: string } {
  const wanted = target.toLowerCase();
  // Not only hex: the apps make ids of their own for the sessions they start.
  const prefixed = wanted.length >= MIN_ID_PREFIX ? sessions.filter((s) => s.id.toLowerCase().startsWith(wanted)) : [];
  if (prefixed.length > 1) return { error: `${prefixed.length} sessions start with ${target}; give more of the id` };
  const named = sessions.filter((s) => s.name?.toLowerCase() === wanted);
  const [id, ...others] = new Set([...prefixed, ...named].map((s) => s.id));
  if (id !== undefined && !others.length) return { id };
  if (prefixed.length) return { error: `"${target}" is the start of one session's id and the name of another; give more of the id` };
  if (named.length > 1) return { error: `${named.length} sessions are named "${target}"; give the start of its id instead` };
  return { error: `no session matches "${target}"` };
}

/** Every session the daemon knows: those on disk and those not written yet. */
async function allSessions(ctx: LookupContext): Promise<KnownSession[]> {
  const page = await ctx.index.list({
    limit: Number.MAX_SAFE_INTEGER,
    // A chat goes by one id, whichever pi sessions are behind it.
    exclude: (id) => (ctx.chats?.find(id)?.chat.id ?? id) !== id,
  });
  const seen = new Set(page.sessions.map((s) => s.id));
  const live = ctx.registry.list().filter((info) => !seen.has(info.id)).map((info) => ({ id: info.id, name: info.name, cwd: info.cwd }));
  // A running session's name is its pi's, which a rename reaches first.
  const named = page.sessions.map((s) => ({ id: s.id, name: ctx.registry.get(s.id)?.info.name ?? s.name, cwd: s.cwd }));
  return [...named, ...live];
}

/** The start of a session id, which is all an agent needs to name it. */
export function shortId(id: string): string {
  return id.slice(0, 8);
}
