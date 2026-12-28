import type { SessionMode } from "@pios/protocol";

/** What it takes to bring a session into being, sent by whatever needs it first. */
export interface SessionCreate {
  cwd: string;
  name?: string;
  trustProject?: boolean;
  model?: string;
  /** Fixed once the session starts; absent means the machine's default. */
  mode?: SessionMode;
}

/** As the daemon takes it: trust is always spelled out, never left to a default. */
export function explicitTrust(create: SessionCreate | undefined) {
  return create && { ...create, trustProject: create.trustProject ?? false };
}
