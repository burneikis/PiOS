import { test } from "node:test";
import assert from "node:assert/strict";
import { dialogChoices, OTHER_OPTION } from "../src/index.ts";

const select = (options?: string[]) => ({ type: "extension_ui_request" as const, id: "q", method: "select" as const, options });

test("ask_user's marker turns into a text box, not an option", () => {
  assert.deepEqual(dialogChoices(select(["Redis", OTHER_OPTION])), { options: ["Redis"], other: true });
});

test("another extension's choice takes only its own options", () => {
  assert.deepEqual(dialogChoices(select(["Allow", "Other"])), { options: ["Allow", "Other"], other: false });
  assert.deepEqual(dialogChoices(select()), { options: [], other: false });
});
