/**
 * The disk-backed {@link UploadStore}.
 *
 * Under its root, `files/<owner hash>/<id>` holds the bytes and `ledger/` what
 * every owner holds (`upload-ledger.ts`). A write goes straight to its final
 * name, created exclusively: nothing can name the file before the upload is
 * committed, and a write that fails removes it. Bytes are always removed
 * before the ledger entry that accounts for them, so a crash in between leaves
 * an entry whose expiry cleans up after it, and bytes no entry accounts for are
 * removed by the sweep.
 *
 * Expired entries are reaped by the next reservation in their directory, by a
 * sweep of the whole store that a reservation runs at most once per interval,
 * and by {@link DiskUploadStore.sweep}.
 *
 * Every id is checked against a safe charset before it touches a path, and
 * owners appear only as hashes. Server-only.
 */

import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { isErrno } from '../errors/inspect.js';
import { SAFE_SEGMENT_PATTERN } from './reference-token.js';
import {
  UploadLedger,
  createIn,
  listDir,
  ownerHash,
  removeFile,
  removeIfEmpty,
} from './upload-ledger.js';
import {
  DEFAULT_UPLOAD_REFERENCE_TTL_MS,
  DEFAULT_UPLOAD_RETENTION_MS,
  UploadError,
  isUploadOwner,
  type UploadOwner,
  type UploadReservation,
  type UploadStore,
  type UploadWrite,
} from './uploads.js';

/** Default minimum interval between sweeps of the whole store. */
const DEFAULT_SWEEP_INTERVAL_MS = 10 * 60 * 1000;

/** Options for {@link DiskUploadStore}. */
interface DiskUploadStoreOptions {
  /** Absolute directory under which uploads are stored. Created lazily. */
  readonly rootDir: string;
  /**
   * How long a committed upload is kept. Defaults to
   * {@link DEFAULT_UPLOAD_RETENTION_MS} (the reference lifetime plus a margin)
   * and may not be shorter than the reference lifetime
   * ({@link DEFAULT_UPLOAD_REFERENCE_TTL_MS}), or files a still-valid
   * reference names would be deleted.
   */
  readonly retentionMs?: number;
  /** Minimum interval between sweeps of the whole store. Defaults to 10 minutes. */
  readonly sweepIntervalMs?: number;
  /** Time source returning epoch milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
}

function positiveIntegerOption(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return resolved;
}

function assertScope(id: string, owner: UploadOwner): void {
  if (!SAFE_SEGMENT_PATTERN.test(id)) {
    throw new UploadError('invalid_input', 'Invalid upload id');
  }
  if (!isUploadOwner(owner)) {
    throw new UploadError('invalid_input', 'Invalid upload owner');
  }
}

/** Run a file system step, turning its failure into a value-free {@link UploadError}. */
async function guarded<T>(message: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof UploadError) throw error;
    throw new UploadError('io_failed', message, { cause: error });
  }
}

/** Passes bytes through, failing past `maxBytes`, and counts them. */
function byteLimiter(maxBytes: number): { readonly stream: Transform; bytes(): number } {
  let bytes = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, callback): void {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        callback(new UploadError('too_large', 'upload exceeds the maximum size'));
        return;
      }
      callback(null, chunk);
    },
  });
  return { stream, bytes: () => bytes };
}

/** A disk-backed upload store; see the module header for its layout. */
export class DiskUploadStore implements UploadStore {
  readonly #filesDir: string;
  readonly #ledger: UploadLedger;
  readonly #retentionMs: number;
  readonly #sweepIntervalMs: number;
  readonly #now: () => number;
  #lastSweepAt: number | undefined;

  constructor(options: DiskUploadStoreOptions) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('DiskUploadStore requires an options object');
    }
    const { rootDir } = options;
    if (typeof rootDir !== 'string' || rootDir === '') {
      throw new TypeError('rootDir must be a non-empty string');
    }
    this.#retentionMs = positiveIntegerOption(
      options.retentionMs,
      DEFAULT_UPLOAD_RETENTION_MS,
      'retentionMs',
    );
    if (this.#retentionMs < DEFAULT_UPLOAD_REFERENCE_TTL_MS) {
      throw new TypeError('retentionMs must not be shorter than the upload reference lifetime');
    }
    this.#sweepIntervalMs = positiveIntegerOption(
      options.sweepIntervalMs,
      DEFAULT_SWEEP_INTERVAL_MS,
      'sweepIntervalMs',
    );
    this.#now = options.now ?? Date.now;
    this.#filesDir = join(rootDir, 'files');
    this.#ledger = new UploadLedger(
      join(rootDir, 'ledger'),
      async (hash, id) => {
        await removeFile(join(this.#filesDir, hash, id));
        await removeIfEmpty(join(this.#filesDir, hash));
      },
      this.#now,
    );
  }

  #fileOf(id: string, owner: UploadOwner): string {
    return join(this.#filesDir, ownerHash(owner), id);
  }

  async reserve(reservation: UploadReservation): Promise<void> {
    assertScope(reservation.id, reservation.owner);
    await this.#sweepWhenDue();
    await guarded('upload could not be reserved', () => this.#ledger.reserve(reservation));
  }

  async put(write: UploadWrite): Promise<{ size: number }> {
    const { id, owner, stream } = write;
    try {
      assertScope(id, owner);
      const claimed = await guarded('upload could not be stored', () =>
        this.#ledger.claim(id, owner, this.#now() + write.leaseMs),
      );
      if (claimed === undefined) {
        throw new UploadError('conflict', 'upload was already sent');
      }
      return await this.#write(write, Math.min(write.maxBytes, claimed.bytes));
    } finally {
      // A refused body is let go of; one written to its end is already closed.
      stream.destroy();
    }
  }

  async #write(write: UploadWrite, maxBytes: number): Promise<{ size: number }> {
    const { id, owner } = write;
    const file = this.#fileOf(id, owner);
    const limiter = byteLimiter(maxBytes);
    let handle: FileHandle | undefined;
    try {
      return await guarded('upload could not be stored', async () => {
        handle = await createIn(join(this.#filesDir, ownerHash(owner)), () => open(file, 'wx'));
        await pipeline(write.stream, limiter.stream, handle.createWriteStream());
        return { size: limiter.bytes() };
      });
    } catch (error) {
      await handle?.close().catch(() => {
        // The write's own failure is what the caller gets.
      });
      await this.#ledger.release(id, owner).catch(() => {
        // The sweep finishes the clean-up once the lease is over.
      });
      throw error;
    }
  }

  async commit(id: string, owner: UploadOwner, size: number): Promise<void> {
    assertScope(id, owner);
    const kept = await guarded('upload could not be stored', () =>
      this.#ledger.commit(id, owner, size, this.#now() + this.#retentionMs),
    );
    if (!kept) {
      throw new UploadError('not_found', 'upload is no longer there');
    }
  }

  async release(id: string, owner: UploadOwner): Promise<void> {
    assertScope(id, owner);
    await guarded('upload could not be released', () => this.#ledger.release(id, owner));
  }

  async open(id: string, owner: UploadOwner): Promise<Readable | null> {
    assertScope(id, owner);
    // Open the descriptor here rather than handing back a path-based stream. A
    // stream from `createReadStream(path)` opens on a later tick, so a file
    // removed in between (a sweep, a concurrent `delete`) would emit ENOENT
    // from a stream nobody listens to yet and crash the process. With the
    // handle already open, absence is answered here, and the stream reads from
    // the open descriptor even if the file is unlinked afterwards. The stream
    // closes the handle when it ends or is destroyed.
    let handle: FileHandle;
    try {
      handle = await open(this.#fileOf(id, owner), 'r');
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return null;
      throw new UploadError('io_failed', 'upload could not be opened', { cause: error });
    }
    return handle.createReadStream();
  }

  async delete(id: string, owner: UploadOwner): Promise<void> {
    assertScope(id, owner);
    await guarded('upload could not be deleted', () => this.#ledger.delete(id, owner));
  }

  /**
   * Delete every expired upload, abandoned write and unused reservation, and
   * the directories left empty. Returns how many uploads that removed. Safe to
   * run concurrently with writes: one in progress holds its lease.
   */
  async sweep(): Promise<{ removed: number }> {
    this.#lastSweepAt = this.#now();
    return guarded('upload store could not be swept', async () => {
      const removed = await this.#ledger.sweep();
      await this.#removeOrphans();
      return { removed };
    });
  }

  /**
   * Remove bytes no ledger entry accounts for: what a process that was
   * suspended past its lease wrote afterwards. The bytes are listed before the
   * ledger: an entry exists before its bytes and outlives them.
   */
  async #removeOrphans(): Promise<void> {
    const stored = new Map<string, string>();
    const hashes = await listDir(this.#filesDir);
    for (const hash of hashes) {
      const dir = join(this.#filesDir, hash);
      for (const id of await listDir(dir)) stored.set(`${hash}/${id}`, join(dir, id));
    }
    for (const upload of await this.#ledger.unaccounted(stored.keys())) {
      await removeFile(stored.get(upload)!);
    }
    for (const hash of hashes) await removeIfEmpty(join(this.#filesDir, hash));
  }

  /**
   * Sweep when the last one is older than the interval. The reservation that
   * runs it waits for it, so no work outlives the request that started it.
   */
  async #sweepWhenDue(): Promise<void> {
    const now = this.#now();
    if (this.#lastSweepAt !== undefined && now - this.#lastSweepAt < this.#sweepIntervalMs) {
      return;
    }
    // A failed sweep is retried after the next interval: it does not decide
    // this reservation, whose own directory is checked either way.
    await this.sweep().catch(() => undefined);
  }
}
