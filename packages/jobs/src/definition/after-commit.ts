/**
 * `dispatchAfterCommit`: enqueue a job once the transaction that made it
 * worth running has committed, and never when it rolled back.
 *
 * The commit and the enqueue are two systems, so the enqueue can still fail
 * (or the process die) after the commit. That must not turn a committed
 * transaction into a failed one: the failure is reported, value-free, and the
 * caller sees the commit succeed. What makes the job certain is a schedule
 * that sweeps the rows still waiting (`webhook.sweep`, `blog.publish-due`),
 * with the dispatch as the fast path.
 */

import type { DispatchOptions } from '../contract/index.js';
import type { JobCall } from './define-job.js';
import type { Jobs } from './jobs-service.js';

/**
 * The part of a transaction (`Tx` of `@jsails/database`) the dispatch hooks into.
 *
 * @public
 */
export interface CommitHooks {
  afterCommit(callback: () => Promise<void>): void;
}

/**
 * Options of {@link dispatchAfterCommit}: the dispatch's own, and where a failure goes.
 *
 * @public
 */
export interface AfterCommitOptions extends DispatchOptions {
  /** Receives a failed enqueue. Defaults to a process warning, `JSAILS_JOBS_AFTER_COMMIT`. */
  readonly onError?: (error: unknown) => void;
}

/** Report a failed enqueue as a process warning that names the job alone. */
function warn(job: string): void {
  process.emitWarning(`job ${job} was not enqueued after its transaction committed`, {
    code: 'JSAILS_JOBS_AFTER_COMMIT',
  });
}

/**
 * Dispatch `call` on `jobs` once `tx` commits. A nested transaction's dispatch
 * waits for the outermost commit, and a rollback drops it.
 *
 * @public
 */
export function dispatchAfterCommit(
  jobs: Pick<Jobs, 'dispatch'>,
  tx: CommitHooks,
  call: JobCall,
  options: AfterCommitOptions = {},
): void {
  const { onError, ...dispatch } = options;
  tx.afterCommit(async () => {
    try {
      await jobs.dispatch(call, dispatch);
    } catch (error) {
      if (onError === undefined) warn(call.definition.name);
      else onError(error);
    }
  });
}
