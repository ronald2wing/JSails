/**
 * The ledger of a disk upload store: what every owner holds, kept as file
 * names.
 *
 * Each upload has one empty file named
 * `<owner hash>.<state>.<expiry>.<bytes>.<id>`, so one directory listing gives
 * an owner's usage without opening or measuring anything, and every process
 * sharing the storage path sees the same ledger. A subject's entries have a
 * directory of their own; the anonymous owners' share one, so their global
 * ceiling is one listing too.
 *
 * States: `r` reserved, `w` being written, `s` stored, `x` being deleted. An
 * entry changes state by creating its next file and then removing the previous
 * one, so an upload has a file at every moment, and only one process can remove
 * the previous file, so a change of state happens once. That removal is what
 * makes a reservation take a single write: whoever removes the `r` file has
 * claimed it.
 *
 * A directory listing is no snapshot: it may lack a file created after it
 * began, and one removed before it ended. It therefore misses an upload whose
 * state changes while it is taken (btrfs does), but only then: a file present
 * throughout is always listed. An upload that missed a listing has changed
 * state by its end, and one that is kept has only so many changes ahead of it
 * (`r` to `w`, `w` to `s`), so listings taken one after another, one more than
 * those changes, cannot all miss it ({@link RESERVED_LISTINGS},
 * {@link WRITTEN_LISTINGS}). The two decisions that a missed upload would make
 * wrong, admitting a reservation and calling bytes unaccounted for, take that
 * many. Everything else looks for a file that is in no change of state, or is
 * repeated by the next sweep.
 *
 * A reservation is written before it is checked, and withdrawn when the
 * listings that include it are over the quota. Two processes racing for the
 * last of a quota may therefore both be refused, but never both admitted;
 * within one process reservations in a directory take turns.
 *
 * Server-only.
 */

import { mkdir, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { isErrno } from '../errors/inspect.js';
import { hashSync } from '../support/cryptography.server.js';
import {
  UploadError,
  type UploadOwner,
  type UploadQuota,
  type UploadReservation,
} from './uploads.js';

/** The least an anonymous upload counts for against the ceiling over all of them. */
export const MIN_ANONYMOUS_CHARGE_BYTES: number = 4 * 1024;

/** How an upload stands: reserved, being written, stored, or being deleted. */
type UploadState = 'r' | 'w' | 's' | 'x';

/** One ledger file. */
interface LedgerEntry {
  readonly owner: string;
  readonly state: UploadState;
  readonly expiresAt: number;
  readonly bytes: number;
  readonly id: string;
}

/** Removes the stored bytes of an upload; absent is a no-op. */
export type RemoveBytes = (ownerHash: string, id: string) => Promise<void>;

const ENTRY_NAME = /^([0-9a-f]{64})\.([rwsx])\.(\d{1,16})\.(\d{1,16})\.([A-Za-z0-9_-]{1,128})$/;

/** The directory every anonymous owner's entries share. */
const CLIENT_DIR = 'client';

/** Listings in a row that cannot all miss a kept upload, however little of it has happened yet. */
const RESERVED_LISTINGS = 3;

/** Listings in a row that cannot all miss a kept upload whose bytes exist already. */
const WRITTEN_LISTINGS = 2;

/**
 * How often a step is tried while others remove what it names. Each failure to
 * create a file takes another removal of its then empty directory, between its
 * two steps.
 */
const REMOVAL_ATTEMPTS = 10;

/** Milliseconds before another try where something removed lingers. */
const LINGERING_DELAY_MS = 10;

function parseEntry(name: string): LedgerEntry | undefined {
  const match = ENTRY_NAME.exec(name);
  if (match === null) return undefined;
  const [, owner, state, expiresAt, bytes, id] = match as unknown as [
    string,
    string,
    UploadState,
    string,
    string,
    string,
  ];
  return { owner, state, expiresAt: Number(expiresAt), bytes: Number(bytes), id };
}

function entryName(entry: LedgerEntry): string {
  return `${entry.owner}.${entry.state}.${Math.ceil(entry.expiresAt)}.${entry.bytes}.${entry.id}`;
}

/** The directory name an owner's bytes are kept under. */
export function ownerHash(owner: UploadOwner): string {
  return hashSync('SHA-256', owner);
}

function ledgerDir(owner: UploadOwner): string {
  return owner.startsWith('client:') ? CLIENT_DIR : `subject-${ownerHash(owner)}`;
}

/** How a file or directory being removed refuses a step that names it. */
type Removal = 'gone' | 'lingering';

/**
 * Whether a step failed because what it names was being removed: it is gone,
 * or (Windows, until the last one using it lets go) lingers unusable.
 */
function removalOf(error: unknown, platform: NodeJS.Platform): Removal | undefined {
  if (isErrno(error, 'ENOENT')) return 'gone';
  const refused = isErrno(error, 'EPERM') || isErrno(error, 'EACCES') || isErrno(error, 'EBUSY');
  return platform === 'win32' && refused ? 'lingering' : undefined;
}

/** Run `step`, again while a removal in one of `states` refuses it. */
async function retryRemoval<T>(
  step: () => Promise<T>,
  states: readonly Removal[],
  platform: NodeJS.Platform,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await step();
    } catch (error) {
      const removal = removalOf(error, platform);
      if (removal === undefined || !states.includes(removal) || attempt >= REMOVAL_ATTEMPTS) {
        throw error;
      }
      if (removal === 'lingering') {
        await new Promise((resolve) => setTimeout(resolve, LINGERING_DELAY_MS));
      }
    }
  }
}

/** Unlink `file`, answering whether it was there to remove. */
export async function removeFile(
  file: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  try {
    await retryRemoval(() => unlink(file), ['lingering'], platform);
    return true;
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return false;
    throw error;
  }
}

/**
 * Run `create` in `dir`, making the directory first. An empty directory is
 * removed by whoever finds it so, which may come between any two steps here,
 * the ones inside `mkdir` included; once the file exists the directory stays.
 */
export async function createIn<T>(
  dir: string,
  create: () => Promise<T>,
  platform: NodeJS.Platform = process.platform,
): Promise<T> {
  const step = async (): Promise<T> => {
    await mkdir(dir, { recursive: true });
    return create();
  };
  return retryRemoval(step, ['gone', 'lingering'], platform);
}

/** The names in `dir`; none when it does not exist. */
export async function listDir(
  dir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  try {
    return await retryRemoval(() => readdir(dir), ['lingering'], platform);
  } catch (error) {
    if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')) return [];
    throw error;
  }
}

/** Remove `dir` if it is empty; one a concurrent upload just used stays. */
export async function removeIfEmpty(dir: string): Promise<void> {
  // Only an empty directory is removed: ENOTEMPTY (or ENOENT, from a
  // concurrent sweep) leaves things as they should be.
  await rmdir(dir).catch(() => undefined);
}

/** Whether `entries` fit `quota` for `owner`, the anonymous ceiling included. */
function withinQuota(entries: Iterable<LedgerEntry>, owner: string, quota: UploadQuota): boolean {
  let files = 0;
  let bytes = 0;
  let charged = 0;
  for (const entry of entries) {
    charged += Math.max(entry.bytes, MIN_ANONYMOUS_CHARGE_BYTES);
    if (entry.owner === owner) {
      files += 1;
      bytes += entry.bytes;
    }
  }
  return (
    files <= quota.maxFiles &&
    bytes <= quota.maxBytes &&
    (quota.maxBytesTotal === undefined || charged <= quota.maxBytesTotal)
  );
}

/** The quota ledger under one directory. */
export class UploadLedger {
  readonly #root: string;
  readonly #now: () => number;
  readonly #removeBytes: RemoveBytes;
  /** Tail of the reservations in progress, per ledger directory. */
  readonly #gates = new Map<string, Promise<void>>();

  constructor(root: string, removeBytes: RemoveBytes, now: () => number) {
    this.#root = root;
    this.#removeBytes = removeBytes;
    this.#now = now;
  }

  /** Enter a reservation, or fail `quota_exceeded` (or `conflict` for an id in use). */
  async reserve(reservation: UploadReservation): Promise<void> {
    const dir = ledgerDir(reservation.owner);
    const step = (this.#gates.get(dir) ?? Promise.resolve()).then(() =>
      this.#reserve(join(this.#root, dir), reservation),
    );
    // The next reservation waits for this one however it ends; the caller
    // below observes its failure.
    const tail = step.catch(() => undefined);
    this.#gates.set(dir, tail);
    try {
      await step;
    } finally {
      if (this.#gates.get(dir) === tail) this.#gates.delete(dir);
    }
  }

  async #reserve(dir: string, reservation: UploadReservation): Promise<void> {
    const owner = ownerHash(reservation.owner);
    const entry: LedgerEntry = {
      owner,
      state: 'r',
      expiresAt: this.#now() + reservation.lifetimeMs,
      bytes: reservation.bytes,
      id: reservation.id,
    };
    // Refuses early what is plainly over; the listings below decide.
    const present = await this.#live(dir, 1);
    if (present.has(entry.id)) {
      throw new UploadError('conflict', 'upload was already sent');
    }
    if (!withinQuota([...present.values(), entry], owner, reservation.quota)) {
      throw new UploadError('quota_exceeded', 'upload quota exceeded');
    }
    const file = join(dir, entryName(entry));
    await createIn(dir, () => writeFile(file, '', { flag: 'wx' }));
    // Another process may have reserved meanwhile.
    const settled = await this.#live(dir, RESERVED_LISTINGS);
    if (!withinQuota(settled.values(), owner, reservation.quota)) {
      await removeFile(file);
      throw new UploadError('quota_exceeded', 'upload quota exceeded');
    }
  }

  /**
   * Claim a reservation for its one write, until `leaseUntil`. Answers the
   * bytes it holds, or `undefined` when there is no reservation to claim: it
   * was claimed before, released, or ran out.
   */
  async claim(
    id: string,
    owner: UploadOwner,
    leaseUntil: number,
  ): Promise<{ readonly bytes: number } | undefined> {
    const dir = join(this.#root, ledgerDir(owner));
    const entry = await this.#find(dir, id, owner, 'r');
    if (entry === undefined || entry.expiresAt <= this.#now()) return undefined;
    const claimed = await this.#move(dir, entry, { ...entry, state: 'w', expiresAt: leaseUntil });
    return claimed ? { bytes: entry.bytes } : undefined;
  }

  /** Keep a written upload, charged `bytes`, until `expiresAt`; `false` when its lease ran out. */
  async commit(id: string, owner: UploadOwner, bytes: number, expiresAt: number): Promise<boolean> {
    const dir = join(this.#root, ledgerDir(owner));
    let kept = false;
    // Usually one entry. A racing claim that lost has written its own before it
    // finds out, and removes it again; left to expire as an abandoned write, it
    // would take the stored bytes with it.
    for (const entry of await this.#findAll(dir, id, owner, 'w')) {
      if (kept) await removeFile(join(dir, entryName(entry)));
      else kept = await this.#move(dir, entry, { ...entry, state: 's', bytes, expiresAt });
    }
    return kept;
  }

  /** Delete a reservation, or an upload being written, with its bytes. */
  async release(id: string, owner: UploadOwner): Promise<void> {
    await this.#drop(id, owner, ['r', 'w']);
  }

  /** Delete a stored upload with its bytes. */
  async delete(id: string, owner: UploadOwner): Promise<void> {
    await this.#drop(id, owner, ['s']);
  }

  /**
   * Delete every expired entry, and its bytes; answers how many uploads that
   * removed. One that cannot be deleted is left for the next sweep.
   */
  async sweep(): Promise<number> {
    let removed = 0;
    for (const name of await listDir(this.#root)) {
      const dir = join(this.#root, name);
      for (const entry of await this.#entries(dir)) {
        if (!this.#isDue(entry)) continue;
        try {
          if (await this.#reap(dir, entry)) removed += 1;
        } catch {
          // One stuck file must not keep the sweep from the others.
        }
      }
      await removeIfEmpty(dir);
    }
    return removed;
  }

  /**
   * Which of `uploads` (as `<owner hash>/<id>`) have no entry. Their bytes must
   * have been there before the call: only then is an upload without an entry in
   * any of these listings one that is not kept.
   */
  async unaccounted(uploads: Iterable<string>): Promise<Set<string>> {
    const missing = new Set(uploads);
    for (let listing = 0; listing < WRITTEN_LISTINGS && missing.size > 0; listing += 1) {
      for (const name of await listDir(this.#root)) {
        for (const entry of await this.#entries(join(this.#root, name))) {
          missing.delete(`${entry.owner}/${entry.id}`);
        }
      }
    }
    return missing;
  }

  async #entries(dir: string): Promise<LedgerEntry[]> {
    const entries: LedgerEntry[] = [];
    for (const name of await listDir(dir)) {
      const entry = parseEntry(name);
      if (entry !== undefined) entries.push(entry);
    }
    return entries;
  }

  #isDue(entry: LedgerEntry): boolean {
    return entry.state === 'x' || entry.expiresAt <= this.#now();
  }

  /**
   * The uploads that count in `dir`, by id, over `listings` listings, reaping
   * those that no longer do. One between two states is listed twice and counts
   * once, for the larger of the two. One whose bytes cannot be removed still
   * takes up the disk, so it still counts; a reservation has no bytes and never
   * does past its expiry.
   */
  async #live(dir: string, listings: number): Promise<Map<string, LedgerEntry>> {
    const live = new Map<string, LedgerEntry>();
    for (let listing = 0; listing < listings; listing += 1) {
      for (const entry of await this.#entries(dir)) {
        if (this.#isDue(entry)) {
          const gone = await this.#reap(dir, entry).then(
            () => true,
            // Counted below: the failure is this upload's, not the caller's.
            () => entry.state === 'r',
          );
          if (gone) continue;
        }
        const other = live.get(entry.id);
        if (other === undefined || other.bytes < entry.bytes) live.set(entry.id, entry);
      }
    }
    return live;
  }

  async #find(
    dir: string,
    id: string,
    owner: UploadOwner,
    state: UploadState,
  ): Promise<LedgerEntry | undefined> {
    return (await this.#findAll(dir, id, owner, state))[0];
  }

  async #findAll(
    dir: string,
    id: string,
    owner: UploadOwner,
    state: UploadState,
  ): Promise<LedgerEntry[]> {
    const hash = ownerHash(owner);
    const entries = await this.#entries(dir);
    return entries.filter(
      (entry) => entry.id === id && entry.owner === hash && entry.state === state,
    );
  }

  /** Change an entry's state; `false` when another process changed it first. */
  async #move(dir: string, from: LedgerEntry, to: LedgerEntry): Promise<boolean> {
    const next = join(dir, entryName(to));
    try {
      await createIn(dir, () => writeFile(next, '', { flag: 'wx' }));
    } catch (error) {
      if (isErrno(error, 'EEXIST')) return false;
      throw error;
    }
    if (await removeFile(join(dir, entryName(from)))) return true;
    await removeFile(next);
    return false;
  }

  /** Delete one entry and its bytes, the bytes first; `false` when another process has it. */
  async #reap(dir: string, entry: LedgerEntry): Promise<boolean> {
    if (entry.state === 'r') return removeFile(join(dir, entryName(entry)));
    const doomed: LedgerEntry = { ...entry, state: 'x', expiresAt: 0 };
    if (entry.state !== 'x' && !(await this.#move(dir, entry, doomed))) return false;
    await this.#removeBytes(entry.owner, entry.id);
    return removeFile(join(dir, entryName(doomed)));
  }

  async #drop(id: string, owner: UploadOwner, states: readonly UploadState[]): Promise<void> {
    const dir = join(this.#root, ledgerDir(owner));
    for (const state of states) {
      const entry = await this.#find(dir, id, owner, state);
      if (entry !== undefined) await this.#reap(dir, entry);
    }
    await removeIfEmpty(dir);
  }
}
