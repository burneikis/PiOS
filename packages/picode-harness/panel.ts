import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { askDaemon } from "./daemon.ts";
import { oneOf } from "./schema.ts";

export const panelParameters = Type.Object({
  action: oneOf("show", "update", "close"),
  id: Type.Optional(Type.String()),
  kind: Type.Optional(oneOf("markdown", "file", "diff", "image", "url")),
  path: Type.Optional(Type.String({ description: "file, file:line, url, or path to diff against HEAD" })),
  content: Type.Optional(Type.String()),
  title: Type.Optional(Type.String()),
});

export const PANEL_DESCRIPTION = "Show the user a path, or content you write, in a tab beside the chat.";

export function registerPanelTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "panel",
    label: "Panel",
    description: PANEL_DESCRIPTION,
    parameters: panelParameters,
    async execute(_toolCallId, { action, id, ...shown }, signal, _onUpdate, ctx) {
      if (action === "update" && !id) throw new Error("update needs an id");
      const { tabId } = await askDaemon(
        {
          type: "panel",
          sessionId: ctx.sessionManager.getSessionId(),
          action: action === "close" ? "close" : "show",
          tabId: id,
          ...shown,
        },
        "panel_tab",
        signal,
      );
      return { content: [{ type: "text", text: `ok ${tabId}` }], details: { tabId } };
    },
  });
}
