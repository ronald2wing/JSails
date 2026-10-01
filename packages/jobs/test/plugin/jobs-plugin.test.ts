/**
 * The jobs plugin in an application: what a worker booted from it runs, where
 * the jobs come from, the units and the reach rule, the default transport,
 * and an app without jobs.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { JsailsError } from 'jsails';
import { checkOptionSchema } from 'jsails/kernel';
import { testPlugin } from 'jsails/testing';
import { z } from 'jsails/zod';

import {
  defineJob,
  defineJobsAdapter,
  jobs,
  JobsErrors,
  jobsToken,
  memoryJobs,
  MemoryJobsAdapter,
  type JobDefinition,
} from '../../src/index.js';
import { jobsHostToken } from '../../src/plugin/tokens.js';
import { jobsApp, startedJobs, until } from './jobs-app.js';
import { sharedTransport } from './shared-transport.js';

/** A job that records its payload. */
function recording<const N extends string>(name: N, ran: unknown[]): JobDefinition<N, z.ZodString> {
  return defineJob({
    name,
    schema: z.string(),
    handle: (payload) => {
      ran.push(payload);
    },
  });
}

function jobsError(code: Parameters<typeof JobsErrors.is>[1]) {
  return (error: unknown): boolean => JobsErrors.is(error, code);
}

describe('a worker booted from the plugin', () => {
  test('runs chains, batches and middleware with no extra registration', async (t) => {
    const ran: string[] = [];
    const step = defineJob({
      name: 'step',
      schema: z.string(),
      middleware: [
        async (context, next) => {
          ran.push(`before ${context.name}`);
          await next();
          ran.push('after');
        },
      ],
      handle: (payload) => {
        ran.push(payload);
      },
    });
    const { jobs: dispatcher } = await startedJobs(t, [step]);
    await dispatcher.chain([step.with('one'), step.with('two')]);
    await until(() => ran.length === 6);
    assert.deepEqual(ran, ['before step', 'one', 'after', 'before step', 'two', 'after']);

    ran.length = 0;
    const { id } = await dispatcher.batch([step.with('a'), step.with('b')], {
      finally: step.with('done'),
    });
    await until(() => ran.filter((entry) => entry === 'after').length === 3);
    assert.ok(ran.indexOf('done') > ran.indexOf('a') && ran.indexOf('done') > ran.indexOf('b'));
    const status = await dispatcher.batchStatus(id);
    assert.equal(status?.settled, true);
    assert.equal(status?.completed, 2);
  });

  test('runs a handler in the app scope, with the app services in reach', async (t) => {
    const ran: unknown[] = [];
    const inner = recording('inner', ran);
    const outer = defineJob({
      name: 'outer',
      schema: z.null(),
      handle: async (_payload, context) => {
        await context.jobs.dispatch(inner.with('from the handler'));
      },
    });
    const { jobs: dispatcher } = await startedJobs(t, [outer, inner]);
    await dispatcher.dispatch(outer.with(null));
    await until(() => ran.length === 1);
    assert.deepEqual(ran, ['from the handler']);
  });

  test('works only the queues it is given, which must be declared', async (t) => {
    const ran: unknown[] = [];
    const mail = defineJob({
      name: 'mail',
      schema: z.string(),
      queue: 'mail',
      handle: (payload) => {
        ran.push(payload);
      },
    });
    const other = recording('other', ran);
    const app = await jobsApp(t, {
      jobs: { queues: { mail: {} }, definitions: () => [mail, other] },
    });
    const host = app.services.get(jobsHostToken);
    assert.throws(() => host.workOnly(['mail', 'nope']), jobsError('invalid_worker'));
    host.workOnly(['mail']);
    await app.start();
    const dispatcher = app.services.get(jobsToken);
    await dispatcher.dispatch(other.with('default queue'));
    await dispatcher.dispatch(mail.with('mail queue'));
    await until(() => ran.length > 0);
    assert.deepEqual(ran, ['mail queue']);
  });

  test('refuses dispatches once the app closed', async (t) => {
    const job = recording('job', []);
    const { app, jobs: dispatcher } = await startedJobs(t, [job]);
    await app.close();
    await assert.rejects(dispatcher.dispatch(job.with('late')), jobsError('producer_closed'));
  });

  test('drains the attempt in flight, which still dispatches, before the producer closes', async (t) => {
    const ran: unknown[] = [];
    const follow = recording('follow', ran);
    let entered: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: () => void = () => undefined;
    const proceed = new Promise<void>((resolve) => {
      release = resolve;
    });
    let handle: string | undefined;
    const slow = defineJob({
      name: 'slow',
      schema: z.null(),
      handle: async (_payload, context) => {
        entered();
        await proceed;
        handle = (await context.jobs.dispatch(follow.with('follow'))).id;
      },
    });
    const { app, jobs: dispatcher } = await startedJobs(t, [slow, follow]);
    await dispatcher.dispatch(slow.with(null));
    await running;
    const closing = app.close();
    release();
    await closing;
    assert.equal(typeof handle, 'string');
  });
});

describe('setup', () => {
  test('is inert, over memory and over Valkey connections of its own', async () => {
    for (const env of [{}, { NODE_ENV: 'production', VALKEY_URL: 'redis://127.0.0.1:1' }]) {
      const run = await testPlugin(jobs(), { env });
      try {
        assert.deepEqual(run.provided, [jobsToken, jobsHostToken]);
      } finally {
        await run.close();
      }
    }
  });

  test('declares what it reads and provides', () => {
    assert.deepEqual(checkOptionSchema(jobs.definition.options!), []);
    assert.deepEqual(jobs.definition.provides, [jobsToken, jobsHostToken]);
    assert.deepEqual(jobs.definition.contributes, ['release']);
  });
});

describe('where jobs come from', () => {
  test('the job modules of the manifest, with no registration', async (t) => {
    const ran: unknown[] = [];
    const app = await jobsApp(t, {
      modules: { 'jobs/emails/welcome.job.ts': recording('emails.welcome', ran) },
    });
    await app.start();
    await app.services.get(jobsToken).dispatchByName('emails.welcome', 'hello');
    await until(() => ran.length === 1);
    assert.deepEqual(ran, ['hello']);
  });

  test('a job module that exports no definition fails the start, naming its file', async (t) => {
    const app = await jobsApp(t, { modules: { 'jobs/broken.job.ts': class Broken {} } });
    await assert.rejects(app.start(), (error: unknown) => {
      assert.ok(JobsErrors.is(error, 'invalid_job_module'));
      assert.deepEqual(error.context, { file: 'jobs/broken.job.ts' });
      return true;
    });
  });

  test('two definitions of one name are refused', async (t) => {
    const app = await jobsApp(t, {
      modules: { 'jobs/job.job.ts': recording('job', []) },
      jobs: { definitions: () => [recording('job', [])] },
    });
    await assert.rejects(app.start(), jobsError('duplicate_job'));
  });

  test('a definitions option that is no list of definitions is refused', async (t) => {
    const noList = await jobsApp(t, { jobs: { definitions: (() => 'jobs') as never } });
    await assert.rejects(noList.start(), jobsError('invalid_option'));
    const notBuilt = await jobsApp(t, {
      jobs: { definitions: () => [{ name: 'x' }] as never },
    });
    await assert.rejects(notBuilt.start(), jobsError('invalid_definition'));
  });
});

describe('units and reach', () => {
  const job = recording('job', []);
  const definitions = (): readonly JobDefinition[] => [job];

  test('the producer runs in web and worker, the worker unit after it', async (t) => {
    const shared = sharedTransport();
    t.after(() => shared.close());
    const option = { definitions, adapter: shared.option };
    const web = await jobsApp(t, { roles: ['web'], jobs: option });
    assert.deepEqual(web.units, ['jobs.producer']);
    const worker = await jobsApp(t, { roles: ['worker'], jobs: option });
    assert.deepEqual(worker.units, ['jobs.producer', 'jobs.worker']);
    assert.deepEqual(worker.dedicatedUnits, ['jobs.worker']);
  });

  for (const roles of [['web'], ['worker']] as const) {
    test(`a process-local transport is refused in a process of the ${roles[0]} role alone`, async (t) => {
      await assert.rejects(
        jobsApp(t, { roles, jobs: { definitions } }),
        (error: unknown) =>
          error instanceof JsailsError && error.code === 'kernel.adapter_not_shared',
      );
    });
  }

  test('a process of no role opens, and refuses to dispatch to a worker it does not run', async (t) => {
    const app = await jobsApp(t, { roles: [], jobs: { definitions } });
    await assert.rejects(
      app.services.get(jobsToken).dispatch(job.with('lost')),
      jobsError('adapter_not_shared'),
    );
  });

  test('a factory whose adapter has another reach is refused', async (t) => {
    const app = await jobsApp(t, {
      jobs: {
        definitions,
        adapter: async () =>
          defineJobsAdapter('shared', (context) => new MemoryJobsAdapter(context)),
      },
    });
    await assert.rejects(app.start(), jobsError('adapter_reach'));
  });

  test('an adapter option that resolves no factory is refused at setup', async (t) => {
    await assert.rejects(
      jobsApp(t, { jobs: { definitions, adapter: (async () => ({})) as never } }),
      jobsError('invalid_option'),
    );
    assert.equal(memoryJobs().reach, 'process');
  });

  test('the transport is built for the app, its environment and its queues', async (t) => {
    const shared = sharedTransport();
    t.after(() => shared.close());
    const app = await jobsApp(t, {
      jobs: {
        environment: 'staging',
        definitions,
        adapter: shared.option,
        queues: { mail: { concurrency: 2 } },
      },
    });
    await app.start();
    const [context] = shared.contexts;
    assert.match(context?.namespace ?? '', /^[A-Za-z0-9._-]+:staging$/);
    assert.deepEqual(
      context?.queues.map((queue) => [queue.name, queue.concurrency]),
      [
        ['default', 1],
        ['mail', 2],
      ],
    );
    assert.equal(context?.valkey, undefined);
  });

  test('environments of one app that share a mode get namespaces of their own', async (t) => {
    const namespaces: string[] = [];
    for (const name of ['staging', 'production']) {
      const shared = sharedTransport();
      t.after(() => shared.close());
      const app = await jobsApp(t, {
        roles: ['web'],
        env: { NODE_ENV: 'production', JSAILS_ENV: name },
        jobs: { definitions, adapter: shared.option },
      });
      await app.start();
      namespaces.push(shared.contexts[0]?.namespace ?? '');
    }
    const [staging, production] = namespaces;
    assert.match(staging ?? '', /:staging$/);
    assert.match(production ?? '', /:production$/);
    assert.equal(staging?.replace(/:staging$/, ''), production?.replace(/:production$/, ''));
  });

  test('a shared transport receives the Valkey connections VALKEY_URL names, unconnected', async (t) => {
    const shared = sharedTransport();
    t.after(() => shared.close());
    const app = await jobsApp(t, {
      // Nothing listens on port 1; building the adapter connects nothing.
      env: { VALKEY_URL: 'redis://127.0.0.1:1' },
      jobs: { definitions, adapter: shared.option },
    });
    await app.start();
    assert.match(shared.contexts[0]?.valkey?.prefix ?? '', /:test$/);
  });
});

describe('production without a transport', () => {
  test('an app with jobs fails to start, naming what to configure', async (t) => {
    const app = await jobsApp(t, {
      roles: ['worker'],
      env: { NODE_ENV: 'production' },
      jobs: { definitions: () => [recording('job', [])] },
    });
    await assert.rejects(app.start(), jobsError('transport_missing'));
  });

  test('an app without jobs starts every role, runs no unit and reconciles nothing', async (t) => {
    const app = await jobsApp(t, { roles: ['web'], env: { NODE_ENV: 'production' } });
    assert.deepEqual(app.units, []);
    await app.start();
    const host = app.services.get(jobsHostToken);
    assert.deepEqual(await host.reconcile({ by: 'test' }), {
      upserted: [],
      pruned: [],
      unchanged: [],
    });
    const worker = await jobsApp(t, { roles: ['worker'], env: { NODE_ENV: 'production' } });
    assert.deepEqual(worker.dedicatedUnits, []);
  });
});

describe('options', () => {
  test('the queues are checked when the plugin is configured', () => {
    for (const queues of [{ Bad: {} }, { mail: { concurrency: 0 } }, { mail: { other: 1 } }]) {
      assert.throws(() => jobs({ queues: queues as never }), { code: 'config.invalid_options' });
    }
    assert.doesNotThrow(() =>
      jobs({ queues: { mail: { concurrency: 3, retention: { failed: { age: '7d' } } } } }),
    );
  });

  test('the environment is a namespace part', () => {
    for (const environment of ['', 'a:b', 'a b']) {
      assert.throws(() => jobs({ environment }), { code: 'config.invalid_options' });
    }
  });

  test('an unknown option is refused', () => {
    assert.throws(() => jobs({ registry: {} } as never), { code: 'config.invalid_options' });
  });
});
