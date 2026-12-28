import { FolderIcon, PilotIcon } from "./icons.tsx";

/** The chats that steer, by id: null for pilot, and the project's name for the others. */
export type ChatNames = ReadonlyMap<string, string | null>;

/** Beside a session's name when pilot or a project's chat started it: it is otherwise a session like any other. */
export function FromChat({ chats, parentId }: { chats: ChatNames; parentId?: string }) {
  const project = parentId === undefined ? undefined : chats.get(parentId);
  if (project === undefined) return null;
  return (
    <span className="from-pilot">
      {project === null ? <PilotIcon width={11} height={11} /> : <FolderIcon width={11} height={11} />}
      {project === null ? "from pilot" : project}
    </span>
  );
}
