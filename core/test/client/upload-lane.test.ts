/**
 * The upload lane: one upload per field, a bound on how many run at once over
 * the lanes of a page, the deadlines, what a newer file, a disposal and a busy
 * server do, and the codes an answer becomes. Timers are fake; requests are answered by hand.
 */

import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';

import {
  isRetryableUploadFailure,
  uploadContentType,
  type ComponentUploadFailure,
  type ComponentUploadFetch,
  type ComponentUploadOutcome,
} from '../../src/client/component-upload.js';
import {
  BUSY_RETRY_DELAYS_MS,
  DEFAULT_UPLOAD_TOTAL_TIMEOUT_MS,
  MAX_PARALLEL_UPLOADS,
  UploadLane,
  UploadSlots,
  type UploadLaneOptions,
} from '../../src/client/upload-lane.js';
import {
  fakeUploadXhrFactory,
  testFile,
  ticketResponse,
  type FakeUploadXhr,
} from './upload-xhr.js';

const TICKET_TIMEOUT_MS = 30_000;
const IDLE_TIMEOUT_MS = 1000;
const TOTAL_TIMEOUT_MS = 5000;

interface Harness {
  readonly lane: UploadLane;
  readonly created: FakeUploadXhr[];
  readonly tickets: { readonly body: Record<string, unknown>; readonly signal: AbortSignal }[];
  readonly stored: [string, string][];
  readonly progress: [string, number][];
  tick(ms: number): void;
}

/** Let pending microtasks run (`setImmediate` stays real). */
function drain(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function harness(
  t: TestContext,
  answer?: ComponentUploadFetch,
  overrides: Partial<UploadLaneOptions> = {},
): Harness {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { factory, created } = fakeUploadXhrFactory();
  const tickets: Harness['tickets'] = [];
  const stored: [string, string][] = [];
  const progress: [string, number][] = [];
  const lane = new UploadLane({
    slots: new UploadSlots(),
    ticketEndpoint: '/ticket',
    uploadEndpoint: '/upload',
    fetch: async (url, init) => {
      tickets.push({
        body: JSON.parse(init.body) as Record<string, unknown>,
        signal: init.signal,
      });
      return answer === undefined ? ticketResponse(`t${tickets.length}`) : answer(url, init);
    },
    createXhr: factory,
    snapshot: () => `snapshot-${tickets.length}`,
    ticketTimeoutMs: TICKET_TIMEOUT_MS,
    idleTimeoutMs: IDLE_TIMEOUT_MS,
    totalTimeoutMs: TOTAL_TIMEOUT_MS,
    onProgress: (field, { loaded }) => progress.push([field, loaded]),
    onStored: (field, reference) => stored.push([field, reference]),
    ...overrides,
  });
  return { lane, created, tickets, stored, progress, tick: (ms) => t.mock.timers.tick(ms) };
}

const failure = (code: ComponentUploadFailure): ComponentUploadOutcome => ({
  ok: false,
  failure: code,
});

/** Answer every time a body is sent again the way the first was. */
async function refuseRetries(h: Harness, status: number, body: unknown): Promise<void> {
  for (const delay of BUSY_RETRY_DELAYS_MS) {
    await drain();
    h.tick(delay);
    await drain();
    h.created.at(-1)!.respond(status, body);
  }
}

describe('upload lane', () => {
  it('asks for a ticket, sends the file under it, and hands on the reference', async (t) => {
    const h = harness(t);
    const file = testFile();
    const upload = h.lane.upload('avatar', file);
    assert.equal(h.lane.isUploading('avatar'), true);
    await drain();
    assert.deepEqual(h.tickets[0]!.body, {
      snapshot: 'snapshot-0',
      field: 'avatar',
      size: file.size,
      contentType: 'image/png',
    });
    const xhr = h.created[0]!;
    assert.deepEqual([xhr.method, xhr.url, xhr.body], ['PUT', '/upload', file]);
    assert.deepEqual(xhr.headers, {
      'content-type': 'image/png',
      accept: 'application/json',
      'x-jsails-upload-ticket': 't1',
    });
    xhr.upload.onprogress!({ lengthComputable: true, loaded: 3, total: 11 });
    xhr.respond(201, { reference: 'ref' });
    assert.deepEqual(await upload, { ok: true, token: 'ref' });
    assert.equal(h.lane.isUploading('avatar'), false);
    assert.deepEqual(h.stored, [['avatar', 'ref']]);
    assert.deepEqual(h.progress, [['avatar', 3]]);
  });

  it('settles a body that stalls as a timeout, which is retryable', async (t) => {
    const h = harness(t);
    const upload = h.lane.upload('avatar', testFile());
    await drain();
    const xhr = h.created[0]!;
    h.tick(IDLE_TIMEOUT_MS - 1);
    xhr.upload.onprogress!({ lengthComputable: true, loaded: 1, total: 11 });
    h.tick(IDLE_TIMEOUT_MS - 1);
    assert.equal(xhr.aborted, false, 'progress renews the allowance');
    h.tick(1);
    assert.deepEqual(await upload, failure('timeout'));
    assert.equal(xhr.aborted, true);
    assert.equal(isRetryableUploadFailure('timeout'), true);
    assert.equal(h.lane.isUploading('avatar'), false);
    assert.deepEqual(h.stored, []);
  });

  it('settles a body that keeps moving as a timeout at its total', async (t) => {
    const h = harness(t);
    const upload = h.lane.upload('avatar', testFile());
    await drain();
    const xhr = h.created[0]!;
    for (let waited = 0; waited < TOTAL_TIMEOUT_MS; waited += IDLE_TIMEOUT_MS / 2) {
      assert.equal(xhr.aborted, false);
      h.tick(IDLE_TIMEOUT_MS / 2);
      xhr.upload.onprogress!({ lengthComputable: true, loaded: waited, total: 1e6 });
    }
    assert.deepEqual(await upload, failure('timeout'));
    assert.equal(xhr.aborted, true);
  });

  it('settles a ticket request that hangs as a timeout and aborts it', async (t) => {
    const h = harness(
      t,
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const upload = h.lane.upload('avatar', testFile());
    await drain();
    h.tick(TICKET_TIMEOUT_MS);
    assert.deepEqual(await upload, failure('timeout'));
    assert.equal(h.tickets[0]!.signal.aborted, true);
    assert.equal(h.created.length, 0);
  });

  it('keeps the newest file of a field', async (t) => {
    const h = harness(t);
    const uploads = ['a.png', 'b.png', 'c.png'].map((name) =>
      h.lane.upload('avatar', testFile(name)),
    );
    const settled = h.lane.settled(['avatar']);
    await drain();
    assert.equal(h.created.length, 1, 'a superseded upload sends nothing');
    h.created[0]!.respond(201, { reference: 'ref-c' });
    assert.deepEqual(await Promise.all(uploads), [
      failure('upload_superseded'),
      failure('upload_superseded'),
      { ok: true, token: 'ref-c' },
    ]);
    assert.equal(await settled, true);
    assert.deepEqual(h.stored, [['avatar', 'ref-c']]);
  });

  it('ignores what a superseded body still reports', async (t) => {
    const h = harness(t);
    const first = h.lane.upload('avatar', testFile('a.png'));
    await drain();
    const second = h.lane.upload('avatar', testFile('b.png'));
    assert.deepEqual(await first, failure('upload_superseded'));
    h.created[0]!.upload.onprogress!({ lengthComputable: true, loaded: 9, total: 11 });
    h.created[0]!.respond(201, { reference: 'ref-a' });
    await drain();
    assert.deepEqual(h.progress, []);
    assert.deepEqual(h.stored, []);
    assert.equal(h.lane.isUploading('avatar'), true);
    h.created[1]!.respond(201, { reference: 'ref-b' });
    assert.deepEqual(await second, { ok: true, token: 'ref-b' });
  });

  it('runs a bounded number at once, each waiting before its ticket', async (t) => {
    const h = harness(t);
    const fields = Array.from({ length: MAX_PARALLEL_UPLOADS + 2 }, (_, n) => `f${n}`);
    const uploads = fields.map((field) => h.lane.upload(field, testFile()));
    await drain();
    assert.equal(h.tickets.length, MAX_PARALLEL_UPLOADS);
    for (let n = 0; n < fields.length; n += 1) {
      h.created[n]!.respond(201, { reference: `ref-${n}` });
      await drain();
      assert.equal(h.tickets.length, Math.min(n + 1 + MAX_PARALLEL_UPLOADS, fields.length));
    }
    const outcomes = await Promise.all(uploads);
    assert.ok(outcomes.every((outcome) => outcome.ok));
    assert.equal(
      h.tickets[MAX_PARALLEL_UPLOADS]!.body.snapshot,
      `snapshot-${MAX_PARALLEL_UPLOADS}`,
    );
  });

  it('gives a slot back when a waiting or running upload is superseded', async (t) => {
    const h = harness(t);
    const fields = Array.from({ length: MAX_PARALLEL_UPLOADS + 1 }, (_, n) => `f${n}`);
    const uploads = fields.map((field) => h.lane.upload(field, testFile()));
    const last = fields.at(-1)!;
    for (let again = 0; again < 3; again += 1) uploads.push(h.lane.upload(last, testFile()));
    uploads.push(h.lane.upload('f0', testFile()));
    for (let n = 0; n < h.created.length || n === 0; n += 1) {
      await drain();
      h.created[n]?.respond(201, { reference: `ref-${n}` });
      await drain();
    }
    await Promise.all(uploads);
    assert.deepEqual(new Set(h.stored.map(([field]) => field)), new Set(fields));
    assert.equal(
      fields.some((field) => h.lane.isUploading(field)),
      false,
    );
  });

  it('reports whether the uploads of a form were stored', async (t) => {
    const h = harness(t);
    const ok = h.lane.upload('a', testFile());
    const bad = h.lane.upload('b', testFile());
    const [both, one, none] = [
      h.lane.settled(['a', 'b']),
      h.lane.settled(['a']),
      h.lane.settled(['c']),
    ];
    await drain();
    h.created[0]!.respond(201, { reference: 'ref' });
    h.created[1]!.respond(413, {});
    await Promise.all([ok, bad]);
    assert.deepEqual(await Promise.all([both, one, none]), [false, true, true]);
  });

  it('stops every upload when disposed, and starts none after', async (t) => {
    const h = harness(t);
    const fields = Array.from({ length: MAX_PARALLEL_UPLOADS + 1 }, (_, n) => `f${n}`);
    const uploads = fields.map((field) => h.lane.upload(field, testFile()));
    await drain();
    h.lane.dispose();
    h.lane.dispose();
    assert.deepEqual(
      await Promise.all(uploads),
      fields.map(() => failure('disposed')),
    );
    assert.ok(h.created.every((xhr) => xhr.aborted));
    assert.deepEqual(await h.lane.upload('f0', testFile()), failure('disposed'));
    assert.equal(h.created.length, MAX_PARALLEL_UPLOADS);
    assert.deepEqual(h.stored, []);
  });
});

describe('upload lane: lanes that share their slots', () => {
  it('run a bounded number at once between them', async (t) => {
    const slots = new UploadSlots();
    const first = harness(t, undefined, { slots });
    const second = harness(t, undefined, { slots });
    const uploads = ['a', 'b'].map((field) => first.lane.upload(field, testFile()));
    uploads.push(second.lane.upload('a', testFile()));
    await drain();
    assert.equal(first.created.length, MAX_PARALLEL_UPLOADS);
    assert.equal(second.tickets.length, 0, 'it waits before its ticket');
    first.created[0]!.respond(201, { reference: 'ref-a' });
    await drain();
    second.created[0]!.respond(201, { reference: 'ref-c' });
    first.created[1]!.respond(201, { reference: 'ref-b' });
    assert.ok((await Promise.all(uploads)).every((outcome) => outcome.ok));
  });

  it('get the slots of a lane that was disposed', async (t) => {
    const slots = new UploadSlots();
    const first = harness(t, undefined, { slots });
    const second = harness(t, undefined, { slots });
    const fields = Array.from({ length: MAX_PARALLEL_UPLOADS }, (_, n) => `f${n}`);
    const stopped = fields.map((field) => first.lane.upload(field, testFile()));
    const waiting = second.lane.upload('a', testFile());
    await drain();
    first.lane.dispose();
    await Promise.all(stopped);
    await drain();
    second.created[0]!.respond(201, { reference: 'ref' });
    assert.deepEqual(await waiting, { ok: true, token: 'ref' });
  });
});

describe('upload lane: a server with no room', () => {
  const BUSY = { error: { code: 'unavailable' } };
  /** A lane whose total leaves the retries room. */
  const patient = (t: TestContext): Harness =>
    harness(t, undefined, { totalTimeoutMs: DEFAULT_UPLOAD_TOTAL_TIMEOUT_MS });

  it('is sent the body again under the same ticket', async (t) => {
    const h = patient(t);
    const file = testFile();
    const upload = h.lane.upload('avatar', file);
    await drain();
    h.created[0]!.respond(503, BUSY);
    await drain();
    h.tick(BUSY_RETRY_DELAYS_MS[0]! - 1);
    await drain();
    assert.equal(h.created.length, 1, 'not before the wait is over');
    assert.equal(h.lane.isUploading('avatar'), true);
    h.tick(1);
    await drain();
    assert.equal(h.created.length, 2);
    assert.deepEqual([h.created[1]!.headers, h.created[1]!.body], [h.created[0]!.headers, file]);
    h.created[1]!.respond(201, { reference: 'ref' });
    assert.deepEqual(await upload, { ok: true, token: 'ref' });
    assert.equal(h.tickets.length, 1);
  });

  it('is given up on after the last wait, within the minute of a ticket', async (t) => {
    const h = patient(t);
    const upload = h.lane.upload('avatar', testFile());
    await drain();
    h.created[0]!.respond(503, BUSY);
    await refuseRetries(h, 503, BUSY);
    assert.deepEqual(await upload, failure('unavailable'));
    assert.equal(h.created.length, BUSY_RETRY_DELAYS_MS.length + 1);
    assert.ok(BUSY_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay) < 60_000);
  });

  for (const [status, code] of [
    [409, 'conflict'],
    [403, 'invalid_ticket'],
  ] as const) {
    it(`stays retryable when the ticket is then refused: ${code}`, async (t) => {
      const h = patient(t);
      const upload = h.lane.upload('avatar', testFile());
      await drain();
      h.created[0]!.respond(503, BUSY);
      await drain();
      h.tick(BUSY_RETRY_DELAYS_MS[0]!);
      await drain();
      h.created[1]!.respond(status, { error: { code } });
      assert.deepEqual(await upload, failure('unavailable'));
    });
  }

  it('is not asked again for a newer file, a disposed lane, or past the total', async (t) => {
    for (const [end, expected] of [
      [(h: Harness) => void h.lane.upload('avatar', testFile('b.png')), 'upload_superseded'],
      [(h: Harness) => h.lane.dispose(), 'disposed'],
      [(h: Harness) => h.tick(BUSY_RETRY_DELAYS_MS[0]! - 1), 'timeout'],
    ] as const) {
      const h = harness(t, undefined, { totalTimeoutMs: BUSY_RETRY_DELAYS_MS[0]! - 1 });
      const file = testFile('a.png');
      const upload = h.lane.upload('avatar', file);
      await drain();
      h.created[0]!.respond(503, BUSY);
      await drain();
      end(h);
      assert.deepEqual(await upload, failure(expected));
      h.tick(BUSY_RETRY_DELAYS_MS[0]!);
      await drain();
      assert.equal(h.created.filter(({ body }) => body === file).length, 1);
    }
  });
});

describe('upload lane: what an answer becomes', () => {
  const rows: readonly (readonly [number, unknown, ComponentUploadFailure])[] = [
    [413, { error: { code: 'too_large' } }, 'too_large'],
    [413, { error: { code: 'quota_exceeded' } }, 'quota_exceeded'],
    [415, { error: { code: 'unsupported_content_type' } }, 'unsupported_content_type'],
    [429, { error: { code: 'rate_limited' } }, 'rate_limited'],
    [503, { error: { code: 'unavailable' } }, 'unavailable'],
    [503, { error: { code: 'timeout' } }, 'timeout'],
    [403, { error: { code: 'invalid_ticket' } }, 'upload_failed'],
    [409, { error: { code: 'conflict' } }, 'upload_failed'],
    [413, '<html>from a proxy</html>', 'too_large'],
    [504, '', 'unavailable'],
    [500, {}, 'upload_failed'],
    [201, {}, 'upload_failed'],
    [201, { reference: '', ticket: '' }, 'upload_failed'],
    [201, 'x'.repeat(1_000_000), 'upload_failed'],
  ];
  for (const [status, body, expected] of rows) {
    const label = typeof body === 'string' ? `a body of ${body.length}` : JSON.stringify(body);
    it(`${status} with ${label} is ${expected}`, async (t) => {
      const h = harness(t, undefined, { totalTimeoutMs: DEFAULT_UPLOAD_TOTAL_TIMEOUT_MS });
      const sent = h.lane.upload('body', testFile());
      await drain();
      h.created[0]!.respond(status, body);
      if (expected === 'unavailable') await refuseRetries(h, status, body);
      assert.deepEqual(await sent, failure(expected));

      const asked = harness(
        t,
        async () =>
          new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }),
      );
      assert.deepEqual(await asked.lane.upload('ticket', testFile()), failure(expected));
      assert.equal(asked.created.length, 0);
    });
  }

  it('a lost connection is network, for either request', async (t) => {
    const h = harness(t);
    const sent = h.lane.upload('body', testFile());
    await drain();
    h.created[0]!.onerror!();
    assert.deepEqual(await sent, failure('network'));
    const asked = harness(t, () => Promise.reject(new Error('offline')));
    assert.deepEqual(await asked.lane.upload('ticket', testFile()), failure('network'));
  });

  it('sends a file as its own type, without parameters', () => {
    const typed = (type: string): string => uploadContentType(new Blob([], { type }));
    assert.equal(typed('image/PNG'), 'image/png');
    assert.equal(typed('text/plain; charset=utf-8'), 'text/plain');
    assert.equal(typed(''), 'application/octet-stream');
  });
});
