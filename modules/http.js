import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const transientStatuses = new Set([408, 429, 500, 502, 503, 504, 618]);

export async function fetchResponse(url, fetcher = fetch, signal, timeoutMs = 60000) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const target = new URL(url);
    // Re-enter the provider URL instead of reusing a cached signed redirect.
    if (attempt) target.searchParams.set("_ffmpeg_retry", randomUUID());
    const response = await fetcher(attempt ? target.href : url, {
      signal: AbortSignal.any([
        AbortSignal.timeout(timeoutMs),
        ...(signal ? [signal] : []),
      ]),
      headers: { "User-Agent": "mcp-ffmpeg-runtime" },
      ...(attempt && { cache: "no-store" }),
    });
    if (!transientStatuses.has(response.status) || attempt === 2) return response;
    await response.body?.cancel().catch(() => {});
    await delay(250 * 2 ** attempt, undefined, { signal });
  }
}
