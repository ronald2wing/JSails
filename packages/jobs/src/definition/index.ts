/**
 * Job definitions and dispatch: `defineJob` and its inert typed `JobCall`,
 * `defineCommandJob`, the job catalog that checks definitions against the
 * declared queues, and the `Jobs` service with its producer.
 *
 * `jobSpec` (the private half of a definition) is exported here for the
 * package's own runtime and is deliberately absent from the package barrel.
 */

export { dispatchAfterCommit, type AfterCommitOptions, type CommitHooks } from './after-commit.js';
export { createJobCatalog, type JobCatalog } from './catalog.js';
export {
  commandJobPayload,
  defineCommandJob,
  type CommandJobOptions,
  type CommandJobTarget,
} from './command-job.js';
export {
  defineJob,
  isJobDefinition,
  jobSpec,
  type JobCall,
  type JobContext,
  type JobDefinition,
  type JobDefinitionInput,
  type JobErrorHandler,
  type JobFlowPosition,
  type JobHandler,
  type JobMeta,
  type JobMiddleware,
  type JobSpec,
} from './define-job.js';
export { inJobScope, overlapOf, type JobScope, type JobScopes } from './job-scope.js';
export {
  createProducer,
  type BatchHandle,
  type BatchOptions,
  type ChainHandle,
  type ChainOptions,
  type JobProducer,
  type Jobs,
  type ProducerOptions,
} from './jobs-service.js';
