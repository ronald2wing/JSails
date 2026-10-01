/**
 * The disk upload store and its ledger: single use, the quotas (per owner and
 * over every anonymous owner, across processes sharing the directory), the
 * reservations and leases that expire, what a sweep removes, and the races with
 * a removal that a listing, a creation or another removal meets.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { after, describe, it, type TestContext } from 'node:test';

import { DiskUploadStore } from '../../src/server-components/disk-upload-store.js';
import {
  MIN_ANONYMOUS_CHARGE_BYTES,
  createIn,
  listDir,
  removeFile,
} from '../../src/server-components/upload-ledger.js';
import {
  DEFAULT_UPLOAD_REFERENCE_TTL_MS,
  DEFAULT_UPLOAD_RETENTION_MS,
  UploadError,
  type UploadErrorCode,
  type UploadOwner,
  type UploadQuota,
} from '../../src/server-components/uploads.js';

const ALICE: UploadOwner = 'subject:alice';
const BOB: UploadOwner = 'subject:bob';
const QUOTA: UploadQuota = { maxBytes: 1000, maxFiles: 10 };
const LIFETIME_MS = 60_000;
const LEASE_MS = 120_000;

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'jsails-upload-store-'));
  roots.push(root);
  return root;
}

function hasCode(code: UploadErrorCode): (error: unknown) => boolean {
  return (error) => error instanceof UploadError && error.code === code;
}

/** Every file under `dir`, sorted. */
function filesIn(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
}

interface Harness {
  readonly root: string;
  readonly store: DiskUploadStore;
  /** Milliseconds the store's clock has advanced. */
  clock: number;
  /** A second store over the same directory: another process. */
  peer(): DiskUploadStore;
  reserve(id: string, bytes?: number, owner?: UploadOwner, quota?: UploadQuota): Promise<void>;
  put(id: string, bytes: Uint8Array | string, owner?: UploadOwner): Promise<{ size: number }>;
  /** Reserve, write and commit. */
  upload(id: string, bytes: string, owner?: UploadOwner, quota?: UploadQuota): Promise<void>;
  read(id: string, owner?: UploadOwner): Promise<string | null>;
}

function harness(options: { readonly sweepIntervalMs?: number } = {}): Harness {
  const root = tempRoot();
  const build = (): DiskUploadStore =>
    new DiskUploadStore({ rootDir: root, now: () => h.clock, ...options });
  const h: Harness = {
    root,
    clock: 1_000_000,
    store: undefined as unknown as DiskUploadStore,
    peer: build,
    reserve: (id, bytes = 100, owner = ALICE, quota = QUOTA) =>
      h.store.reserve({ id, owner, bytes, quota, lifetimeMs: LIFETIME_MS }),
    put: (id, bytes, owner = ALICE) =>
      h.store.put({
        id,
        owner,
        maxBytes: Number.MAX_SAFE_INTEGER,
        leaseMs: LEASE_MS,
        stream: Readable.from([Buffer.from(bytes)]),
      }),
    async upload(id, bytes, owner = ALICE, quota = QUOTA) {
      await h.reserve(id, bytes.length, owner, quota);
      const { size } = await h.put(id, bytes, owner);
      await h.store.commit(id, owner, size);
    },
    async read(id, owner = ALICE) {
      const stream = await h.store.open(id, owner);
      if (stream === null) return null;
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).toString('utf8');
    },
  };
  Object.assign(h, { store: build() });
  return h;
}

describe('disk upload store', () => {
  it('reserves, writes, reads back and deletes an upload, leaving nothing behind', async () => {
    const h = harness();
    await h.upload('a', 'hello');
    assert.equal(await h.read('a'), 'hello');
    await h.store.delete('a', ALICE);
    assert.equal(await h.read('a'), null);
    assert.deepEqual(filesIn(h.root), []);
    await h.store.delete('a', ALICE);
  });

  it('keeps one owner from reaching the uploads of another', async () => {
    const h = harness();
    await h.upload('a', 'secret');
    assert.equal(await h.read('a', BOB), null);
    await h.store.delete('a', BOB);
    assert.equal(await h.read('a'), 'secret');
    await assert.rejects(h.put('a', 'x', BOB), hasCode('conflict'));
  });

  it('opens the file before answering, so a removal before reading cannot crash', async () => {
    const h = harness();
    await h.upload('a', 'hello');
    const stream = await h.store.open('a', ALICE);
    assert.ok(stream);
    await h.store.delete('a', ALICE);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    assert.equal(Buffer.concat(chunks).toString('utf8'), 'hello');
  });

  it('refuses an unsafe id or owner', async () => {
    const h = harness();
    for (const id of ['../a', 'a/b', '', 'a.b', 'x'.repeat(129)]) {
      await assert.rejects(h.reserve(id), hasCode('invalid_input'));
      await assert.rejects(h.put(id, 'x'), hasCode('invalid_input'));
      await assert.rejects(h.store.open(id, ALICE), hasCode('invalid_input'));
    }
    for (const owner of ['alice', 'subject:', 'subject:../x', 'other:alice'] as UploadOwner[]) {
      await assert.rejects(h.reserve('a', 1, owner), hasCode('invalid_input'));
    }
    assert.deepEqual(filesIn(h.root), []);
  });

  it('refuses a retention shorter than the upload reference lifetime', () => {
    assert.throws(
      () =>
        new DiskUploadStore({
          rootDir: tempRoot(),
          retentionMs: DEFAULT_UPLOAD_REFERENCE_TTL_MS - 1,
        }),
      TypeError,
    );
  });
});

describe('disk upload store: single use', () => {
  it('takes one write per reservation, also after the file was deleted', async () => {
    const h = harness();
    await assert.rejects(h.put('a', 'x'), hasCode('conflict'));
    await h.reserve('a');
    await h.put('a', 'first');
    await assert.rejects(h.put('a', 'second'), hasCode('conflict'));
    await h.store.commit('a', ALICE, 5);
    await assert.rejects(h.put('a', 'third'), hasCode('conflict'));
    assert.equal(await h.read('a'), 'first');
    await h.store.delete('a', ALICE);
    await assert.rejects(h.put('a', 'fourth'), hasCode('conflict'));
    assert.equal(await h.read('a'), null);
  });

  it('refuses a second reservation of an id in use', async () => {
    const h = harness();
    await h.reserve('a');
    await assert.rejects(h.reserve('a'), hasCode('conflict'));
  });

  it('lets exactly one of two racing writes through, in one process or two', async () => {
    for (let round = 0; round < 10; round += 1) {
      const h = harness();
      await h.reserve('a');
      const stores: readonly DiskUploadStore[] = [h.store, h.peer(), h.store, h.peer()];
      const results: PromiseSettledResult<{ size: number }>[] = await Promise.allSettled(
        stores.map((store, index) =>
          store.put({
            id: 'a',
            owner: ALICE,
            maxBytes: 100,
            leaseMs: LEASE_MS,
            stream: Readable.from([Buffer.from(`writer-${index}`)]),
          }),
        ),
      );
      const winners = results.flatMap((result, index) =>
        result.status === 'fulfilled' ? [index] : [],
      );
      assert.equal(winners.length, 1);
      for (const result of results) {
        if (result.status === 'rejected') assert.ok(hasCode('conflict')(result.reason));
      }
      await h.store.commit('a', ALICE, 8);
      assert.equal(await h.read('a'), `writer-${winners[0]}`);
      // The bytes outlive the lease of a claim that lost.
      h.clock += LEASE_MS + 1;
      await h.store.sweep();
      assert.equal(await h.read('a'), `writer-${winners[0]}`);
    }
  });

  it('refuses the write of a reservation that ran out', async () => {
    const h = harness();
    await h.reserve('a');
    h.clock += LIFETIME_MS;
    await assert.rejects(h.put('a', 'x'), hasCode('conflict'));
  });

  it('cannot commit a write whose lease ran out and was swept', async () => {
    const h = harness();
    await h.reserve('a');
    await h.put('a', 'late');
    h.clock += LEASE_MS;
    await h.store.sweep();
    await assert.rejects(h.store.commit('a', ALICE, 4), hasCode('not_found'));
    assert.deepEqual(filesIn(h.root), []);
  });
});

describe('disk upload store: byte cap', () => {
  it('cuts a body past what was reserved and gives the reservation back', async () => {
    const h = harness();
    await h.reserve('a', 4);
    let pulled = 0;
    const endless = Readable.from(
      (async function* () {
        for (;;) {
          pulled += 1;
          yield Buffer.alloc(3);
        }
      })(),
    );
    await assert.rejects(
      h.store.put({ id: 'a', owner: ALICE, maxBytes: 1000, leaseMs: LEASE_MS, stream: endless }),
      hasCode('too_large'),
    );
    assert.equal(endless.destroyed, true);
    assert.ok(pulled < 100, 'the source is not drained');
    assert.deepEqual(filesIn(h.root), []);
    await h.upload('b', 'x'.repeat(1000));
  });

  it('cuts a body past its own cap, below what was reserved', async () => {
    const h = harness();
    await h.reserve('a', 100);
    await assert.rejects(
      h.store.put({
        id: 'a',
        owner: ALICE,
        maxBytes: 4,
        leaseMs: LEASE_MS,
        stream: Readable.from([Buffer.from('hello')]),
      }),
      hasCode('too_large'),
    );
  });

  it('gives the reservation back, and the bytes, when the body fails', async () => {
    const h = harness();
    await h.reserve('a');
    const failure = new UploadError('timeout', 'stalled');
    await assert.rejects(
      h.store.put({
        id: 'a',
        owner: ALICE,
        maxBytes: 100,
        leaseMs: LEASE_MS,
        stream: Readable.from(
          (async function* () {
            yield Buffer.from('part');
            throw failure;
          })(),
        ),
      }),
      (error: unknown) => error === failure,
    );
    assert.deepEqual(filesIn(h.root), []);
  });

  it('reports a body failure that is not its own as a value-free io failure', async () => {
    const h = harness();
    await h.reserve('a');
    await assert.rejects(
      h.store.put({
        id: 'a',
        owner: ALICE,
        maxBytes: 100,
        leaseMs: LEASE_MS,
        stream: Readable.from(
          (async function* () {
            throw new Error(`cannot write ${h.root}`);
          })(),
        ),
      }),
      (error: unknown) => hasCode('io_failed')(error) && !String(error).includes(h.root),
    );
  });
});

describe('disk upload store: quota', () => {
  it('counts reservations, and charges a stored file what it measured', async () => {
    const h = harness();
    await h.reserve('a', 600);
    await assert.rejects(h.reserve('b', 401), hasCode('quota_exceeded'));
    const { size } = await h.put('a', 'x'.repeat(100));
    await h.store.commit('a', ALICE, size);
    await h.reserve('b', 900);
    await assert.rejects(h.reserve('c', 1), hasCode('quota_exceeded'));
    await h.store.release('b', ALICE);
    await h.reserve('c', 900);
  });

  it('counts an upload that is being written', async () => {
    const h = harness();
    await h.reserve('a', 600);
    await h.put('a', 'x');
    await assert.rejects(h.reserve('b', 401), hasCode('quota_exceeded'));
    await h.store.release('a', ALICE);
    await h.reserve('b', 1000);
  });

  it('bounds the number of files, concurrent reservations included', async () => {
    const h = harness();
    const quota = { maxBytes: 1000, maxFiles: 5 };
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, index) => h.reserve(`f${index}`, 1, ALICE, quota)),
    );
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 5);
    for (const result of results) {
      if (result.status === 'rejected') assert.ok(hasCode('quota_exceeded')(result.reason));
    }
  });

  it('never admits more than the quota across processes', async () => {
    const h = harness();
    const quota = { maxBytes: 1000, maxFiles: 5 };
    const stores = [h.store, h.peer(), h.peer()];
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, index) =>
        stores[index % stores.length]!.reserve({
          id: `f${index}`,
          owner: ALICE,
          bytes: 1,
          quota,
          lifetimeMs: LIFETIME_MS,
        }),
      ),
    );
    const admitted = results.filter((result) => result.status === 'fulfilled').length;
    assert.ok(admitted <= 5);
    assert.equal(filesIn(join(h.root, 'ledger')).length, admitted);
  });

  it('gives an unused reservation back once its lifetime is over', async () => {
    const h = harness();
    await h.reserve('a', 1000);
    h.clock += LIFETIME_MS - 1;
    await assert.rejects(h.reserve('b', 1), hasCode('quota_exceeded'));
    h.clock += 1;
    await h.reserve('b', 1000);
    assert.equal(filesIn(join(h.root, 'ledger')).length, 1);
  });

  it('frees what expired uploads held when their owner uploads again', async () => {
    const h = harness({ sweepIntervalMs: Number.MAX_SAFE_INTEGER });
    await h.upload('a', 'x'.repeat(1000));
    await assert.rejects(h.reserve('b', 1), hasCode('quota_exceeded'));
    h.clock += DEFAULT_UPLOAD_RETENTION_MS;
    await h.reserve('b', 1000);
    assert.equal(await h.read('a'), null);
  });

  it('holds each owner to its own quota', async () => {
    const h = harness();
    await h.reserve('a', 1000);
    await h.reserve('a', 1000, BOB);
  });
});

describe('disk upload store: anonymous quota', () => {
  const total = 4 * MIN_ANONYMOUS_CHARGE_BYTES;
  const quota: UploadQuota = {
    maxBytes: 2 * MIN_ANONYMOUS_CHARGE_BYTES,
    maxFiles: 2,
    maxBytesTotal: total,
  };
  const client = (n: number): UploadOwner => `client:tag-${n}`;

  it('keeps one client that used up its scope from affecting another', async () => {
    const h = harness();
    await h.upload('a', 'x', client(1), quota);
    await h.upload('b', 'x', client(1), quota);
    await assert.rejects(h.reserve('c', 1, client(1), quota), hasCode('quota_exceeded'));
    await h.upload('c', 'x', client(2), quota);
    assert.equal(await h.read('c', client(2)), 'x');
  });

  it('holds the ceiling over all clients, counting a small file as a whole unit', async () => {
    const h = harness();
    for (let n = 0; n < total / MIN_ANONYMOUS_CHARGE_BYTES; n += 1) {
      await h.upload(`f${n}`, 'x', client(n), quota);
    }
    await assert.rejects(h.reserve('more', 1, client(99), quota), hasCode('quota_exceeded'));
    // A session is not an anonymous client.
    await h.reserve('member', 1000);
    await h.store.delete('f0', client(0));
    await h.reserve('more', 1, client(99), quota);
  });

  it('holds the ceiling under concurrent uploads from many addresses and processes', async () => {
    const h = harness();
    const stores = [h.store, h.peer()];
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, async (_, n) => {
        const store = stores[n % stores.length]!;
        const scope = { id: `f${n}`, owner: client(n) };
        await store.reserve({ ...scope, bytes: 1, quota, lifetimeMs: LIFETIME_MS });
        const { size } = await store.put({
          ...scope,
          maxBytes: 1,
          leaseMs: LEASE_MS,
          stream: Readable.from([Buffer.from('x')]),
        });
        await store.commit(scope.id, scope.owner, size);
      }),
    );
    const admitted = results.filter((result) => result.status === 'fulfilled').length;
    assert.ok(admitted <= total / MIN_ANONYMOUS_CHARGE_BYTES);
    assert.equal(filesIn(join(h.root, 'files')).length, admitted);
    for (const result of results) {
      if (result.status === 'rejected') assert.ok(hasCode('quota_exceeded')(result.reason));
    }
  });
});

describe('disk upload store: sweep', () => {
  it('removes expired uploads, abandoned writes and unused reservations, and nothing else', async () => {
    const h = harness();
    await h.upload('old', 'x');
    h.clock += DEFAULT_UPLOAD_RETENTION_MS - LEASE_MS;
    await h.reserve('unused');
    await h.reserve('abandoned');
    await h.put('abandoned', 'x');
    h.clock += LEASE_MS;
    await h.upload('fresh', 'x', BOB);
    assert.deepEqual(await h.peer().sweep(), { removed: 3 });
    assert.equal(await h.read('old'), null);
    assert.equal(await h.read('abandoned'), null);
    assert.equal(await h.read('fresh', BOB), 'x');
    assert.equal(filesIn(h.root).length, 2, 'the fresh upload: its bytes and its entry');
  });

  it('counts what it removed', async () => {
    const h = harness();
    await h.upload('a', 'x');
    await h.upload('b', 'x', BOB);
    h.clock += DEFAULT_UPLOAD_RETENTION_MS;
    assert.deepEqual(await h.store.sweep(), { removed: 2 });
    assert.deepEqual(filesIn(h.root), []);
  });

  it('removes bytes no entry accounts for, and finishes a deletion cut short', async () => {
    const h = harness();
    await h.upload('kept', 'x');
    const [hash] = readdirSync(join(h.root, 'files')) as [string];
    writeFileSync(join(h.root, 'files', hash, 'orphan'), 'x');
    mkdirSync(join(h.root, 'ledger', 'client'), { recursive: true });
    writeFileSync(join(h.root, 'ledger', 'client', `${'0'.repeat(64)}.x.0.1.doomed`), '');
    mkdirSync(join(h.root, 'files', '0'.repeat(64)));
    writeFileSync(join(h.root, 'files', '0'.repeat(64), 'doomed'), 'x');
    assert.deepEqual(await h.store.sweep(), { removed: 1 });
    assert.equal(await h.read('kept'), 'x');
    assert.equal(filesIn(h.root).length, 2);
  });

  it('runs with a reservation once per interval', async () => {
    const h = harness({ sweepIntervalMs: 10_000_000_000 });
    await h.upload('a', 'x', BOB);
    h.clock += DEFAULT_UPLOAD_RETENTION_MS;
    await h.reserve('b');
    assert.notEqual(await h.read('a', BOB), null, 'another directory, inside the interval');
    h.clock += 10_000_000_000;
    await h.reserve('c');
    assert.equal(await h.read('a', BOB), null);
  });
});

function failing(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** Replace one `node:fs/promises` function for the store under test. */
function patchFs(
  t: TestContext,
  name: 'readdir' | 'mkdir' | 'unlink',
  patched: (path: string, real: () => Promise<unknown>) => Promise<unknown>,
): void {
  const real = fsPromises[name] as (...args: unknown[]) => Promise<unknown>;
  t.mock.method(fsPromises, name, (...args: unknown[]) =>
    patched(String(args[0]), () => real(...args)),
  );
  // Makes the store's imported bindings see the patch.
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

describe('disk upload store: an upload that changes state while it is listed', () => {
  /**
   * Run one of `steps` inside each successive listing of the owner's ledger
   * directory, once `armed`. The listing then answers what POSIX leaves it: the
   * files that were there throughout, and none that came or went.
   */
  function stepInsideListings(
    t: TestContext,
    h: Harness,
    steps: readonly (() => Promise<unknown>)[],
    armed: (path: string) => boolean,
  ): { readonly taken: () => number } {
    const ledger = join(h.root, 'ledger');
    const left = [...steps];
    let isArmed = false;
    let inside = false;
    patchFs(t, 'readdir', async (path, real) => {
      isArmed ||= armed(path);
      if (inside || !isArmed || dirname(path) !== ledger) return real();
      const step = left.shift();
      if (step === undefined) return real();
      inside = true;
      // The directory may not exist yet: then nothing was there throughout.
      const before = (await real().catch(() => [])) as string[];
      await step();
      const present = new Set((await real()) as string[]);
      inside = false;
      return before.filter((name) => present.has(name));
    });
    return { taken: () => steps.length - left.length };
  }

  it('keeps its bytes when a sweep misses both of its entries', async (t) => {
    const h = harness();
    await h.reserve('a', 5);
    const { size } = await h.put('a', 'hello');
    const { taken } = stepInsideListings(
      t,
      h,
      [() => h.store.commit('a', ALICE, size)],
      // The ledger is listed for orphans after the bytes are.
      (path) => dirname(path) === join(h.root, 'files'),
    );
    assert.deepEqual(await h.peer().sweep(), { removed: 0 });
    assert.equal(taken(), 1);
    assert.equal(await h.read('a'), 'hello');
  });

  it('counts against the quota however often a reservation misses it', async (t) => {
    const h = harness();
    const peer = h.peer();
    const quota: UploadQuota = { maxBytes: 1000, maxFiles: 1 };
    const other = { id: 'other', owner: ALICE };
    const { taken } = stepInsideListings(
      t,
      h,
      [
        // Admitted after the first listing saw nothing, and then on the move in
        // the two that check what was reserved meanwhile.
        () => peer.reserve({ ...other, bytes: 5, quota, lifetimeMs: LIFETIME_MS }),
        () =>
          peer.put({
            ...other,
            maxBytes: 5,
            leaseMs: LEASE_MS,
            stream: Readable.from([Buffer.from('hello')]),
          }),
        () => peer.commit(other.id, ALICE, 5),
      ],
      () => true,
    );
    await assert.rejects(h.reserve('mine', 5, ALICE, quota), hasCode('quota_exceeded'));
    assert.equal(taken(), 3);
    assert.equal(await h.read('other'), 'hello');
    assert.equal(filesIn(join(h.root, 'ledger')).length, 1);
  });
});

describe('disk upload store: a directory removed while a file is created in it', () => {
  it('is made again, also when it goes while it is made', async (t) => {
    const h = harness();
    let removals = 3;
    patchFs(t, 'mkdir', async (_path, real) => {
      await real();
      if (removals === 0) return;
      removals -= 1;
      throw failing('ENOENT');
    });
    await h.upload('a', 'hello');
    assert.equal(removals, 0);
    assert.equal(await h.read('a'), 'hello');
  });

  it('is waited for on Windows, where it lingers', async () => {
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      let tries = 0;
      const create = async (): Promise<string> => {
        tries += 1;
        if (tries === 1) throw failing(code);
        return 'created';
      };
      assert.equal(await createIn(tempRoot(), create, 'win32'), 'created');
      assert.equal(tries, 2);
      tries = 0;
      await assert.rejects(createIn(tempRoot(), create, 'linux'), { code });
      assert.equal(tries, 1, 'a refusal elsewhere is final');
    }
  });

  it('fails in the end', async () => {
    let tries = 0;
    const create = async (): Promise<never> => {
      tries += 1;
      throw failing('ENOENT');
    };
    await assert.rejects(createIn(tempRoot(), create), { code: 'ENOENT' });
    assert.ok(tries > 1);
  });
});

describe('disk upload store: what another process is removing', () => {
  for (const [what, name, step, gone] of [
    ['a directory', 'readdir', listDir, []],
    ['a file', 'unlink', removeFile, false],
  ] as const) {
    it(`is absent once it has gone, after lingering on Windows: ${what}`, async (t) => {
      const path = join(tempRoot(), 'removed');
      let refusals: string[] = [];
      patchFs(t, name, async (_path, real) => {
        const code = refusals.shift();
        if (code !== undefined) throw failing(code);
        return real();
      });
      refusals = ['EPERM', 'EACCES', 'EBUSY'];
      assert.deepEqual(await step(path, 'win32'), gone);
      assert.deepEqual(refusals, []);
      refusals = ['EPERM', 'EPERM'];
      await assert.rejects(step(path, 'linux'), { code: 'EPERM' });
      assert.deepEqual(refusals, ['EPERM'], 'a refusal elsewhere is final');
      refusals = Array.from({ length: 1000 }, () => 'EPERM');
      await assert.rejects(step(path, 'win32'), { code: 'EPERM' });
    });
  }
});
