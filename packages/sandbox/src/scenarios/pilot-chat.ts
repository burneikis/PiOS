import { replyMessage, sessionResultMessage } from "@pios/protocol";
import { scenario } from "../scenario.ts";
import { say, think, tool, user } from "../transcript.ts";

/** Enough that the app opens without the first messages, and has to go back for them. */
const older = Array.from({ length: 120 }, (_, i) => [
  user(`Anything new on branch ${i + 1}?`),
  say(`Nothing new on branch ${i + 1}. Its tests still pass.`),
]).flat();

/** Two days of pilot, over two pi sessions, with an old message worth replying to. */
export default scenario("pilot-chat", {
  description: "Pilot's chat with a history: thinking, look-ups, a report and a reply, over two days.",
  sessions: [
    { id: "pios", name: "rate limits", entries: [user("add rate limits to the public routes"), say("Every public route is limited.")] },
  ],
  pilot: [
    [
      user("What should the public routes be limited to?"),
      ...tool("p1", "sessions_list", {}, "1 idle session: rate limits"),
      think(
        "They want a number. The rate limits session set 60 a minute.",
        "I'd go with **60 requests a minute** for each key, and 10 for anyone without one. Shall I start a session on it?",
      ),
      user("Yes, do that"),
      say("Started “rate limits” in pios."),
      user(
        sessionResultMessage({
          handle: "s1",
          name: "rate limits",
          status: "done",
          duration: "6m 10s",
          headline: 'Session s1 ("rate limits") finished after 6m 10s.',
          answer: "Every public route is limited to 60 requests a minute, and the tests pass.",
        }),
      ),
      say("“rate limits” is done: every public route takes 60 requests a minute, and the tests pass."),
      ...older,
    ],
    [
      user("Morning! What's waiting on me?"),
      ...tool("p2", "sessions_list", {}, "Nothing is waiting."),
      think("Nothing waits, so say so.", "Nothing is waiting on you. The branches are quiet too."),
      user(
        replyMessage({
          to: {
            entryId: "sbx-pilot-1-4",
            number: 2,
            from: "agent",
            text: "I'd go with **60 requests a minute** for each key, and 10 for anyone without one. Shall I start a session on it?",
          },
          text: "Could we go higher than this for paid keys?",
        }),
      ),
      say("Yes. I'd give paid keys 600 a minute and leave the rest as they are."),
    ],
  ],
});
