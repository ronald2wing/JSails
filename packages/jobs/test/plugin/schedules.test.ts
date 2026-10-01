/**
 * Who reconciles schedules: the release step on a shared transport, which
 * upserts, prunes and, with an older declaration, restores the older set; the
 * worker's start on a process-local one; never a worker on a shared one.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { Application } from 'jsails';
import { loadPluginContribution, moduleRef, type ReleaseStep } from 'jsails/kernel';
import { z } from 'jsails/zod';

import {
  defineJob,
  jobs,
  JobsErrors,
  pauseSchedules,
  schedule,
  type ScheduleDefinition,
} from '../../src/index.js';
import { jobsHostToken } from '../../src/plugin/tokens.js';
import { jobsApp, type Teardown } from './jobs-app.js';
import { sharedTransport, type SharedTransport } from './shared-transport.js';

const tick = defineJob({ name: 'tick', schema: z.string(), handle: () => undefined });

function every(id: string, minutes: number): ScheduleDefinition {
  return schedule(id, tick.with(id), { everyMs: minutes * 60_000 });
}

/** The app of one release, declaring `schedules`. */
function release(
  t: Teardown,
  shared: SharedTransport,
  schedules: readonly ScheduleDefinition[],
  roles: readonly ('web' | 'worker')[] = [],
): Promise<Application> {
  return jobsApp(t, {
    roles,
    jobs: { adapter: shared.option, definitions: () => [tick], schedules: () => schedules },
  });
}

/** Run the plugin's release step on `app`. */
async function runStep(app: Application) {
  const steps = (await loadPluginContribution(jobs, 'release')) ?? [];
  const step = steps.find((entry: ReleaseStep) => entry.id === 'jobs.schedules');
  assert.ok(step !== undefined);
  assert.equal(step.phase, 'post-schema');
  assert.equal(step.schedules, true);
  return step.run({ services: app.services, by: 'release-test' });
}

async function stored(shared: SharedTransport): Promise<Readonly<Record<string, unknown>>> {
  const { schedules } = await shared.adapter().capabilities.schedules!.read();
  return Object.fromEntries(
    schedules.map((entry) => [entry.id, 'everyMs' in entry.repeat ? entry.repeat.everyMs : null]),
  );
}

describe('the release step', () => {
  test('upserts and prunes, and an older release restores its own set', async (t) => {
    const shared = sharedTransport();
    t.after(() => shared.close());
    const older = [every('digest', 10), every('cleanup', 60)];
    const newer = [every('digest', 5), every('report', 30)];

    const first = await release(t, shared, older);
    assert.deepEqual(await runStep(first), { status: 'applied' });
    assert.deepEqual(await runStep(first), { status: 'unchanged' });
    await pauseSchedules(shared.adapter(), ['digest']);

    assert.deepEqual(await runStep(await release(t, shared, newer)), { status: 'applied' });
    assert.deepEqual(await stored(shared), { digest: 300_000, report: 1_800_000 });

    assert.deepEqual(await runStep(await release(t, shared, older)), { status: 'applied' });
    assert.deepEqual(await stored(shared), { cleanup: 3_600_000, digest: 600_000 });
    const { schedules, stamp } = await shared.adapter().capabilities.schedules!.read();
    assert.equal(schedules.find((entry) => entry.id === 'digest')?.paused, true);
    assert.equal(stamp?.by, 'release-test');
  });

  test('prunes every schedule of an app that no longer declares any job', async (t) => {
    const shared = sharedTransport();
    t.after(() => shared.close());
    await runStep(await release(t, shared, [every('digest', 10)]));
    const emptied = await jobsApp(t, { roles: [], jobs: { adapter: shared.option } });
    assert.deepEqual(await runStep(emptied), { status: 'applied' });
    assert.deepEqual(await stored(shared), {});
  });

  test('leaves a process-local transport to its worker', async (t) => {
    const app = await jobsApp(t, {
      jobs: { definitions: () => [tick], schedules: () => [every('digest', 10)] },
    });
    assert.deepEqual(await runStep(app), { status: 'unchanged' });
  });

  test('takes the schedules over from another app only when told to adopt them', async (t) => {
    const shared = sharedTransport();
    t.after(() => shared.close());
    const app = await release(t, shared, [every('digest', 10)]);
    await runStep(app);
    const set = shared.adapter().capabilities.schedules!;
    const { stamp, revision } = await set.read();
    await set.apply({ upsert: [], remove: [], stamp: { ...stamp!, app: 'another' } }, revision);

    await assert.rejects(runStep(app), (error: unknown) =>
      JobsErrors.is(error, 'schedule_owner_mismatch'),
    );
    await app.services.get(jobsHostToken).reconcile({ by: 'test', adopt: true });
    assert.deepEqual(await runStep(app), { status: 'unchanged' });
  });
});

describe('a worker start', () => {
  test('never changes the schedules of a shared transport', async (t) => {
    const shared = sharedTransport();
    t.after(() => shared.close());
    await runStep(await release(t, shared, [every('digest', 10), every('cleanup', 60)]));
    const set = shared.adapter().capabilities.schedules!;
    const before = await set.read();

    const worker = await release(t, shared, [every('digest', 5), every('report', 30)], ['worker']);
    await worker.start();
    await worker.close();
    assert.deepEqual(await set.read(), before);
  });

  test('reconciles a process-local transport, which no release can reach', async (t) => {
    const app = await jobsApp(t, {
      modules: { 'app/schedules.ts': [every('digest', 10)] },
      jobs: { definitions: () => [tick], schedules: moduleRef('app/schedules') },
    });
    await app.start();
    const result = await app.services.get(jobsHostToken).reconcile({ by: 'test' });
    assert.deepEqual(result, { upserted: [], pruned: [], unchanged: ['digest'] });
  });
});

test('a schedule of a job the app does not register is refused', async (t) => {
  const stranger = defineJob({ name: 'tick', schema: z.string(), handle: () => undefined });
  const app = await jobsApp(t, {
    jobs: {
      definitions: () => [tick],
      schedules: () => [schedule('digest', stranger.with('x'), { everyMs: 60_000 })],
    },
  });
  await assert.rejects(app.start(), (error: unknown) => {
    assert.ok(JobsErrors.is(error, 'schedule_job'));
    assert.deepEqual(error.context, { schedule: 'digest' });
    return true;
  });
});
