/**
 * The two patterns first-party packages build on the plugin: a row is the
 * record, a dispatch is the fast path, and a schedule sweeps what the fast
 * path lost.
 *
 * - Webhook delivery: the request path dispatches under the delivery's key,
 *   so a redelivered request adds nothing; the sweep dispatches without a
 *   key, since that key still holds for its window whatever became of its
 *   job, and the row's lease alone makes the work happen once. A handler
 *   that crashed after leasing its row, one that failed for good before it
 *   could, and a row whose enqueue was lost are each processed exactly once.
 * - Publishing: nothing is published before its job runs, and a job for an
 *   older version of the row does nothing.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { z } from 'jsails/zod';

import {
  defineJob,
  jobsToken,
  memoryJobs,
  schedule,
  type JobsPluginOptions,
} from '../../src/index.js';
import { flush, VirtualClock } from '../timing/virtual-clock.js';
import { jobsApp, until } from './jobs-app.js';

const LEASE_MS = 120_000;

/** Let the worker settle what it runs: a few turns of the loop, none of them timed. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await flush();
}

function onClock(clock: VirtualClock, options: JobsPluginOptions): JobsPluginOptions {
  return { ...options, adapter: async () => memoryJobs({ clock }) };
}

describe('webhook delivery', () => {
  interface Delivery {
    readonly id: string;
    state: 'received' | 'leased' | 'processed';
    leasedUntil: number;
    /** How often the row was leased. */
    leases: number;
  }

  /**
   * Let the sweep run a minute at a time until `row` is processed, for half
   * an hour at most, so a sweep that is swallowed fails instead of waiting.
   */
  async function sweepUntilProcessed(clock: VirtualClock, row: Delivery): Promise<void> {
    const state = (): Delivery['state'] => row.state;
    for (let minute = 0; minute < 30 && state() !== 'processed'; minute += 1) {
      await clock.advance(60_000, settle);
    }
    assert.equal(state(), 'processed');
  }

  function webhook(clock: VirtualClock) {
    const rows = new Map<string, Delivery>();
    const effects: string[] = [];
    let crashes = 0;
    let outages = 0;
    const process = defineJob({
      name: 'webhook.process',
      schema: z.object({ endpoint: z.string(), deliveryId: z.string() }),
      attempts: 1,
      handle: ({ deliveryId }) => {
        if (outages > 0) {
          outages -= 1;
          throw new Error('the database was down: no row could be leased');
        }
        const row = rows.get(deliveryId);
        // The lease is the gate: a processed row, or one somebody else is
        // processing, is none of this run's business.
        if (row === undefined || row.state === 'processed') return;
        if (row.state === 'leased' && row.leasedUntil > clock.now()) return;
        row.state = 'leased';
        row.leasedUntil = clock.now() + LEASE_MS;
        row.leases += 1;
        if (crashes > 0) {
          crashes -= 1;
          throw new Error('the process died here');
        }
        effects.push(deliveryId);
        row.state = 'processed';
      },
    });
    const trigger = (row: Delivery) => process.with({ endpoint: 'stripe', deliveryId: row.id });
    // The request path: the delivery's key makes a redelivered request a no-op.
    const call = (row: Delivery) => [trigger(row), { key: `wh:stripe:${row.id}` }] as const;
    const sweep = defineJob({
      name: 'webhook.sweep',
      schema: z.null(),
      handle: async (_payload, context) => {
        for (const row of rows.values()) {
          if (row.state === 'processed' || row.leasedUntil > clock.now()) continue;
          // No key: the request's key still holds, so it would swallow this
          // dispatch. The lease the handler takes is what runs the work once.
          await context.jobs.dispatch(trigger(row));
        }
      },
    });
    return {
      rows,
      effects,
      process,
      sweep,
      call,
      crashNext: () => {
        crashes += 1;
      },
      failNextBeforeLease: () => {
        outages += 1;
      },
      outagesLeft: () => outages,
      receive(id: string): Delivery {
        const row: Delivery = { id, state: 'received', leasedUntil: 0, leases: 0 };
        rows.set(id, row);
        return row;
      },
    };
  }

  test('a crashed delivery is processed exactly once, after the sweep', async (t) => {
    const clock = new VirtualClock(Date.now());
    const hook = webhook(clock);
    const app = await jobsApp(t, {
      jobs: onClock(clock, {
        definitions: () => [hook.process, hook.sweep],
        schedules: () => [
          schedule('webhook.sweep', hook.sweep.with(null), { everyMs: 60_000, overlap: true }),
        ],
      }),
    });
    await app.start();
    const dispatcher = app.services.get(jobsToken);

    const row = hook.receive('evt_1');
    hook.crashNext();
    const [call, options] = hook.call(row);
    await dispatcher.dispatch(call, options);
    // A redelivered request dispatches the same key and adds nothing.
    assert.equal((await dispatcher.dispatch(call, options)).deduplicated, true);
    await until(() => row.leases === 1);
    await settle();
    assert.deepEqual(hook.effects, []);

    await clock.advance(60_000, settle);
    assert.deepEqual(hook.effects, [], 'the lease of the crashed run still holds');
    await clock.advance(LEASE_MS, settle);
    await sweepUntilProcessed(clock, row);
    await clock.advance(10 * 60_000, settle);
    assert.deepEqual(hook.effects, ['evt_1']);
    assert.equal(row.leases, 2);
  });

  test('a delivery whose handler failed for good before it leased the row is processed by the sweep', async (t) => {
    const clock = new VirtualClock(Date.now());
    const hook = webhook(clock);
    const app = await jobsApp(t, {
      jobs: onClock(clock, {
        definitions: () => [hook.process, hook.sweep],
        schedules: () => [
          schedule('webhook.sweep', hook.sweep.with(null), { everyMs: 60_000, overlap: true }),
        ],
      }),
    });
    await app.start();
    const dispatcher = app.services.get(jobsToken);

    const row = hook.receive('evt_3');
    hook.failNextBeforeLease();
    await dispatcher.dispatch(...hook.call(row));
    await until(() => hook.outagesLeft() === 0);
    await settle();
    assert.equal(row.state, 'received');
    assert.equal(row.leases, 0);
    // The request's key still holds, so a redelivered request adds nothing.
    assert.equal((await dispatcher.dispatch(...hook.call(row))).deduplicated, true);

    await sweepUntilProcessed(clock, row);
    await clock.advance(10 * 60_000, settle);
    assert.deepEqual(hook.effects, ['evt_3']);
    assert.equal(row.leases, 1);
  });

  test('a delivery whose enqueue was lost is processed by the sweep', async (t) => {
    const clock = new VirtualClock(Date.now());
    const hook = webhook(clock);
    const app = await jobsApp(t, {
      jobs: onClock(clock, {
        definitions: () => [hook.process, hook.sweep],
        schedules: () => [
          schedule('webhook.sweep', hook.sweep.with(null), { everyMs: 60_000, overlap: true }),
        ],
      }),
    });
    await app.start();
    hook.receive('evt_2');
    await clock.advance(60_000, settle);
    await until(() => hook.effects.length === 1);
    await clock.advance(10 * 60_000, settle);
    assert.deepEqual(hook.effects, ['evt_2']);
  });
});

describe('publishing', () => {
  test('nothing is published until its job runs, and a stale version does nothing', async (t) => {
    const clock = new VirtualClock(Date.now());
    const post = { id: 1, version: 1, publishAt: clock.now() + 3_600_000, published: false };
    const runs: { readonly version: number; readonly published: boolean }[] = [];
    const publish = defineJob({
      name: 'blog.publish',
      schema: z.object({ postId: z.number(), version: z.number() }),
      handle: ({ version }) => {
        const due = version === post.version && post.publishAt <= clock.now();
        if (due) post.published = true;
        runs.push({ version, published: due });
      },
    });
    const dispatchOf = () =>
      [
        publish.with({ postId: post.id, version: post.version }),
        { runAt: new Date(post.publishAt), key: `publish:${post.id}:${post.version}` },
      ] as const;
    const app = await jobsApp(t, {
      jobs: onClock(clock, { definitions: () => [publish] }),
    });
    await app.start();
    const dispatcher = app.services.get(jobsToken);

    await dispatcher.dispatch(...dispatchOf());
    // The author moves the post an hour later: version 2, with its own job.
    post.version = 2;
    post.publishAt += 3_600_000;
    await dispatcher.dispatch(...dispatchOf());

    await clock.advance(1_800_000, settle);
    assert.deepEqual(runs, []);
    await clock.advance(1_900_000, settle);
    await until(() => runs.length === 1);
    assert.deepEqual(runs, [{ version: 1, published: false }]);
    assert.equal(post.published, false);

    await clock.advance(3_600_000, settle);
    await until(() => runs.length === 2);
    assert.deepEqual(runs[1], { version: 2, published: true });
    assert.equal(post.published, true);
  });

  test('a post whose enqueue was lost is published by the sweep, once', async (t) => {
    const clock = new VirtualClock(Date.now());
    const post = { publishAt: clock.now() + 90_000, published: 0 };
    const due = defineJob({
      name: 'blog.publish-due',
      schema: z.null(),
      handle: () => {
        if (post.published === 0 && post.publishAt <= clock.now()) post.published += 1;
      },
    });
    const app = await jobsApp(t, {
      jobs: onClock(clock, {
        definitions: () => [due],
        schedules: () => [schedule('blog.publish-due', due.with(null), { everyMs: 60_000 })],
      }),
    });
    await app.start();
    await clock.advance(60_000, settle);
    assert.equal(post.published, 0);
    await clock.advance(60_000, settle);
    await until(() => post.published === 1);
    await clock.advance(10 * 60_000, settle);
    assert.equal(post.published, 1);
  });
});
