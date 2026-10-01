/**
 * Test support (`@jsails/jobs/testing`): `createFakeJobs()`, a dispatcher that
 * records what an app dispatches, and for transports the adapter conformance
 * suite every adapter, first-party or custom, is held to, with the cron
 * fire-time table a transport's own evaluator is checked against.
 */

export {
  createFakeJobs,
  type FakeJobs,
  type FakeJobsOptions,
  type PayloadMatch,
  type RecordedBatch,
  type RecordedCall,
  type RecordedChain,
  type RecordedDispatch,
} from './fake-jobs.js';
export {
  CRON_FIRE_CASES,
  DRAIN_DEADLINE_MS,
  conformancePlan,
  ExecutionLog,
  SCENARIO_GROUPS,
  runScenario,
  suiteName,
  testJobsAdapter,
  type DriverFactory,
  type DriverOptions,
  type Execution,
  type Harness,
  type JobEvent,
  type JobsHarnessDriver,
  type Scenario,
  type ScenarioBatchCallbacks,
  type ScenarioCall,
  type ScenarioDispatchOptions,
  type ScenarioGroup,
  type ScenarioJob,
  type ScenarioJobContext,
  type ScenarioMiddleware,
  type ScenarioSchedule,
  type StartWorkerOptions,
  type ConformanceGroup,
  type ConformanceTest,
  type CronFireCase,
  type TestJobsAdapterOptions,
  type WorkerHandle,
} from './conformance/index.js';
