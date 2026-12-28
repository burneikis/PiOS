/**
 * Messages the daemon writes into a chat for the agent, wrapped in a tag so a
 * client can show a card in place of the text.
 */
export function taggedMessage(tag: string, attrs: Record<string, string>, lines: string[]): string {
  const head = Object.entries(attrs)
    .map(([key, value]) => `${key}="${escapeAttr(value)}"`)
    .join(" ");
  return [`<${tag} ${head}>`, ...lines, `</${tag}>`].join("\n");
}

/** The attributes and body of a message that is this tag and nothing else. */
export function parseTagged(tag: string, text: string): { attrs: Record<string, string>; body: string } | null {
  const open = new RegExp(`^<${tag} ([^>]*)>\\n`).exec(text);
  const close = `</${tag}>`;
  const trimmed = text.trimEnd();
  if (!open || !trimmed.endsWith(close)) return null;
  const attrs = Object.fromEntries(
    [...open[1]!.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1]!, unescapeAttr(m[2]!)]),
  );
  return { attrs, body: text.slice(open[0].length, trimmed.length - close.length) };
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/[<>\n]/g, " ");
}

function unescapeAttr(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}
