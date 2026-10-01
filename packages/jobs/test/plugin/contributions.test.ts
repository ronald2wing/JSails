/**
 * Jobs and schedules plugins contribute: their names are the plugin's own,
 * their code runs in the plugin's scope, and a plugin from a plugin source is
 * confined to its own jobs, keys and flows.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { definePlugin, lazy, type PluginInstance } from 'jsails/kernel';
import { currentRequestFrame } from 'jsails/internal';
import { z } from 'jsails/zod';

import {
  defineJob,
  JobsErrors,
  jobsToken,
  schedule,
  type JobContext,
  type JobDefinition,
  type ScheduleDefinition,
} from '../../src/index.js';
import { jobsHostToken } from '../../src/plugin/tokens.js';
import { jobsApp, suppliedPlugin, until } from './jobs-app.js';
import { sharedTransport } from './shared-transport.js';

/** A plugin that contributes `jobs` and `schedules`. */
function contributing(
  name: string,
  jobs: () => readonly JobDefinition[],
  schedules: () => readonly ScheduleDefinition[] = () => [],
): PluginInstance {
  return definePlugin({
    name,
    jobs: lazy(async () => ({ default: jobs() })),
    schedules: lazy(async () => ({ default: schedules() })),
    setup: () => undefined,
  })();
}

function job(name: string, handle: (payload: string, context: JobContext) => void | Promise<void>) {
  return defineJob({ name, schema: z.string(), handle });
}

const PERMISSIONS = ['jobs.define', 'jobs.schedule'];

describe('a plugin of the app config', () => {
  test('contributes jobs the app dispatches, and schedules of them', async (t) => {
    const ran: string[] = [];
    const send = job('mail.send', (payload) => {
      ran.push(payload);
    });
    const app = await jobsApp(t, {
      plugins: [
        contributing(
          'mail',
          () => [send],
          () => [schedule('mail.flush', send.with('flush'), { everyMs: 60_000 })],
        ),
      ],
    });
    assert.deepEqual(app.units, ['jobs.producer', 'jobs.worker']);
    await app.start();
    await app.services.get(jobsToken).dispatch(send.with('hello'));
    await until(() => ran.length === 1);
    const reconciled = await app.services.get(jobsHostToken).reconcile({ by: 'test' });
    assert.deepEqual(reconciled.unchanged, ['mail.flush']);
  });

  test('contributes jobs under any name a plugin may have', async (t) => {
    const ran: string[] = [];
    const plugins = ['@acme/mail', '_mail', 'mail.v2'].map((name) =>
      contributing(name, () => [
        job(`${name}.send`, (payload) => {
          ran.push(`${name}:${payload}`);
        }),
      ]),
    );
    const app = await jobsApp(t, { plugins });
    await app.start();
    const dispatcher = app.services.get(jobsToken);
    for (const name of ['@acme/mail', '_mail', 'mail.v2']) {
      await dispatcher.dispatchByName(`${name}.send`, 'hi');
    }
    await until(() => ran.length === 3);
    assert.deepEqual(ran.sort(), ['@acme/mail:hi', '_mail:hi', 'mail.v2:hi']);
  });

  test('is refused a job or a schedule under a name that is not its own', async (t) => {
    const send = job('mail.send', () => undefined);
    const foreign = await jobsApp(t, {
      plugins: [contributing('mail', () => [job('mailer.send', () => undefined)])],
    });
    await assert.rejects(foreign.start(), (error: unknown) => {
      assert.ok(JobsErrors.is(error, 'contribution_name'));
      assert.deepEqual(error.context, { plugin: 'mail', slot: 'jobs' });
      return true;
    });
    const schedules = await jobsApp(t, {
      plugins: [
        contributing(
          'mail',
          () => [send],
          () => [schedule('flush', send.with('x'), { everyMs: 60_000 })],
        ),
      ],
    });
    await assert.rejects(schedules.start(), (error: unknown) => {
      assert.ok(JobsErrors.is(error, 'contribution_name'));
      assert.deepEqual(error.context, { plugin: 'mail', slot: 'schedules' });
      return true;
    });
  });
});

describe('a plugin from a plugin source', () => {
  test('runs its handlers outside any request frame', async (t) => {
    const seen: unknown[] = [];
    const work = job('acme.work', () => {
      seen.push(currentRequestFrame());
    });
    const app = await jobsApp(t, {
      supplied: [suppliedPlugin('acme', PERMISSIONS, () => contributing('acme', () => [work]))],
    });
    await app.start();
    await app.services.get(jobsToken).dispatch(work.with('x'));
    await until(() => seen.length === 1);
    assert.deepEqual(seen, [undefined]);
  });

  test('dispatches its own jobs alone, under its own flow ids', async (t) => {
    const results: unknown[] = [];
    const site = job('site', () => undefined);
    const own = job('acme.own', () => undefined);
    const work = job('acme.work', async (_payload, { jobs }) => {
      const attempts: readonly (() => Promise<unknown>)[] = [
        () => jobs.dispatch(site.with('x')),
        () => jobs.dispatchByName('site', 'x'),
        () => jobs.chain([own.with('x'), site.with('x')]),
        () => jobs.chain([own.with('x')], { catch: site.with('x') }),
        () => jobs.batch([own.with('x')], { finally: site.with('x') }),
        () => jobs.batch([own.with('x')], { id: 'site.batch' }),
      ];
      for (const attempt of attempts) {
        results.push(
          await attempt().then(
            () => 'allowed',
            (error: unknown) => (error as { readonly code?: unknown }).code,
          ),
        );
      }
      await jobs.dispatch(own.with('x'));
      const { chain } = await jobs.chain([own.with('x')]);
      const { id } = await jobs.batch([own.with('x')]);
      results.push(chain.startsWith('acme.'), id.startsWith('acme.'));
      results.push((await jobs.batchStatus(id))?.total);
      results.push(await jobs.batchStatus('site-batch'), await jobs.batchFailures('site-batch'));
      results.push('end');
    });
    const app = await jobsApp(t, {
      jobs: { definitions: () => [site] },
      supplied: [
        suppliedPlugin('acme', PERMISSIONS, () => contributing('acme', () => [own, work])),
      ],
    });
    await app.start();
    const dispatcher = app.services.get(jobsToken);
    await dispatcher.batch([site.with('x')], { id: 'site-batch' });
    await dispatcher.dispatch(work.with('x'));
    await until(() => results.at(-1) === 'end');
    assert.deepEqual(results, [
      'jobs.unknown_job',
      'jobs.unknown_job',
      'jobs.unknown_job',
      'jobs.unknown_job',
      'jobs.unknown_job',
      'jobs.invalid_flow',
      true,
      true,
      1,
      undefined,
      [],
      'end',
    ]);
  });

  test('may not dispatch a job of the app named under its id', async (t) => {
    const results: unknown[] = [];
    const report = job('acme.report', () => undefined);
    const work = job('acme.work', async (_payload, { jobs }) => {
      for (const attempt of [
        () => jobs.dispatch(report.with('x')),
        () => jobs.dispatchByName('acme.report', 'x'),
        () => jobs.chain([work.with('y'), report.with('x')]),
      ]) {
        results.push(
          await attempt().then(
            () => 'allowed',
            (error: unknown) => (error as { readonly code?: unknown }).code,
          ),
        );
      }
    });
    const app = await jobsApp(t, {
      jobs: { definitions: () => [report] },
      supplied: [suppliedPlugin('acme', PERMISSIONS, () => contributing('acme', () => [work]))],
    });
    await app.start();
    await app.services.get(jobsToken).dispatch(work.with('x'));
    await until(() => results.length === 3);
    assert.deepEqual(results, ['jobs.unknown_job', 'jobs.unknown_job', 'jobs.unknown_job']);
  });

  test('cannot run beside a plugin whose id nests in its own', async (t) => {
    for (const [first, second] of [
      ['acme', 'acme.forms'],
      ['acme.forms', 'acme'],
    ] as const) {
      const plugin = (id: string) =>
        suppliedPlugin(id, PERMISSIONS, () =>
          contributing(id, () => [job(`${id}.run`, () => undefined)]),
        );
      await assert.rejects(
        jobsApp(t, { supplied: [plugin(first), plugin(second)] }),
        (error: unknown) => {
          assert.equal((error as { readonly code?: unknown }).code, 'kernel.plugin_refused');
          assert.deepEqual((error as { readonly context?: unknown }).context, {
            plugin: second,
            source: 'fixtures',
            problem: 'nested_namespace',
          });
          return true;
        },
      );
    }
  });

  test('contributes jobs and runs flows under any id a plugin may have', async (t) => {
    const ids = ['2fa', 'a--b', 'acme.', 'p'.repeat(100)];
    const seen = new Map<string, unknown>();
    const plugin = (id: string) => {
      const step = job(`${id}.step`, () => undefined);
      const run = job(`${id}.run`, async (_payload, { jobs }) => {
        try {
          const { chain } = await jobs.chain([step.with('x')]);
          const { id: batch } = await jobs.batch([step.with('x')]);
          seen.set(id, {
            chain: chain.startsWith(`${id}.`),
            batch: batch.startsWith(`${id}.`),
            total: (await jobs.batchStatus(batch))?.total,
          });
        } catch (error) {
          seen.set(id, (error as { readonly code?: unknown }).code);
        }
      });
      return suppliedPlugin(id, PERMISSIONS, () => contributing(id, () => [step, run]));
    };
    const app = await jobsApp(t, { supplied: ids.map(plugin) });
    await app.start();
    const dispatcher = app.services.get(jobsToken);
    for (const id of ids) await dispatcher.dispatchByName(`${id}.run`, 'x');
    await until(() => seen.size === ids.length);
    for (const id of ids) {
      assert.deepEqual(seen.get(id), { chain: true, batch: true, total: 1 }, id);
    }
  });

  test('keeps its idempotency and lease keys apart from the site', async (t) => {
    const shared = sharedTransport();
    t.after(() => shared.close());
    const site = job('site', () => undefined);
    const own = defineJob({
      name: 'acme.own',
      schema: z.string(),
      overlap: { key: 'nightly' },
      handle: () => undefined,
    });
    const app = await jobsApp(t, {
      roles: ['web'],
      jobs: { adapter: shared.option, definitions: () => [site] },
      supplied: [suppliedPlugin('acme', PERMISSIONS, () => contributing('acme', () => [own]))],
    });
    await app.start();
    const dispatcher = app.services.get(jobsToken);
    const first = await dispatcher.dispatch(own.with('x'), { key: 'order-1' });
    const second = await dispatcher.dispatch(site.with('x'), { key: 'order-1' });
    const third = await dispatcher.dispatch(own.with('x'), { key: 'order-1' });
    assert.equal(first.deduplicated, false);
    assert.equal(second.deduplicated, false);
    assert.deepEqual(third, { ...first, deduplicated: true });
    await assert.rejects(dispatcher.dispatch(own.with('x'), { key: 'k'.repeat(510) }), {
      code: 'jobs.invalid_option',
    });
  });

  test('stores its keys where no key the site can name lies, whatever its id', async (t) => {
    const shared = sharedTransport();
    t.after(() => shared.close());
    // `publish:<post>:<version>` is the site's scheduled-publish key, and a
    // plugin may well be named `publish`.
    const site = job('site', () => undefined);
    const own = job('publish.own', () => undefined);
    const app = await jobsApp(t, {
      roles: ['web'],
      jobs: { adapter: shared.option, definitions: () => [site] },
      supplied: [
        suppliedPlugin('publish', PERMISSIONS, () => contributing('publish', () => [own])),
      ],
    });
    await app.start();
    const dispatcher = app.services.get(jobsToken);
    assert.equal((await dispatcher.dispatch(own.with('x'), { key: '7:3' })).deduplicated, false);
    assert.equal(
      (await dispatcher.dispatch(site.with('x'), { key: 'publish:7:3' })).deduplicated,
      false,
    );
    // Nor can the site name the plugin's stored key itself.
    await assert.rejects(
      dispatcher.dispatch(site.with('x'), { key: 'jsails:plugin:publish:7:3' }),
      {
        code: 'jobs.invalid_option',
      },
    );
  });

  test('schedules its own jobs alone', async (t) => {
    const site = job('site', () => undefined);
    const own = job('acme.own', () => undefined);
    const app = await jobsApp(t, {
      jobs: { definitions: () => [site] },
      supplied: [
        suppliedPlugin('acme', PERMISSIONS, () =>
          contributing(
            'acme',
            () => [own],
            () => [schedule('acme.steal', site.with('x'), { everyMs: 60_000 })],
          ),
        ),
      ],
    });
    await assert.rejects(app.start(), (error: unknown) => JobsErrors.is(error, 'schedule_job'));
  });

  test('may not read what other plugins contribute', async (t) => {
    let refusal: unknown;
    const app = await jobsApp(t, {
      supplied: [
        suppliedPlugin('acme', [], () =>
          definePlugin({
            name: 'acme',
            setup({ contributions }) {
              try {
                contributions.of('jobs');
              } catch (error) {
                refusal = error;
              }
            },
          })(),
        ),
      ],
    });
    assert.equal(app.services.has(jobsToken), true);
    assert.equal((refusal as { readonly code?: unknown }).code, 'plugin.contributions_refused');
  });
});
