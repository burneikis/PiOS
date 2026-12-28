/** What proves to the daemon that a request comes from this paired device. */
export function bearer(deviceToken: string): { authorization: string } {
  return { authorization: `Bearer ${deviceToken}` };
}

/** `fetch` that gives up when no answer has begun by then. */
export async function fetchWithin(timeoutMs: number, url: URL, init: RequestInit = {}): Promise<Response> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: abort.signal });
  } finally {
    clearTimeout(timer);
  }
}
