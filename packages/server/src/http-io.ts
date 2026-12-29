import type { IncomingMessage, ServerResponse } from "node:http";
import { FILE_SIZE_HEADER } from "@pios/protocol";

export function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

export async function readBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    // Stop reading rather than buffering the whole oversized body first.
    if (size > limit) {
      req.destroy();
      return null;
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export async function readJson(
  req: IncomingMessage,
  limit: number,
): Promise<Record<string, unknown> | null> {
  const body = await readBody(req, limit);
  if (!body) return null;
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * Answers without reading the rest of the body.
 *
 * Closing the connection is what stops the client sending; destroying the
 * socket instead would lose the answer and leave the phone with a bare
 * network error.
 */
export function refuseBody(res: ServerResponse, status: number, body: unknown): void {
  res.setHeader("connection", "close");
  json(res, status, body);
}

/**
 * Cross-origin access for the PWA.
 *
 * The app is served from a different port (a dev server now, a static host
 * later), so every call here is cross-origin. Authorisation is a bearer token
 * the browser never sends on its own, and credentials are never allowed, so a
 * hostile page gains nothing from being able to make the request.
 */
export function cors(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (!origin) return;
  res.setHeader("access-control-allow-origin", origin);
  res.setHeader("vary", "origin");
  res.setHeader("access-control-allow-methods", "GET, POST, PUT, OPTIONS");
  res.setHeader("access-control-allow-headers", "authorization, content-type, if-match");
  res.setHeader("access-control-expose-headers", `etag, ${FILE_SIZE_HEADER}`);
  res.setHeader("access-control-max-age", "600");
}
