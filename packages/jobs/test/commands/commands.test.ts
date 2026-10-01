/**
 * The package's commands over an app whose shared transport outlives it: what
 * each does, its exit code, and that no output carries a payload.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { DefinedCommand, CommandOptions } from 'jsails/kernel';
import { runCommand, type RunCommandOptions } from 'jsails/testing';
import { z } from 'jsails/zod';

import dispatchCommand from '../../src/commands/queue-dispatch.js';
import failedCommand from '../../src/commands/queue-failed.js';
import forgetCommand from '../../src/commands/queue-forget.js';
import pruneCommand from '../../src/commands/queue-prune.js';
import retryCommand from '../../src/commands/queue-retry.js';
import pauseCommand from '../../src/commands/schedules-pause.js';
import reconcileCommand from '../../src/commands/schedules-reconcile.js';
import resumeCommand from '../../src/commands/schedules-resume.js';
import schedulesCommand from '../../src/commands/schedules.js';
import workCommand from '../../src/commands/work.js';
import { defineJob, jobsToken, schedule, type JobsPluginOptions } from '../../src/index.js';
import { jobsApp, until, type Teardown } from '../plugin/jobs-app.js';
import { sharedTransport } from '../plugin/shared-transport.js';

const ENV = { JSAILS_ENV: 'test', NODE_ENV: 'test' };
const SECRET = 'payload-secret';

type Needs = { readonly services: readonly [] };
type ServicesStage = NonNullable<RunCommandOptions<Needs>['stages']>;

/** A site of one job that fails while `state.failing`, and one schedule. */
async function site(t: Teardown, options: JobsPluginOptions = {}) {
  const state = { failing: true, ran: 0 };
  const flaky = defineJob({
    name: 'flaky',
    schema: z.string(),
    attempts: 1,
    handle: () => {
      state.ran += 1;
      if (state.failing) throw new Error(`message with ${SECRET}`);
    },
  });
  const shared = sharedTransport();
  t.after(() => shared.close());
  const jobsOptions: JobsPluginOptions = {
    adapter: shared.option,
    queues: { mail: {} },
    definitions: () => [flaky],
    schedules: () => [schedule('digest', flaky.with(SECRET), { everyMs: 3_600_000 })],
    ...options,
  };
  const worker = await jobsApp(t, { roles: ['worker'], jobs: jobsOptions });
  const app = await jobsApp(t, { roles: [], jobs: jobsOptions });
  // The commands read the registry alone; the rest of the stage is the dispatcher's.
  const stages = { services: { registry: app.services } } as unknown as ServicesStage;
  return {
    state,
    shared,
    flaky,
    worker,
    dispatcher: app.services.get(jobsToken),
    run: <O extends CommandOptions>(command: DefinedCommand<O, Needs>, ...args: string[]) =>
      runCommand(command, { env: ENV, args, stages }),
  };
}

/** Dispatch `count` jobs that fail, and wait until the transport lists them. */
async function failJobs(s: Awaited<ReturnType<typeof site>>, count: number): Promise<string[]> {
  await s.worker.start();
  const ids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    ids.push((await s.dispatcher.dispatch(s.flaky.with(SECRET))).id);
  }
  const failed = s.shared.adapter().capabilities.failedJobs!;
  let listed = 0;
  while (listed < count) {
    await new Promise((resolve) => setImmediate(resolve));
    listed = (await failed.list({})).length;
  }
  return ids;
}

describe('queue:dispatch', () => {
  test('enqueues a registered job and prints its id alone', async (t) => {
    const s = await site(t);
    const run = await s.run(dispatchCommand, 'flaky', '--payload', JSON.stringify(SECRET));
    assert.equal(run.code, 0);
    assert.match(run.stdout.join('\n'), /^dispatched \S+$/);
    assert.doesNotMatch(run.stdout.join('\n'), new RegExp(SECRET));
    await s.worker.start();
    await until(() => s.state.ran === 1);
  });

  test('refuses a payload that is not JSON without quoting it, and one the schema refuses', async (t) => {
    const s = await site(t);
    const run = await s.run(dispatchCommand, 'flaky', '--payload', `{${SECRET}`);
    assert.equal(run.code, 2);
    assert.doesNotMatch(run.stderr.join('\n'), new RegExp(SECRET));
    await assert.rejects(s.run(dispatchCommand, 'flaky', '--payload', '1'), {
      code: 'jobs.invalid_payload',
    });
    await assert.rejects(s.run(dispatchCommand, 'absent'), { code: 'jobs.unknown_job' });
  });
});

describe('failed jobs', () => {
  test('queue:failed lists them, with no payload and no error message', async (t) => {
    const s = await site(t);
    assert.deepEqual((await s.run(failedCommand)).stdout, ['no failed jobs']);
    const ids = await failJobs(s, 2);
    const listed = await s.run(failedCommand);
    assert.equal(listed.stdout.length, 2);
    for (const id of ids)
      assert.ok(listed.stdout.some((line) => line.startsWith(`${id}  flaky  `)));
    assert.doesNotMatch(listed.stdout.join('\n'), new RegExp(SECRET));

    const limited = await s.run(failedCommand, '--json', '--limit', '1', '--queue', 'default');
    const rows = JSON.parse(limited.stdout.join('\n')) as readonly Record<string, unknown>[];
    assert.equal(rows.length, 1);
    assert.deepEqual(Object.keys(rows[0]!), ['id', 'name', 'queue', 'failedAt', 'error']);
    assert.deepEqual((await s.run(failedCommand, '--queue', 'mail')).stdout, ['no failed jobs']);
    for (const limit of ['0', '1001', 'x', '-1']) {
      assert.equal((await s.run(failedCommand, `--limit=${limit}`)).code, 2, limit);
    }
  });

  test('queue:retry puts them back under their id', async (t) => {
    const s = await site(t);
    const [first, second] = await failJobs(s, 2);
    s.state.failing = false;
    const one = await s.run(retryCommand, first!, 'absent');
    assert.equal(one.code, 1);
    assert.deepEqual(one.stdout, [`retried ${first}`, 'not_found absent']);
    const all = await s.run(retryCommand, '--all');
    assert.equal(all.code, 0);
    assert.deepEqual(all.stdout, [`retried ${second}`]);
    await until(() => s.state.ran === 4);
  });

  test('queue:forget deletes them', async (t) => {
    const s = await site(t);
    const [first, second] = await failJobs(s, 2);
    assert.deepEqual((await s.run(forgetCommand, first!)).stdout, [`forgotten ${first}`]);
    assert.equal((await s.run(forgetCommand, first!)).code, 1);
    assert.deepEqual((await s.run(forgetCommand, '--all', '--queue', 'mail')).stdout, []);
    assert.deepEqual((await s.run(forgetCommand, '--all')).stdout, [`forgotten ${second}`]);
  });

  test('a selection is ids or --all, and --queue narrows --all only', async (t) => {
    const s = await site(t);
    for (const args of [[], ['id', '--all'], ['id', '--queue', 'mail']]) {
      for (const command of [retryCommand, forgetCommand]) {
        assert.equal((await s.run(command, ...args)).code, 2);
      }
    }
  });

  test('queue:prune deletes the ones older than a duration', async (t) => {
    const s = await site(t);
    await failJobs(s, 1);
    assert.deepEqual((await s.run(pruneCommand, '--older-than', '7d')).stdout, ['pruned 0']);
    for (const args of [[], ['--older-than', 'week'], ['--older-than', '400d']]) {
      assert.equal((await s.run(pruneCommand, ...args)).code, 2);
    }
  });
});

describe('schedules', () => {
  test('are reconciled, listed, paused and resumed', async (t) => {
    const s = await site(t);
    assert.deepEqual((await s.run(schedulesCommand)).stdout, ['no schedules']);
    assert.deepEqual((await s.run(reconcileCommand)).stdout, ['stored digest']);
    assert.deepEqual((await s.run(reconcileCommand)).stdout, ['schedules are up to date']);

    const listed = await s.run(schedulesCommand);
    assert.match(
      listed.stdout[0]!,
      /^digest {2}flaky {2}default {2}every 3600000 ms {2}next \S+Z$/,
    );
    assert.match(listed.stdout[1]!, /^reconciled \S+Z by schedules:reconcile \(app \S+\)$/);
    assert.doesNotMatch(listed.stdout.join('\n'), new RegExp(SECRET));

    const paused = await s.run(pauseCommand, 'digest', 'absent');
    assert.equal(paused.code, 1);
    assert.deepEqual(paused.stdout, ['paused digest']);
    assert.deepEqual(paused.stderr, ['not stored: absent']);
    assert.match((await s.run(schedulesCommand)).stdout[0]!, / paused$/);
    assert.deepEqual((await s.run(resumeCommand, 'digest')).stdout, ['resumed digest']);

    const json = JSON.parse((await s.run(schedulesCommand, '--json')).stdout.join('\n')) as {
      readonly schedules: readonly Record<string, unknown>[];
      readonly reconciled: Record<string, unknown>;
    };
    assert.equal(json.schedules[0]?.['paused'], false);
    assert.equal(json.reconciled['by'], 'schedules:reconcile');
  });

  test('a removed declaration is pruned', async (t) => {
    const s = await site(t);
    await s.run(reconcileCommand);
    const emptied = await jobsApp(t, {
      roles: [],
      jobs: { adapter: s.shared.option, definitions: () => [s.flaky] },
    });
    const stages = { services: { registry: emptied.services } } as unknown as ServicesStage;
    const run = await runCommand(reconcileCommand, { env: ENV, stages });
    assert.deepEqual(run.stdout, ['pruned digest']);
  });
});

describe('a process-local transport', () => {
  test('is left to its worker by schedules:reconcile and refused by the rest', async (t) => {
    const app = await jobsApp(t, { roles: [] });
    const stages = { services: { registry: app.services } } as unknown as ServicesStage;
    const reconcile = await runCommand(reconcileCommand, { env: ENV, stages });
    assert.equal(reconcile.code, 0);
    assert.match(reconcile.stdout.join('\n'), /the worker keeps the schedules/);
    for (const [command, args] of [
      [failedCommand, []],
      [schedulesCommand, []],
      [pauseCommand, ['digest']],
    ] as const) {
      await assert.rejects(
        runCommand(command as DefinedCommand<CommandOptions, Needs>, { env: ENV, args, stages }),
        { code: 'jobs.adapter_not_shared' },
      );
    }
  });
});

test('work refuses an empty queue name before it loads anything', async () => {
  for (const queue of ['', 'mail,', ' , ']) {
    const run = await runCommand(workCommand, {
      env: ENV,
      args: [`--queue=${queue}`],
      stages: {} as never,
    });
    assert.equal(run.code, 2);
  }
});
