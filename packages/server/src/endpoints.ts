/**
 * The one way a phone reaches this daemon.
 *
 * With a relay configured, that is the relay's origin: it serves the PWA and
 * carries every route. Without one the daemon is local only, for a browser on
 * this machine, the sandbox, and development, unless a public URL names an
 * https reverse proxy such as `tailscale serve`. There is no discovery of LAN
 * or VPN addresses: an https app cannot call plain-http ones anyway.
 *
 * Keyed by a stable identity rather than by URL, so a client remembers the
 * route, not an address that might one day mean another machine.
 */
export interface Endpoint {
  key: string;
  url: string;
  kind: "relay" | "public" | "local";
}

export function advertisedEndpoint(
  port: number,
  relayUrl: string | null,
  publicUrl: string | null = null,
): Endpoint {
  if (relayUrl) return { key: `relay:${new URL(relayUrl).host}`, url: relayUrl, kind: "relay" };
  if (publicUrl) return { key: `public:${new URL(publicUrl).host}`, url: publicUrl, kind: "public" };
  const url = `http://localhost:${port}`;
  return { key: "local:", url, kind: "local" };
}

/**
 * The daemon on this machine, for a client here that should not go round
 * through the relay or the tailnet: `pios-server pair --local`, for the
 * desktop app. 127.0.0.1 rather than localhost, which can resolve to ::1
 * while the daemon listens on IPv4.
 */
export function localEndpoint(port: number): Endpoint {
  return { key: "local:", url: `http://127.0.0.1:${port}`, kind: "local" };
}
