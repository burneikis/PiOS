import { scenario } from "../scenario.ts";
import { say, tool, user } from "../transcript.ts";

/**
 * Pilot's own chat is not seeded: say "LIST_SESSIONS" or
 * "PILOT_START pios: flaky test: ASK_QUESTIONS 1" to it.
 */
export default scenario("pilot", {
  description: "Sessions in several folders, for the pilot chat to list, start and answer.",
  sessions: [
    {
      id: "pios",
      name: "desktop git folders",
      entries: [user("show folders in the desktop git view"), say("Folders show in the desktop list now.")],
    },
    {
      id: "api",
      name: "api rate limits",
      entries: [
        user("add rate limits to the public routes"),
        ...tool("t1", "bash", { command: "pnpm test" }, "42 passed"),
        say("Every public route is limited to 60 requests a minute, and the tests pass."),
      ],
    },
    { id: "docs", name: "docs search", entries: [user("make the docs searchable"), say("Search covers every page.")] },
  ],
});
