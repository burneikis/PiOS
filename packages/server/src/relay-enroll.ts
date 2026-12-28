import { WebSocket } from "ws";
import { decodeFrame, encodeFrame, RELAY_PROTOCOL_VERSION, type Frame, type RejectReason } from "@pios/relay/codec";
import { hostSocketUrl, toBuffer } from "./relay-connector.ts";
import type { RelayKey } from "./relay-key.ts";

export class RelayRejectedError extends Error {
  readonly reason: RejectReason;
  constructor(reason: RejectReason) {
    super(`relay rejected enrollment: ${reason}`);
    this.reason = reason;
  }
}

/**
 * Binds this daemon's key at the relay, spending the enrollment secret.
 *
 * A separate short connection rather than a mode of the connector: the secret
 * is needed exactly once and should never sit in the daemon's config.
 */
export function enrollAtRelay(
  relayUrl: string,
  key: RelayKey,
  enrollSecret: string,
  timeoutMs = 15_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(hostSocketUrl(relayUrl));
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error("relay did not answer")), timeoutMs);

    ws.on("message", (data, isBinary) => {
      if (!isBinary) return;
      let frame: Frame;
      try {
        frame = decodeFrame(toBuffer(data)).frame;
      } catch {
        return finish(new Error("relay sent a malformed frame"));
      }
      if (frame.t === "challenge") {
        if (frame.v !== RELAY_PROTOCOL_VERSION) {
          return finish(new RelayRejectedError("version_mismatch"));
        }
        ws.send(
          encodeFrame({
            t: "hello",
            v: RELAY_PROTOCOL_VERSION,
            publicKey: key.publicKey,
            signature: key.signChallenge(frame.nonce),
            enrollSecret,
          }),
        );
      } else if (frame.t === "enrolled") {
        key.markAccepted();
        finish();
      } else if (frame.t === "rejected") {
        finish(new RelayRejectedError(frame.reason));
      }
    });
    ws.on("error", (error) => finish(error));
    ws.on("close", (code) => finish(new Error(`relay closed the connection (${code})`)));
  });
}
