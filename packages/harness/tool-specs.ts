import { MAX_QUESTIONS } from "@pios/protocol";
import { Type } from "typebox";

/** What the model reads of each tool, which is all it learns about them. */

export const askUserParameters = Type.Object({
  questions: Type.Array(
    Type.Object({
      question: Type.String(),
      options: Type.Optional(Type.Array(Type.String())),
      multi: Type.Optional(Type.Boolean()),
    }),
    { minItems: 1, maxItems: MAX_QUESTIONS },
  ),
});

export const ASK_USER_DESCRIPTION =
  "Ask the user one or more questions and wait for the answers. Put related questions in one call.";

export const bashBackgroundParameters = Type.Object({
  command: Type.String({ description: "The shell command, run with bash in the session's directory." }),
  cwd: Type.Optional(Type.String({ description: "Directory to run it in, relative to the session's directory." })),
  timeout_minutes: Type.Optional(
    Type.Number({ description: "Stop it after this long. Defaults to 60, at most 1440." }),
  ),
});

export const BASH_BACKGROUND_DESCRIPTION =
  "Run a shell command in the background and carry on with other work. Use it for commands that take more " +
  "than about 30 seconds, such as test suites, builds, installs or deploys, when there is something else to do " +
  "meanwhile. Do not poll: when the command ends you get a message with its exit code, run time, last lines of " +
  "output and the path of its full log, even if your turn has ended by then. Not for servers or watchers that " +
  "never exit; those run until their time limit.";

export const backgroundJobParameters = Type.Object({
  job_id: Type.String(),
  action: Type.Union([Type.Literal("status"), Type.Literal("stop")], {
    description: "status: whether it is still running, and its latest output. stop: end it now.",
  }),
});

export const BACKGROUND_JOB_DESCRIPTION =
  "Check on or stop a job started with bash_background. Its result reaches you by itself when it ends, so " +
  "only check when you need its output early.";

export const sessionStartParameters = Type.Object({
  prompt: Type.String({
    description:
      "The task, as the user would type it: the goal, and what was decided here that matters. A few sentences are " +
      "usually enough. The session sees none of this conversation, but it has the project's files, AGENTS.md and " +
      "instructions of its own, so leave those out.",
  }),
  name: Type.Optional(Type.String({ description: "A short name for the session list, such as \"ios git folders\"." })),
  cwd: Type.Optional(Type.String({ description: "Directory to work in, relative to yours. Defaults to yours." })),
});

export const SESSION_START_DESCRIPTION =
  "Start another pios session that works on its own, beside you, and get its id at once. Use it to run " +
  "independent pieces of work in parallel, such as the same change on two platforms. The user sees it under " +
  "your session and can open and message it. Do not poll: when its first turn ends, its last answer reaches " +
  "you as a message, even if your turn has ended by then. Two sessions editing the same files will clash, so " +
  "split the work by file.";

export const sessionResultParameters = Type.Object({
  id: Type.String({ description: "The session's handle, as session_start gave it: s1, s2." }),
  wait_seconds: Type.Optional(
    Type.Number({ description: "Wait up to this long for it to finish, at most 600. Defaults to 0: just check." }),
  ),
});

export const SESSION_RESULT_DESCRIPTION =
  "Check on a session you started with session_start, or wait for it to finish, and get its answer once it has. " +
  "Its answer reaches you by itself when it finishes, so only wait when you can do nothing else until then.";

export const sessionReadParameters = Type.Object({
  session: Type.String({
    description: "One of your sub-sessions by handle (s1), any session by the start of its id (8 characters), or its exact name.",
  }),
  last_messages: Type.Optional(Type.Number({ description: "How many of its last messages to read. Defaults to 20, at most 100." })),
});

export const SESSION_READ_DESCRIPTION =
  "Read the last messages of another pios session on this machine, such as one you started or one the user " +
  "names: what was asked, what it answered, and which tools it called, without their output.";

const worktree = Type.Optional(Type.String({
  description: "A branch to work on in a git worktree of the folder, so it can't clash with other work there. The branch " +
    "and the worktree are made if need be, and used again if they exist.",
}));

export const pilotStartParameters = Type.Object({
  project: Type.Optional(Type.String({
    description: "The project it is for, by name, if one of the user's fits. The projects tool lists them, and a folder of " +
      "one is enough to find it. It works in the project's folder, and its answer and questions go to the project's chat, " +
      "not to you.",
  })),
  folder: Type.Optional(Type.String({
    description: "The project folder to work in, as the user named it, such as \"pios\", or its path. pios must already have " +
      "sessions in it; if the name fits none or several, the error says which folders there are. Leave it out only for " +
      "work that belongs nowhere, which gets an empty folder of its own, or with project, to work in that project's folder.",
  })),
  worktree,
  prompt: sessionStartParameters.properties.prompt,
  name: sessionStartParameters.properties.name,
  todo: Type.Optional(Type.Number({ description: "The number of the user's todo this works on, if it is one." })),
});

export const projectStartParameters = Type.Object({
  folder: Type.Optional(Type.String({ description: "Another folder to work in, relative to the project's or a whole path. Defaults to the project's." })),
  worktree,
  prompt: sessionStartParameters.properties.prompt,
  name: sessionStartParameters.properties.name,
  todo: pilotStartParameters.properties.todo,
});

export const projectListParameters = Type.Object({ show: Type.Optional(sessionsListShow()) });

export const PROJECT_LIST_DESCRIPTION =
  "List this project's sessions: the ones waiting on the user, running, finished unread, and the latest idle ones, " +
  "each with what it asks, does or last said.";

export const projectsParameters = Type.Object({
  action: Type.Union(["list", "create", "rename", "archive", "restore"].map((action) => Type.Literal(action))),
  project: Type.Optional(Type.String({ description: "The name of the one to rename, archive or restore." })),
  name: Type.Optional(Type.String({ description: "The name to give it, for create and rename." })),
  folder: Type.Optional(Type.String({
    description: "For create: an existing folder to use, as the user named it or its path. Leave it out for a new, empty one.",
  })),
});

export const PROJECTS_DESCRIPTION =
  "The user's projects: folders with a chat, tasks and todos of their own, which the user sees in the Projects tab. Each " +
  "is kept apart, so you see how its tasks stand but not what is in them. Returns the list, after any change. Change " +
  "only what the user asks you to. Archiving one keeps its folder.";

export const projectMessageParameters = Type.Object({
  project: Type.String({ description: "The project's name." }),
  message: Type.String({ description: "What the user wants, in their words where you can. The chat sees none of this conversation." }),
});

export const PROJECT_MESSAGE_DESCRIPTION =
  "Pass something on from the user to a project's own chat, which knows its sessions and todos and can start work there. " +
  "It answers the user in its own chat, not here.";

export const PILOT_START_DESCRIPTION =
  "Start a pios session and get its id at once. It works on its own, and can start more sessions under it; the " +
  "user sees it in the Tasks tab, and can open and message it. Do not poll: when its first turn ends, its last answer reaches you as a " +
  "message, and so does any question it asks the user. Two sessions editing the same files will clash, so " +
  "split work in one folder by file.";

export const sessionsListParameters = Type.Object({
  folder: Type.Optional(Type.String({ description: "Only this folder: its path, or the end of it. Defaults to every folder." })),
  show: Type.Optional(sessionsListShow()),
});

function sessionsListShow() {
  return Type.Boolean({
    description:
      "Also show the user the list, as a card, so your reply needn't repeat it. Only when they ask what is going " +
      "on, what needs them or which sessions there are, not when you look something up for yourself.",
  });
}

export const SESSIONS_LIST_DESCRIPTION =
  "List the pios sessions on this machine, in every folder: the ones waiting on the user, running, finished " +
  "unread, and the latest idle ones, each with what it asks, does or last said. Not needed before " +
  "session_start, which finds the folder itself.";

export const sessionAnswerParameters = Type.Object({
  session: Type.String({ description: "The session that asked: its handle (s1), the start of its id, or its exact name." }),
  answers: Type.Array(Type.String(), {
    minItems: 1,
    maxItems: MAX_QUESTIONS,
    description: "One answer per question, in the order asked: an option's text, or the user's own words. Empty to skip one.",
  }),
});

export const sessionStopParameters = Type.Object({
  session: Type.String({ description: "The session to stop: its handle (s1), the start of its id, or its exact name." }),
});

export const SESSION_STOP_DESCRIPTION =
  "Stop a session, with its background jobs and the sessions it started. Also for one that is done but left jobs " +
  "running. Only when the user asks you to. What it did stays, and the user can write to it again.";

export const todosParameters = Type.Object({
  add: Type.Optional(Type.Array(Type.String())),
  update: Type.Optional(
    Type.Array(Type.Object({ number: Type.Number(), done: Type.Optional(Type.Boolean()), text: Type.Optional(Type.String()) })),
  ),
  remove: Type.Optional(Type.Array(Type.Number())),
  show: Type.Optional(
    Type.Boolean({ description: "Also show the user the list, as a card, so your reply needn't repeat it. Only when they ask to see it." }),
  ),
});

export const TODOS_DESCRIPTION =
  "The user's own todo list, which they also edit in the Todos tab. Returns it, after making any changes you give. " +
  "Change only what the user asks you to: to work on a todo is not to finish it.";

export const chatHistoryParameters = Type.Object({
  query: Type.Optional(Type.String({ description: "Only messages with all of these words in them. A few distinctive ones find the most." })),
  before: Type.Optional(Type.Number({ description: "Only messages numbered below this, to page back." })),
  around: Type.Optional(Type.Number({ description: "The message with this number and those either side of it, as for one the user replies to." })),
  limit: Type.Optional(Type.Number({ description: "How many messages, newest last. Defaults to 20, at most 50. Fewer show more of each." })),
});

export const CHAT_HISTORY_DESCRIPTION =
  "Read back in this chat, past what you can see of it: numbered, dated messages from the user, from you and from " +
  "the sessions you started. Use it when the user means something you can't see, before you ask them.";

export const projectNotesParameters = Type.Object({
  write: Type.Optional(Type.String({ description: "The notes as they should be from now on, whole. Leave out to read them." })),
});

export const PROJECT_NOTES_DESCRIPTION =
  "Notes that this project's sessions share, for what a later one would need and couldn't find in the folder. " +
  "Reads them, or replaces them. Read them before each write.";

export const artifactParameters = Type.Object({
  path: Type.String({ description: "The file to show, relative to the session's directory or a whole path." }),
  title: Type.Optional(Type.String({ description: "What to call it, in a few words. Defaults to the file's own title or name." })),
  update: Type.Optional(
    Type.String({ description: "The id of an artifact to add a version to, when another session or another file made it." }),
  ),
});

export const ARTIFACT_DESCRIPTION =
  "Show the user a file, as a card in the chat that opens it on any of their devices. Use it without being asked when " +
  "what you made is for them to look at: a plan, a mockup, a report, a chart, a picture. Not for each file you edit, " +
  "nor for a short answer, which belongs in the chat. Write the file first, outside the project unless it is part of " +
  "it, and show the same path again after changing it to add a version. Markdown (.md) reads as a document, .html and " +
  ".svg run as a page, images and .diff files are drawn, and other text shows as code. A page must be one file with " +
  "its scripts, styles, images and fonts inside it: it has no network, no storage and no other files, and must fit a " +
  "phone. At most 10 MB.";

export const SESSION_ANSWER_DESCRIPTION =
  "Answer the question a session is stopped on, with what the user told you to answer. Only when they have: " +
  "never choose for them.";
