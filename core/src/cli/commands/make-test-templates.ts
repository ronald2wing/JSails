/**
 * Companion test templates for the `make:*` generators. Each code generator
 * also writes a `node:test` file under `test/<kind>/`; content entries have no
 * test. A page's or a view's test imports the `.jsails` component by its
 * component path, which a single file and a component folder share, and the
 * test build compiles it. It calls the component with its props and renders
 * what it returns, as the page renderer does, so the test type-checks
 * against the compiled component's declared return (any child, not only an
 * element).
 */

import {
  camelCase,
  kebabCase,
  pascalCase,
  titleCase,
  type MakeCommandType,
} from '../../compiler/conventions.js';
import { JOBS_PACKAGE } from './make-templates.js';

/** Companion test directories for code generators. Content has no test. */
const GENERATOR_TEST_DIRS: Readonly<Partial<Record<MakeCommandType, string>>> = {
  page: 'test/pages',
  view: 'test/ui',
  api: 'test/api',
  job: 'test/jobs',
  model: 'test/models',
  command: 'test/commands',
  'server-component': 'test/components',
  serializer: 'test/serializers',
  middleware: 'test/middleware',
};

/** Render the companion test body for a generated artifact, or undefined. */
export function renderTestTemplate(type: MakeCommandType, name: string): string | undefined {
  const pascal = pascalCase(name);
  const camel = camelCase(name);
  const kebab = kebabCase(name);

  switch (type) {
    case 'page': {
      const title = titleCase(name);
      return `/**
 * ${title} page test.
 *
 * Calls the page's \`load\` and renders what the page returns for its result
 * (a \`pages/layout\` that wraps the page is not rendered). This is a
 * server-only unit test: no HTTP server, browser, or database is involved.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { renderToString } from 'jsails/render-to-string';
import { createTestRequestContext } from 'jsails/testing';

import ${pascal}Page, { load } from '../../pages/${kebab}.jsails';

test('${kebab} page renders its heading', () => {
  const context = createTestRequestContext({ url: 'http://localhost/${kebab}' });
  const html = renderToString(${pascal}Page(load(context)));
  assert.match(html, /<h1[^>]*>${title}<\\/h1>/);
});
`;
    }
    case 'view': {
      const title = titleCase(name);
      return `/**
 * ${title} view test.
 *
 * Renders the view with its props and content. No HTTP server, browser, or
 * database is involved.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { renderToString } from 'jsails/render-to-string';

import ${pascal} from '../../ui/${kebab}.jsails';

test('${kebab} view renders its title and content', () => {
  const html = renderToString(${pascal}({ title: '${title}', children: 'Content' }));
  assert.match(html, /<h2[^>]*>${title}<\\/h2>/);
  assert.match(html, /Content/);
});
`;
    }
    case 'api':
      return `/**
 * ${pascal} API route test.
 *
 * Calls the route handler directly with a real request context. Authorization
 * is a pipeline concern and is not exercised here; add an app-level authorize
 * callback before exposing the route.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTestRequestContext } from 'jsails/testing';

import { GET } from '../../api/${kebab}.js';

test('GET /api/${kebab} returns a JSON success body', async () => {
  const context = createTestRequestContext({ url: 'http://localhost/api/${kebab}' });
  const response = GET(context.request, context);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
});
`;
    case 'job':
      return `/**
 * ${pascal} job test.
 *
 * Dispatches the job on a recording dispatcher (\`createFakeJobs\` from
 * \`@jsails/jobs/testing\`), which checks the payload as the app does. Extend
 * this with a handler test once \`handle\` has observable behavior.
 */
import { test } from 'node:test';

import { createFakeJobs } from '${JOBS_PACKAGE}/testing';

import ${camel}Job from '../../jobs/${kebab}.job.js';

test('${kebab} accepts its payload', async () => {
  const jobs = createFakeJobs();
  await jobs.dispatch(${camel}Job.with({}));
  jobs.assertDispatched(${camel}Job);
});
`;
    case 'model':
      return `/**
 * ${pascal} model test.
 *
 * A construction smoke test: it proves the class is importable and carries the
 * declared fields. Use createTestDataSource (@jsails/database/testing) to test
 * what the model reads and writes.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ${pascal} } from '../../models/${kebab}.js';

test('${pascal} carries its declared fields', () => {
  const record = new ${pascal}();
  record.name = 'example';
  assert.equal(record.name, 'example');
});
`;
    case 'command':
      return `/**
 * ${pascal} command test.
 *
 * Runs the command in-process through \`runCommand\` from \`jsails/testing\`,
 * which parses its argv as the CLI does, and asserts its output. No process,
 * terminal, or config file is involved; the test states the environment.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { runCommand } from 'jsails/testing';

import ${camel}Command from '../../commands/${kebab}.js';

test('${kebab} command runs and writes its summary', async () => {
  const run = await runCommand(${camel}Command, {
    name: '${kebab}',
    env: { JSAILS_ENV: 'test', NODE_ENV: 'test' },
  });
  assert.equal(run.code, 0);
  assert.deepEqual(run.stdout, ['${kebab} command']);
});
`;
    case 'server-component':
      return `/**
 * ${pascal} server-component test.
 *
 * Drives the real server-component runtime through \`jsails/testing\`: render,
 * one writable edit, and the \`save\` action. No Hono app or browser is involved.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createComponentTestHarness } from 'jsails/testing';

import { ${camel} } from '../../components/${kebab}.js';

test('${kebab} renders and saves a title', async (t) => {
  const harness = createComponentTestHarness({
    components: { '${kebab}': ${camel} },
    lifecycle: t,
  });
  const rendered = await harness.render('${kebab}');
  assert.match(rendered.html, /0 saved/);

  const result = await harness.update(
    rendered.snapshot,
    { title: 'First' },
    { action: { name: 'save' } },
  );
  assert.equal(result.status, 200);
  assert.match(result.html ?? '', /1 saved/);
});
`;
    case 'serializer':
      return `/**
 * ${pascal} serializer test.
 *
 * Exercises the read and write directions without a route or database.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ${camel}Serializer } from '../../serializers/${kebab}.js';

test('${camel} serializer reads a valid record', () => {
  assert.deepEqual(${camel}Serializer.toRepresentation({ name: 'Ada' }), { name: 'Ada' });
});

test('${camel} serializer rejects an empty name', () => {
  assert.throws(() => ${camel}Serializer.validate({ name: '' }));
});
`;
    case 'middleware':
      return `/**
 * ${pascal} middleware test.
 *
 * A contract smoke test: the module must export a middleware function. Add a
 * request-chain test when the middleware gains behavior worth asserting.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ${camel} } from '../../middleware/${kebab}.js';

test('${kebab} exports a middleware function', () => {
  assert.equal(typeof ${camel}, 'function');
});
`;
    case 'content':
      return undefined;
  }
}

/** Resolve the companion test path for a generated artifact. */
export function testPathFor(type: MakeCommandType, kebab: string): string | undefined {
  const dir = GENERATOR_TEST_DIRS[type];
  return dir === undefined ? undefined : `${dir}/${kebab}.test.ts`;
}
