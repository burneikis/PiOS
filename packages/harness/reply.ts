/** A tool's result: text for the model, details for the apps. */
export function reply<Details>(text: string, details: Details) {
  return { content: [{ type: "text" as const, text }], details };
}
