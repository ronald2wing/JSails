/**
 * Bounds on how slowly a byte stream may arrive: `withIdleTimeout` cuts one
 * that stops arriving, `withMinThroughput` one that trickles.
 *
 * Both count only the time a read is waiting on the source. A consumer that
 * takes long over a chunk (a slow disk) costs the sender nothing, and nothing
 * is read from the source until the consumer asks for a chunk.
 *
 * Browser-safe — no Node builtins, no DOM globals.
 */

import { detach } from './detach.js';

/** What both stream bounds take. */
export interface StreamTimeoutOptions {
  /** The error the stream fails with when it is cut. */
  readonly timeout: () => Error;
  /** Receives a failure to cancel the source of a stream that was cut. */
  readonly report: (error: unknown) => void;
  /** Cuts the stream with its reason when it aborts. */
  readonly signal?: AbortSignal;
}

/** Options for {@link withIdleTimeout}. */
export interface IdleTimeoutOptions extends StreamTimeoutOptions {
  /** Milliseconds one read may wait for a chunk. */
  readonly idleMs: number;
}

/** Options for {@link withMinThroughput}. */
export interface MinThroughputOptions extends StreamTimeoutOptions {
  /** Average bytes per second the stream must sustain over every window. */
  readonly minBytesPerSecond: number;
  /** The length of a window, in milliseconds of waiting. */
  readonly windowMs: number;
  /** Time source returning epoch milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
}

/** How long a read may wait, and what one that settled says about the next. */
interface ReadPolicy {
  /** Milliseconds the read that is starting may wait. */
  allowanceMs(): number;
  /** A read that waited since `allowanceMs` was asked delivered `bytes`. */
  arrived(bytes: number): void;
}

/** Wrap `stream` so each read waits at most what `policy` allows it. */
function boundReads(
  stream: ReadableStream<Uint8Array>,
  policy: ReadPolicy,
  options: StreamTimeoutOptions,
): ReadableStream<Uint8Array> {
  const { timeout, report, signal } = options;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let finished = false;
  let cut: (error: unknown) => void = () => undefined;
  const aborted = (): void => cut(signal?.reason);
  const finish = (): void => {
    finished = true;
    signal?.removeEventListener('abort', aborted);
  };
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        cut = (error) => {
          if (finished) return;
          finish();
          controller.error(error);
          detach((reader ?? stream).cancel(), report);
        };
        if (signal?.aborted === true) {
          aborted();
          return;
        }
        signal?.addEventListener('abort', aborted, { once: true });
      },
      async pull(controller) {
        reader ??= stream.getReader();
        const timer = setTimeout(() => cut(timeout()), Math.max(policy.allowanceMs(), 0));
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch (error) {
          if (!finished) {
            finish();
            controller.error(error);
          }
          return;
        } finally {
          clearTimeout(timer);
        }
        if (finished) return;
        if (chunk.done) {
          finish();
          controller.close();
          return;
        }
        policy.arrived(chunk.value.byteLength);
        controller.enqueue(chunk.value);
      },
      async cancel(reason) {
        finish();
        await (reader ?? stream).cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/** Fail `stream` with `timeout()`, cancelling its source, when one read waits `idleMs`. */
export function withIdleTimeout(
  stream: ReadableStream<Uint8Array>,
  options: IdleTimeoutOptions,
): ReadableStream<Uint8Array> {
  return boundReads(
    stream,
    { allowanceMs: () => options.idleMs, arrived: () => undefined },
    options,
  );
}

/** How many samples a throughput window keeps; arrivals closer than that are merged. */
const SAMPLES_PER_WINDOW = 20;

/**
 * Fail `stream` with `timeout()`, cancelling its source, when fewer than
 * `minBytesPerSecond * windowMs` bytes arrived over the last `windowMs` of
 * waiting. The first window is always allowed to pass, so a body that ends
 * within it is never cut, however small.
 */
export function withMinThroughput(
  stream: ReadableStream<Uint8Array>,
  options: MinThroughputOptions,
): ReadableStream<Uint8Array> {
  const { windowMs } = options;
  const now = options.now ?? Date.now;
  const required = (options.minBytesPerSecond * windowMs) / 1000;
  /**
   * Bytes by when they arrived (the first and the last of the merged arrivals),
   * on the clock that runs only while a read waits.
   */
  const samples: { readonly from: number; at: number; bytes: number }[] = [];
  let inWindow = 0;
  let waited = 0;
  let readStarted = 0;

  const dropExpired = (): void => {
    while (samples[0] !== undefined && samples[0].at <= waited - windowMs) {
      inWindow -= samples[0].bytes;
      samples.shift();
    }
  };

  return boundReads(
    stream,
    {
      allowanceMs() {
        readStarted = now();
        dropExpired();
        // If nothing more arrives, the window falls short once enough of its
        // oldest samples have left it.
        let remaining = inWindow;
        if (remaining < required) return windowMs - waited;
        for (const sample of samples) {
          remaining -= sample.bytes;
          if (remaining < required) return sample.at + windowMs - waited;
        }
        return windowMs;
      },
      arrived(bytes) {
        waited += Math.max(now() - readStarted, 0);
        inWindow += bytes;
        const last = samples.at(-1);
        if (last !== undefined && waited - last.from < windowMs / SAMPLES_PER_WINDOW) {
          last.at = waited;
          last.bytes += bytes;
        } else {
          samples.push({ from: waited, at: waited, bytes });
        }
      },
    },
    options,
  );
}
