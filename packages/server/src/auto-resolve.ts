import { readFileSync } from "node:fs";
import { parse } from "smol-toml";
import type { SessionMeta } from "./metadata.ts";

type Origin = Pick<SessionMeta, "origin" | "source">;

/**
 * Whether a finished run of this session needs nobody to look at it, by the
 * `auto_resolve` list in config.toml: `agent` for sessions another session
 * started, `trigger` for those an external program did, `trigger:ci` for one
 * program's. Read each time, so an edit counts from the next run on.
 */
export function autoResolves(configPath: string, session: Origin): boolean {
  return loadRules(configPath).some((rule) => matches(rule, session));
}

function matches(rule: string, { origin, source }: Origin): boolean {
  if (rule === "agent") return origin === "subagent";
  if (origin !== "hook") return false;
  return rule === "trigger" || rule === `trigger:${source}`;
}

/** Nothing resolves by itself unless the file clearly says so. */
function loadRules(configPath: string): string[] {
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch {
    return [];
  }
  try {
    const rules = parse(text).auto_resolve ?? [];
    if (!Array.isArray(rules)) throw new Error("auto_resolve must be a list");
    const isRule = (rule: unknown): rule is string => typeof rule === "string" && /^(agent|trigger(:.+)?)$/.test(rule);
    const unknown = rules.filter((rule) => !isRule(rule));
    if (unknown.length) console.warn(`[picode] config.toml: auto_resolve doesn't know ${JSON.stringify(unknown)}`);
    return rules.filter(isRule);
  } catch (error) {
    console.warn(`[picode] config.toml: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}
