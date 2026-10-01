/** `dispatchAfterCommit`: the enqueue waits for the commit, and its failure is reported. */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { describe, test } from 'node:test';

import { z } from 'jsails/zod';

import { defineJob, dispatchAfterCommit } from '../../src/index.js';
import { createFakeJobs } from '../../src/testing/index.js';

const job = defineJob({ name: 'job', schema: z.string(), handle: () => undefined });

/** A transaction that keeps its hooks until it commits. */
function transaction() {
  const hooks: (() => Promise<void>)[] = [];
  return {
    tx: {
      afterCommit: (callback: () => Promise<void>) => {
        hooks.push(callback);
      },
    },
    commit: async () => {
      for (const hook of hooks.splice(0)) await hook();
    },
  };
}

describe('dispatchAfterCommit', () => {
  test('dispatches with its options once the transaction commits', async () => {
    const jobs = createFakeJobs();
    const { tx, commit } = transaction();
    dispatchAfterCommit(jobs, tx, job.with('x'), { key: 'k' });
    jobs.assertNothingDispatched();
    await commit();
    assert.equal(jobs.dispatched[0]?.key, 'k');
  });

  test('reports a failed enqueue and leaves the commit standing', async () => {
    const jobs = createFakeJobs({ definitions: [] });
    const { tx, commit } = transaction();
    const errors: unknown[] = [];
    dispatchAfterCommit(jobs, tx, job.with('x'), { onError: (error) => errors.push(error) });
    await commit();
    assert.equal((errors[0] as { readonly code?: unknown }).code, 'jobs.unknown_job');
  });

  test('warns of a failed enqueue by default, naming the job alone', async () => {
    const jobs = createFakeJobs({ definitions: [] });
    const { tx, commit } = transaction();
    dispatchAfterCommit(jobs, tx, job.with('secret'));
    const warned = once(process, 'warning') as Promise<[Error & { readonly code?: string }]>;
    await commit();
    const [warning] = await warned;
    assert.equal(warning.code, 'JSAILS_JOBS_AFTER_COMMIT');
    assert.match(warning.message, /job was not enqueued/);
    assert.doesNotMatch(warning.message, /secret/);
  });
});
