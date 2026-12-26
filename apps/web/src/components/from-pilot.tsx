import { PilotIcon } from "./icons.tsx";

/** Beside a session's name when pilot started it: it is otherwise a session like any other. */
export function FromPilot() {
  return (
    <span className="from-pilot">
      <PilotIcon width={11} height={11} />
      from pilot
    </span>
  );
}
