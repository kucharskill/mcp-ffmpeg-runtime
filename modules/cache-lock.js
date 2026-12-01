import lockfile from "proper-lockfile";
import { setTimeout as delay } from "node:timers/promises";

export async function lock(directory, signal) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      const release = await lockfile.lock(directory, {
        realpath: false,
        stale: 120000,
        retries: 0,
      });
      if (signal?.aborted) {
        await release();
        signal.throwIfAborted();
      }
      return release;
    } catch (error) {
      if (error.code !== "ELOCKED" || attempt >= 240) throw error;
      await delay(Math.min(1000, 250 * 2 ** attempt), undefined, { signal });
    }
  }
}
