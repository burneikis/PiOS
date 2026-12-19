import { test } from "node:test";
import type { z } from "zod";
import type { ClientFrameSchema, ServerFrameSchema } from "../src/wire.ts";
import type { ClientFrame } from "../schema/client-frame.ts";
import type { ServerFrame } from "../schema/server-frame.ts";

// Compile-time only: the generated types and the zod types must describe the
// same frames, in both directions, or `tsc` fails this file.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const clientSame: Same<z.input<typeof ClientFrameSchema>, ClientFrame> = true;
const serverSame: Same<z.output<typeof ServerFrameSchema>, ServerFrame> = true;

test("generated TS matches the zod frames", () => {
  void clientSame;
  void serverSame;
});
