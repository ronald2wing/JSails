/**
 * The upload lane of a component controller: when uploads run, independent of
 * the controller's action queue.
 *
 * At most one upload runs per field, and a newer file for the field supersedes
 * the older one. The server admits a number of bodies per principal, whatever
 * component they are for, so the lanes of a page share one {@link UploadSlots}:
 * at most {@link MAX_PARALLEL_UPLOADS} run at once, and the others wait their
 * turn (before asking for a ticket, so a ticket never expires waiting).
 *
 * Another tab, or another visitor behind the same address, uses up the same
 * allowance. A body answered `unavailable` is therefore sent again, after the
 * waits of {@link BUSY_RETRY_DELAYS_MS}: a ticket admits one body, so a second
 * one under it is never stored twice, and the bytes reserved for the ticket are
 * put to use instead of being reserved again by the next attempt.
 *
 * Every upload is bounded: the ticket request by `ticketTimeoutMs`, the body by
 * `idleTimeoutMs` without progress (the wait for the answer included) and by
 * `totalTimeoutMs` in all, every time it is sent included. Past a bound the upload settles `timeout`, which is
 * retryable. An upload never rejects and its failure never affects an action.
 *
 * Browser-safe and Node-import safe.
 */

import {
  requestUploadTicket,
  sendUploadBody,
  uploadContentType,
  type ComponentUploadFailure,
  type ComponentUploadFetch,
  type ComponentUploadFile,
  type ComponentUploadOutcome,
  type ComponentUploadProgress,
  type ComponentUploadXhr,
  type ComponentUploadXhrFactory,
} from './component-upload.js';

/** Uploads a page runs at once. */
export const MAX_PARALLEL_UPLOADS = 2;

/**
 * Milliseconds before each time a body answered `unavailable` is sent again.
 * Together they stay inside the minute a ticket is valid for.
 */
export const BUSY_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000, 8000, 8000, 8000, 8000];

/** Default milliseconds a body may go without progress. */
export const DEFAULT_UPLOAD_IDLE_TIMEOUT_MS = 45_000;

/** Default milliseconds a body, its answer included, may take. */
export const DEFAULT_UPLOAD_TOTAL_TIMEOUT_MS: number = 10 * 60 * 1000;

/** How long an upload may take; unset members keep their defaults. */
export interface ComponentUploadTimeouts {
  /** Milliseconds a body may go without progress. Defaults to 45 seconds. */
  readonly idleMs?: number;
  /** Milliseconds a body, its answer included, may take. Defaults to 10 minutes. */
  readonly totalMs?: number;
}

/** The uploads a page runs at once, over the lanes that share them. */
export class UploadSlots {
  /** Uploads waiting for a slot, oldest first; granting one hands it the slot. */
  readonly #waiting = new Set<() => void>();
  #running = 0;

  /** Take a slot, waiting for one; `false` when the upload was stopped first. */
  acquire(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (this.#running < MAX_PARALLEL_UPLOADS) {
      this.#running += 1;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const grant = (): void => {
        signal.removeEventListener('abort', giveUp);
        this.#waiting.delete(grant);
        resolve(true);
      };
      const giveUp = (): void => {
        this.#waiting.delete(grant);
        resolve(false);
      };
      signal.addEventListener('abort', giveUp, { once: true });
      this.#waiting.add(grant);
    });
  }

  /** Give a slot back, handing it to the oldest waiting upload. */
  release(): void {
    const next = this.#waiting.values().next();
    if (next.done === true) this.#running -= 1;
    else next.value();
  }
}

/** Options for {@link UploadLane}. */
export interface UploadLaneOptions {
  /** The slots uploads run in, shared by the lanes of a page. */
  readonly slots: UploadSlots;
  readonly ticketEndpoint: string;
  readonly uploadEndpoint: string;
  readonly fetch: ComponentUploadFetch;
  readonly createXhr: ComponentUploadXhrFactory;
  /** The component's snapshot token, read when a ticket is asked for. */
  readonly snapshot: () => string;
  /** Milliseconds a ticket request may take. */
  readonly ticketTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly totalTimeoutMs: number;
  /** Receives the progress of an upload that is still current for its field. */
  readonly onProgress: (field: string, progress: ComponentUploadProgress) => void;
  /** Receives the reference of an upload that is still current for its field. */
  readonly onStored: (field: string, reference: string) => void;
}

/** One upload: how to stop it, and when it has settled. */
interface ActiveUpload {
  readonly stop: (failure: ComponentUploadFailure) => void;
  readonly settled: Promise<ComponentUploadOutcome>;
}

/** Wait `ms`, or until `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** The uploads of one component root. */
export class UploadLane {
  readonly #options: UploadLaneOptions;
  readonly #active = new Map<string, ActiveUpload>();
  #disposed = false;

  constructor(options: UploadLaneOptions) {
    this.#options = options;
  }

  /** True while an upload for `field` has not settled. */
  isUploading(field: string): boolean {
    return this.#active.has(field);
  }

  /**
   * Resolve when no upload for any of `fields` is left running: `true` when
   * the last one of each was stored, `false` when one failed.
   */
  async settled(fields: readonly string[]): Promise<boolean> {
    const results = await Promise.all(fields.map((field) => this.#lastOutcome(field)));
    return results.every((stored) => stored);
  }

  /** Upload `file` for `field`, superseding the one in progress for it. */
  upload(field: string, file: ComponentUploadFile): Promise<ComponentUploadOutcome> {
    if (this.#disposed) return Promise.resolve({ ok: false, failure: 'disposed' });
    this.#active.get(field)?.stop('upload_superseded');

    const abort = new AbortController();
    let stop: (failure: ComponentUploadFailure) => void = () => undefined;
    const stopped = new Promise<ComponentUploadOutcome>((resolve) => {
      stop = (failure) => {
        resolve({ ok: false, failure });
        abort.abort();
      };
    });
    const isCurrent = (): boolean => this.#active.get(field)?.stop === stop;
    // A stop decides the outcome at once; the request it aborts settles behind it.
    const settled = Promise.race([
      stopped,
      this.#run(field, file, abort.signal, stop, isCurrent),
    ]).then((outcome) => {
      if (isCurrent()) {
        this.#active.delete(field);
        if (outcome.ok) this.#options.onStored(field, outcome.token);
      }
      return outcome;
    });
    this.#active.set(field, { stop, settled });
    return settled;
  }

  /** Stop every upload. Idempotent. */
  dispose(): void {
    this.#disposed = true;
    for (const upload of [...this.#active.values()]) upload.stop('disposed');
    this.#active.clear();
  }

  async #lastOutcome(field: string): Promise<boolean> {
    let stored = true;
    for (
      let upload = this.#active.get(field);
      upload !== undefined;
      upload = this.#active.get(field)
    ) {
      stored = (await upload.settled).ok;
    }
    return stored;
  }

  async #run(
    field: string,
    file: ComponentUploadFile,
    signal: AbortSignal,
    stop: (failure: ComponentUploadFailure) => void,
    isCurrent: () => boolean,
  ): Promise<ComponentUploadOutcome> {
    const { slots } = this.#options;
    if (!(await slots.acquire(signal))) return { ok: false, failure: 'upload_superseded' };
    try {
      const ticket = await this.#ticket(field, file, signal, stop);
      if (!ticket.ok) return ticket;
      if (signal.aborted) return { ok: false, failure: 'upload_superseded' };
      return await this.#send(field, file, ticket.token, signal, stop, isCurrent);
    } finally {
      slots.release();
    }
  }

  async #ticket(
    field: string,
    file: ComponentUploadFile,
    signal: AbortSignal,
    stop: (failure: ComponentUploadFailure) => void,
  ): Promise<ComponentUploadOutcome> {
    const { fetch, ticketEndpoint, snapshot, ticketTimeoutMs } = this.#options;
    const timer = setTimeout(() => stop('timeout'), ticketTimeoutMs);
    try {
      return await requestUploadTicket(
        fetch,
        ticketEndpoint,
        { snapshot: snapshot(), field, size: file.size, contentType: uploadContentType(file) },
        signal,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /** Send the body, and again while the server has no room for it. */
  async #send(
    field: string,
    file: ComponentUploadFile,
    ticket: string,
    signal: AbortSignal,
    stop: (failure: ComponentUploadFailure) => void,
    isCurrent: () => boolean,
  ): Promise<ComponentUploadOutcome> {
    const total = setTimeout(() => stop('timeout'), this.#options.totalTimeoutMs);
    try {
      let outcome = await this.#sendOnce(field, file, ticket, signal, stop, isCurrent);
      for (const delay of BUSY_RETRY_DELAYS_MS) {
        if (outcome.ok || outcome.failure !== 'unavailable') return outcome;
        await pause(delay, signal);
        if (signal.aborted) return outcome;
        const again = await this.#sendOnce(field, file, ticket, signal, stop, isCurrent);
        // Nothing is wrong with a file whose first answer was `unavailable`:
        // the ticket was used after all, or ran out while the server was busy.
        if (!again.ok && again.failure === 'upload_failed') return outcome;
        outcome = again;
      }
      return outcome;
    } finally {
      clearTimeout(total);
    }
  }

  async #sendOnce(
    field: string,
    file: ComponentUploadFile,
    ticket: string,
    signal: AbortSignal,
    stop: (failure: ComponentUploadFailure) => void,
    isCurrent: () => boolean,
  ): Promise<ComponentUploadOutcome> {
    const { createXhr, uploadEndpoint, idleTimeoutMs, onProgress } = this.#options;
    let xhr: ComponentUploadXhr;
    try {
      xhr = createXhr();
    } catch {
      return { ok: false, failure: 'upload_failed' };
    }
    const timedOut = (): void => stop('timeout');
    let idle = setTimeout(timedOut, idleTimeoutMs);
    const aborted = (): void => xhr.abort();
    signal.addEventListener('abort', aborted, { once: true });
    try {
      return await sendUploadBody(xhr, {
        endpoint: uploadEndpoint,
        ticket,
        contentType: uploadContentType(file),
        file,
        onProgress: (progress) => {
          if (signal.aborted) return;
          clearTimeout(idle);
          idle = setTimeout(timedOut, idleTimeoutMs);
          if (isCurrent()) onProgress(field, progress);
        },
      });
    } finally {
      clearTimeout(idle);
      signal.removeEventListener('abort', aborted);
    }
  }
}
