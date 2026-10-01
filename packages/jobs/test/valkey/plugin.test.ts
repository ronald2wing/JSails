/**
 * The plugin over a real server with nothing configured but `VALKEY_URL`: in
 * production an app gets the Valkey transport, a web process's dispatch runs
 * in the worker's app, the release step reconciles the schedules, and a
 * worker's start leaves them alone. Live and opt-in (see `live-server.ts`).
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { z } from 'jsails/zod';

import { defineJob, jobsToken, schedule, type ScheduleDefinition } from '../../src/index.js';
import { jobsHostToken } from '../../src/plugin/tokens.js';
import { jobsApp, until } from '../plugin/jobs-app.js';
import { dropNamespace, liveConnections, LIVE, SKIP_REASON, VALKEY_URL } from './live-server.js';

/** Unique per run: the namespace is `<package name>:<environment>`, and the app has no package. */
const ENVIRONMENT = `plugin-${process.pid}-${Date.now().toString(36)}`;

describe('the jobs plugin over Valkey', { skip: !LIVE && SKIP_REASON }, () => {
  test('dispatches in web, runs in the worker, and reconciles in the release', async (t) => {
    const ran: string[] = [];
    const ping = defineJob({
      name: 'ping',
      schema: z.string(),
      handle: (payload) => {
        ran.push(payload);
      },
    });
    const env = { NODE_ENV: 'production', VALKEY_URL };
    const options = (schedules: readonly ScheduleDefinition[]) => ({
      environment: ENVIRONMENT,
      definitions: () => [ping],
      schedules: () => schedules,
    });
    const every = (id: string): ScheduleDefinition =>
      schedule(id, ping.with(id), { everyMs: 3_600_000 });

    const web = await jobsApp(t, { roles: ['web'], env, jobs: options([every('kept')]) });
    const worker = await jobsApp(t, { roles: ['worker'], env, jobs: options([every('dropped')]) });
    const release = web.services.get(jobsHostToken);
    const adapter = await release.sharedAdapter();
    const namespace = `jsails:${ENVIRONMENT}`;
    t.after(() => dropNamespace(liveConnections(namespace), namespace));
    assert.equal(adapter.name, 'valkey');

    assert.deepEqual((await release.reconcile({ by: 'live-test' })).upserted, ['kept']);
    await web.start();
    await worker.start();
    await web.services.get(jobsToken).dispatch(ping.with('across apps'));
    await until(() => ran.length === 1);
    assert.deepEqual(ran, ['across apps']);

    await worker.close();
    const { schedules } = await adapter.capabilities.schedules!.read();
    assert.deepEqual(
      schedules.map((entry) => entry.id),
      ['kept'],
    );
  });
});
