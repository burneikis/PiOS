import type { CommandOption, ModelOption } from "@pios/protocol";

/** What pi's RPC mode answers with, as the clients take it. */

/** The fields of pi's `Model` payload that reach a client. */
export interface RpcModel {
  id?: string;
  name?: string;
  provider?: string;
}

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high"]);

/**
 * Whether a model is inside pi's `enabledModels` scope.
 *
 * Patterns are `provider/id` or a bare id, optionally suffixed with a thinking
 * level, and may name an alias whose concrete id is dated, so a pattern also
 * matches an id that starts with it.
 */
export function inScope(model: ModelOption, patterns: string[]): boolean {
  return patterns.some((raw) => {
    const [head, ...rest] = raw.split(":");
    const last = rest.at(-1);
    const pattern = last && THINKING_LEVELS.has(last) ? [head, ...rest.slice(0, -1)].join(":") : raw;
    const [provider, id] = pattern.includes("/")
      ? [pattern.slice(0, pattern.indexOf("/")), pattern.slice(pattern.indexOf("/") + 1)]
      : [model.provider, pattern];
    return provider === model.provider && model.modelId.startsWith(id);
  });
}

export function toModelOption(model: RpcModel | undefined): ModelOption | undefined {
  if (!model?.id || !model.provider) return undefined;
  return { provider: model.provider, modelId: model.id, name: model.name ?? model.id, scoped: false };
}

export interface RpcSlashCommand {
  name: string;
  description?: string;
  source?: "extension" | "prompt" | "skill";
  /** Current pi. Older builds sent `location` and `path` at the top level. */
  sourceInfo?: { path?: string; scope?: string };
  location?: string;
  path?: string;
}

export function toCommandOption(command: RpcSlashCommand): CommandOption {
  return {
    name: command.name,
    description: command.description,
    source: command.source,
    scope: command.sourceInfo?.scope ?? command.location,
    path: command.sourceInfo?.path ?? command.path,
  };
}
