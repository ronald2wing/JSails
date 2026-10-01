/**
 * One bench measurement in its own process: the collectors are installed
 * before anything of the framework loads, then one scenario (and, for a
 * request scenario, one driver) is measured and the result written as JSON.
 * A fresh process per measurement keeps module caches and warm state from one
 * scenario out of the next.
 *
 * Usage: node run.mjs <out.json> <job.json>
 *   job: { root, file, name, driver?, warmup?, samples? }
 *
 * A request scenario with `prepare` builds its request from the opened app
 * (a component update needs the snapshot a page render signs): `prepare`
 * receives `{ fetch(description) }`, outside every measurement, and returns
 * the request description the drivers send. A request scenario with
 * `requestFacts` reports exact facts of that request itself (its size beyond
 * its credential, say): `requestFacts(request)` returns `{ name: number }`,
 * recorded and gated beside the exact counters. A stage scenario's
 * `prepare({ load })` returns the `step()` to measure, `load` importing a
 * module of the built framework by its path under `core/dist/src`.
 *
 * An operation scenario measures a function instead of a request: `open(root)`
 * returns `{ run }`, and each `run()` answers whether the operation did what
 * the scenario means. Its exact counters are measured, then the collectors
 * are removed (they slow every promise) and its time is, against the
 * scenario's `ceilings` (`{ usPerOp }`).
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { installCollectors } from './collectors/index.mjs';
import { withoutLoaderFs } from './loader-fs.mjs';

const [outFile, jobFile] = process.argv.slice(2);
// Wrapped right after installation, before the framework loads.
const collectors = withoutLoaderFs(installCollectors());
const job = JSON.parse(readFileSync(jobFile, 'utf8'));

const { scenarios } = await import(pathToFileURL(job.file).href);
const scenario = scenarios.find((candidate) => candidate.name === job.name);
if (scenario === undefined) throw new Error(`no scenario ${job.name} in ${job.file}`);

const { createProject, fetchDriver, listenerDriver, openApp, requestFor } =
  await import('./app.mjs');
const { measureBanded, measureExact, measureOnce, measureOperation, measureStage } =
  await import('./harness.mjs');

const dir = createProject(job.root, scenario.files ?? {});
let result;
try {
  if (scenario.kind === 'request') {
    const app = await openApp(job.root, dir);
    const request =
      scenario.prepare === undefined
        ? scenario.request
        : await scenario.prepare({ fetch: (description) => app.fetch(requestFor(description)) });
    const driver =
      job.driver === 'listener'
        ? await listenerDriver(app, request, collectors)
        : fetchDriver(app, request);
    try {
      const options = { expectStatus: scenario.expectStatus };
      const exact =
        job.exact === false ? undefined : await measureExact(collectors, driver.send, options);
      const { banded, timing } = await measureBanded(collectors, driver.send, {
        ...options,
        ...(job.warmup === undefined ? {} : { warmup: job.warmup }),
        ...(job.samples === undefined ? {} : { samples: job.samples }),
      });
      const facts = scenario.requestFacts === undefined ? {} : scenario.requestFacts(request);
      result = { exact: exact === undefined ? undefined : { ...exact, ...facts }, banded, timing };
    } finally {
      await driver.close();
    }
  } else if (scenario.kind === 'assembly') {
    let app;
    let driver;
    const assembly = await measureOnce(collectors, async () => {
      app = await openApp(job.root, dir);
      driver = await listenerDriver(app, scenario.request, collectors);
    });
    try {
      const first = await measureOnce(collectors, async () => {
        const response = await driver.send();
        if (response.status !== scenario.expectStatus) {
          throw new Error(`the first request answered ${response.status}`);
        }
        return response.bytes;
      });
      result = {
        exact: Object.fromEntries([
          ...['fs', 'modules'].map((name) => [`assembly.${name}`, assembly.counts[name]]),
          ...['fs', 'modules', 'zlib', 'hashes'].map((name) => [
            `firstRequest.${name}`,
            first.counts[name],
          ]),
        ]),
        timing: { assemblyMs: assembly.ms, firstRequestMs: first.ms },
      };
    } finally {
      await driver.close();
    }
  } else if (scenario.kind === 'stage') {
    const load = (path) => import(pathToFileURL(join(job.root, 'core', 'dist', 'src', path)).href);
    const step = await scenario.prepare({ load });
    const { calls, targetUs } = scenario;
    const send = async () => {
      await step();
      return { status: 0, bytes: 0 };
    };
    const exact =
      job.exact === false ? undefined : await measureExact(collectors, send, { expectStatus: 0 });
    const measured = await measureStage(collectors, step, { calls });
    result = { exact, ...measured, per: `${calls} calls`, targetUs };
  } else if (scenario.kind === 'operation') {
    const { run } = await scenario.open(job.root);
    const send = async () => ({ status: (await run()) ? 200 : 500, bytes: 0 });
    const exact =
      job.exact === false ? undefined : await measureExact(collectors, send, { expectStatus: 200 });
    collectors.uninstall();
    const timed = { usPerOp: await measureOperation(run) };
    result = { exact, timed, ceilings: scenario.ceilings, timing: timed };
  } else {
    throw new Error(`run.mjs does not measure ${scenario.kind} scenarios`);
  }
} finally {
  collectors.uninstall();
  rmSync(dir, { recursive: true, force: true });
}
// The child's own CPU time is the bench's cost, independent of how loaded the
// machine is (`costOf` in index.mjs).
const usage = process.resourceUsage();
const cpuMs = Math.round((usage.userCPUTime + usage.systemCPUTime) / 1000);
writeFileSync(outFile, JSON.stringify({ ...result, cpuMs }));
