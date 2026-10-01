/**
 * The waits of a background loop: each ends by itself, and all of them end at
 * once when the loop is told to stop, so closing never waits out a backoff.
 */

/** The waits of one loop. */
export interface Pause {
  /** Whether {@link Pause.end} was called. */
  readonly ended: boolean;
  /** Resolves after `ms`, or as soon as the pause ends. The timer keeps no process alive. */
  wait(ms: number): Promise<void>;
  /** End the current wait and make every later one resolve at once. */
  end(): void;
}

/** The waits of a new loop. */
export function createPause(): Pause {
  let ended = false;
  const waiting = new Set<() => void>();
  return {
    get ended() {
      return ended;
    },
    wait(ms) {
      if (ended) return Promise.resolve();
      return new Promise((resolve) => {
        const finish = (): void => {
          clearTimeout(timer);
          waiting.delete(finish);
          resolve();
        };
        const timer = setTimeout(finish, ms);
        timer.unref();
        waiting.add(finish);
      });
    },
    end() {
      ended = true;
      for (const finish of [...waiting]) finish();
    },
  };
}

/** A delay that doubles from `baseMs` with each failure, at most `maxMs`. */
export function backoffMs(failures: number, baseMs: number, maxMs: number): number {
  return Math.min(baseMs * 2 ** Math.min(Math.max(failures - 1, 0), 30), maxMs);
}
