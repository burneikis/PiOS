import type { Scenario } from "../scenario.ts";
import artifacts from "./artifacts.ts";
import chat from "./chat.ts";
import cold from "./cold.ts";
import empty from "./empty.ts";
import errors from "./errors.ts";
import files from "./files.ts";
import gitConflict from "./git-conflict.ts";
import gitDirty from "./git-dirty.ts";
import gitNone from "./git-none.ts";
import images from "./images.ts";
import manySessions from "./many-sessions.ts";
import long from "./long.ts";
import markdown from "./markdown.ts";
import pilot from "./pilot.ts";
import pilotChat from "./pilot-chat.ts";
import showcase from "./showcase.ts";

export const scenarios: Scenario[] = [
  empty,
  artifacts,
  chat,
  cold,
  errors,
  files,
  gitDirty,
  gitNone,
  gitConflict,
  manySessions,
  images,
  long,
  markdown,
  pilot,
  pilotChat,
  showcase,
];

export function findScenario(name: string): Scenario {
  const found = scenarios.find((s) => s.name === name);
  if (found) return found;
  throw new Error(
    `unknown scenario "${name}". Known: ${scenarios.map((s) => s.name).join(", ")}`,
  );
}
