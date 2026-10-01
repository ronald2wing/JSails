/** Tests for `createStarterFiles` and the starter presets: generated file sets, guide text, and template lint coverage. */

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';

import {
  createStarterFiles,
  resolveStarterFeatures,
  resolveStarterPreset,
  STARTER_FEATURES,
  STARTER_PRESETS,
  StarterError,
  type StarterOptions,
} from '../../src/app/starter/index.js';
import { FIRST_PARTY_PACKAGE_RANGE } from '../../src/app/starter/presets.js';
import { SUMMARY_CACHE } from '../../src/cli/command-lookup.js';
import { SECRETS_FILE_ENV } from '../../src/environment/names.js';
import { renderAppDockerfile, renderAppDockerignore } from '../../src/app/dockerfile.js';
import { extractModels } from '../../src/compiler/model-extract.js';
import { satisfiesRange } from '../../src/plugins/manifest/index.js';

/** Package root, resolved from the compiled test module (not the cwd). */
const PACKAGE_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const REPO_ROOT = join(PACKAGE_ROOT, '..');

/** The framework's own version, for the default-dependency assertion. */
const FRAMEWORK_VERSION = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'))
  .version as string;

/** Whether any source module under `srcDir` imports `jsails/internal` or `jsails/build`. */
function importsLockstepSubpath(srcDir: string): boolean {
  if (!existsSync(srcDir)) return false;
  return readdirSync(srcDir, { withFileTypes: true, recursive: true }).some(
    (entry) =>
      entry.isFile() &&
      /\.tsx?$/.test(entry.name) &&
      /from 'jsails\/(?:build|internal(?:\/[^']*)?)'/.test(
        readFileSync(join(entry.parentPath, entry.name), 'utf8'),
      ),
  );
}

/**
 * Every key the server-rendered web starter (`admin`/`blog`) must produce,
 * order-independent: base pages + components + tests, plus the auth and
 * CLI-command files and the generated production `Dockerfile` and
 * `.dockerignore` (55 files, `AGENTS.md` included). The `admin` and `blog`
 * shapes differ only in the app config; `blog` adds the post page plus the
 * theme helper (58 files), and `saas` adds the tenant-owned example model
 * (56 files).
 */
const EXPECTED_KEYS = [
  '.dockerignore',
  '.env.auth.example',
  '.gitignore',
  'AGENTS.md',
  'Dockerfile',
  'api/me.ts',
  'app/application-auth.ts',
  'app/application-client.ts',
  'app/application-command.ts',
  'app/application-component.ts',
  'app/application-plugin.ts',
  'app/application-resource.ts',
  'app/application-testing.ts',
  'auth/README.md',
  'client/main.tsx',
  'commands/login.ts',
  'commands/logout.ts',
  'commands/whoami.ts',
  'components/load-more-feed.tsx',
  'components/task-list.tsx',
  'jamal.config.ts',
  'jsails.app.js',
  'jsails.database.js',
  'package.json',
  'pages/about.tsx',
  'pages/dashboard.tsx',
  'pages/device.tsx',
  'pages/index.tsx',
  'pages/live.tsx',
  'pages/load-more.tsx',
  'pages/login.tsx',
  'pages/register.tsx',
  'pages/tasks.tsx',
  'playwright.config.ts',
  'scripts/auth-migrate.mjs',
  'scripts/create-user.mjs',
  'scripts/db-push.mjs',
  'scripts/run-tests.mjs',
  'test/app.test.ts',
  'test/auth.test.ts',
  'test/browser/auth.spec.ts',
  'test/browser/fixtures.ts',
  'test/browser/home.spec.ts',
  'tsconfig.client.json',
  'tsconfig.config.json',
  'tsconfig.json',
  'ui/class-names.ts',
  'ui/dialog.tsx',
  'ui/field.tsx',
  'ui/counter.tsx',
  'ui/layout.tsx',
  'ui/live-posts.tsx',
  'ui/register-form.tsx',
  'ui/styles.css',
  'ui/task-notes.ts',
  'vite.config.ts',
];

/**
 * Every key `createStarterFiles({ cli: true })` must produce, order-independent.
 * The CLI-only shape is a separate Laravel-Zero-style project with no web
 * surface: project metadata, the TypeScript project, the `defineCommand` shim,
 * two sample commands, a real app config (`jsails.app.js`) declaring an
 * extension seam, and the generated `AGENTS.md` (8 files).
 */
const EXPECTED_CLI_KEYS = [
  '.gitignore',
  'AGENTS.md',
  'app/application-command.ts',
  'commands/about.ts',
  'commands/hello.ts',
  'jsails.app.js',
  'package.json',
  'tsconfig.json',
];

/**
 * Every key the default `starter` shape must produce, order-independent. It is
 * a separate project with a typed Markdown blog built on `jsails/content`,
 * `.jsails` pages, views and an island, and Vite, but no auth, API, server
 * components, or Jamal: project metadata, the server and client TypeScript
 * projects, the client shim, the browser entry, the document shell
 * (`pages/layout.jsails`), the views under `ui/`, the `load-more` island, the
 * autoloaded content config (`server/content.ts`) and browser-safe shared
 * modules (`shared/`), Markdown content, blog, tag, and category pages, a
 * post-build feed script, a real app config (`jsails.app.js` with
 * `plugins.use: []`), and the generated `AGENTS.md` (37 files).
 */
const EXPECTED_STARTER_KEYS = [
  '.gitignore',
  'AGENTS.md',
  'app/application-client.ts',
  'client/main.ts',
  'content/about/about.md',
  'content/posts/islands-without-the-framework-tax.md',
  'content/posts/static-sites-with-typed-content.md',
  'content/posts/why-we-built-jsails.md',
  'islands/load-more.jsails',
  'jsails.app.js',
  'package.json',
  'pages/about.jsails',
  'pages/blog/[slug].jsails',
  'pages/blog/index.jsails',
  'pages/categories/[term].jsails',
  'pages/categories/index.jsails',
  'pages/index.jsails',
  'pages/layout.jsails',
  'pages/load-more.jsails',
  'pages/tags/[term].jsails',
  'pages/tags/index.jsails',
  'scripts/generate-feeds.mjs',
  'server/content.ts',
  'shared/format-date.ts',
  'shared/load-more-seed.ts',
  'shared/site.ts',
  'tsconfig.client.json',
  'tsconfig.config.json',
  'tsconfig.json',
  'ui/page-header.jsails',
  'ui/post-card.jsails',
  'ui/post-not-found.jsails',
  'ui/prose.jsails',
  'ui/styles.css',
  'ui/tag-badge.jsails',
  'ui/toc.jsails',
  'vite.config.ts',
];

/** Read a generated file, failing the test if the key is absent. */
function file(files: Readonly<Record<string, string>>, key: string): string {
  const value = files[key];
  assert.ok(typeof value === 'string', `expected generated file "${key}"`);
  return value;
}

describe('createStarterFiles', () => {
  it('returns exactly the expected 56-file web starter set', async () => {
    const { files } = await createStarterFiles({ admin: true });
    assert.deepStrictEqual(Object.keys(files).sort(), [...EXPECTED_KEYS].sort());
    assert.equal(Object.keys(files).length, 56);
  });

  it('defaults to the 37-file starter shape', async () => {
    const { files } = await createStarterFiles();
    assert.deepStrictEqual(Object.keys(files).sort(), [...EXPECTED_STARTER_KEYS].sort());
    assert.equal(Object.keys(files).length, 37);
    assert.match(file(files, 'jsails.app.js'), /use: \[\]/);
    assert.match(file(files, 'AGENTS.md'), /# JSails Starter/);
  });

  it('emits a valid, rewritten package.json with the default name and version', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const pkgText = file(files, 'package.json');
    assert.doesNotMatch(pkgText, /__JSAILS_DEPENDENCY__/);

    const pkg = JSON.parse(pkgText) as {
      name: string;
      dependencies: Record<string, string>;
    };
    assert.equal(pkg.name, 'jsails-app');
    assert.equal(pkg.dependencies['jsails'], FRAMEWORK_VERSION);
  });

  it('ships zod as a runtime dependency (task component imports it) and no direct Turbo', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const pkg = JSON.parse(file(files, 'package.json')) as {
      dependencies: Record<string, string>;
    };
    // `components/task-list.tsx` imports zod for its state/action schemas.
    assert.equal(pkg.dependencies['zod'], '^4.6.7');
    // Turbo is a framework client dependency, never a direct starter dependency.
    assert.equal(pkg.dependencies['@hotwired/turbo'], undefined);
  });

  it('installs @jsails/jamal as a runtime dependency of the server presets only', async () => {
    // A deploy runs from a production install, so Jamal must survive `--omit=dev`.
    for (const options of [{ admin: true }, { saas: true }, { blog: true }]) {
      const pkg = JSON.parse(file((await createStarterFiles(options)).files, 'package.json')) as {
        dependencies: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      assert.equal(pkg.dependencies['@jsails/jamal'], FIRST_PARTY_PACKAGE_RANGE);
      assert.equal(pkg.devDependencies?.['@jsails/jamal'], undefined);
    }
    for (const options of [{ starter: true }, { cli: true }]) {
      const pkg = JSON.parse(file((await createStarterFiles(options)).files, 'package.json')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      assert.equal(pkg.dependencies?.['@jsails/jamal'], undefined);
      assert.equal(pkg.devDependencies?.['@jsails/jamal'], undefined);
    }
  });

  it('wires the jobs plugin, with its Valkey transport, in the server presets only', async () => {
    for (const options of [{ admin: true }, { saas: true }, { blog: true }]) {
      const { files } = await createStarterFiles(options);
      const pkg = JSON.parse(file(files, 'package.json')) as {
        dependencies: Record<string, string>;
      };
      assert.equal(pkg.dependencies['@jsails/jobs'], FIRST_PARTY_PACKAGE_RANGE);
      assert.equal(pkg.dependencies['bullmq'], '^6.7.12');
      assert.match(file(files, 'jsails.app.js'), /^ {6}\['@jsails\/jobs', \{ queues: /m);
    }
    for (const options of [{ starter: true }, { cli: true }]) {
      const { files } = await createStarterFiles(options);
      const pkg = JSON.parse(file(files, 'package.json')) as {
        dependencies?: Record<string, string>;
      };
      assert.equal(pkg.dependencies?.['@jsails/jobs'], undefined);
      assert.equal(pkg.dependencies?.['bullmq'], undefined);
    }
  });

  it('types the jamal config through defineJamal from @jsails/jamal', async () => {
    const jamal = file((await createStarterFiles({ admin: true })).files, 'jamal.config.ts');
    assert.match(jamal, /^import \{ defineJamal, secret \} from '@jsails\/jamal';$/m);
    assert.match(jamal, /^export default defineJamal\(\{$/m);
    assert.doesNotMatch(jamal, /from 'jsails/);
  });

  it('says the secret channel reaches the release as its mounted secrets file', async () => {
    // jamal gives an app container no env file: its secrets are the release's
    // JSON secrets file, mounted read-only and named by JSAILS_SECRETS_FILE.
    for (const options of [{ admin: true }, { saas: true }] as const) {
      const jamal = file((await createStarterFiles(options)).files, 'jamal.config.ts');
      const comments = jamal
        .split('\n')
        .filter((line) => line.trimStart().startsWith('//'))
        .map((line) => line.trimStart().replace(/^\/\/ ?/, ''))
        .join(' ');
      assert.match(comments, /releases\/<container>\/secrets\/secrets\.json/);
      assert.match(comments, /read-only at \/run\/jsails\/secrets/);
      assert.ok(comments.includes(SECRETS_FILE_ENV));
      assert.doesNotMatch(comments, /host env file|address the env file/);
    }
  });

  it('names the Jamal service and image after the app, one per app', async () => {
    const serviceOf = async (options: StarterOptions): Promise<[string, string]> => {
      const jamal = file((await createStarterFiles(options)).files, 'jamal.config.ts');
      const service = /^ {2}service: '([^']*)',$/m.exec(jamal)?.[1];
      const image = /^ {2}image: '([^']*)',$/m.exec(jamal)?.[1];
      assert.ok(service !== undefined && image !== undefined, 'one service and one image line');
      assert.doesNotMatch(jamal, /__JSAILS_/);
      return [service, image];
    };
    assert.deepEqual(await serviceOf({ admin: true }), ['jsails-app', 'jsails-app']);
    assert.deepEqual(await serviceOf({ admin: true, name: 'shop' }), ['shop', 'shop']);
    assert.deepEqual(await serviceOf({ saas: true, name: 'billing' }), ['billing', 'billing']);
    assert.deepEqual(await serviceOf({ blog: true, name: '@acme/my.shop_app' }), [
      'acme-my-shop-app',
      'acme-my-shop-app',
    ]);
    // A slug of up to 63 characters is kept whole.
    const [fits] = await serviceOf({ admin: true, name: `${'a'.repeat(61)}-b` });
    assert.equal(fits, `${'a'.repeat(61)}-b`);
    // A longer one is cut to 63 characters ending in a digest of the whole
    // name, so names that differ only past the cut still get two projects.
    const [longB] = await serviceOf({ admin: true, name: `${'a'.repeat(62)}-b` });
    const [longC] = await serviceOf({ admin: true, name: `${'a'.repeat(62)}-c` });
    assert.match(longB, /^a{54}-[0-9a-f]{8}$/);
    assert.match(longC, /^a{54}-[0-9a-f]{8}$/);
    assert.notEqual(longB, longC);
    assert.equal((await serviceOf({ admin: true, name: `${'a'.repeat(62)}-b` }))[0], longB);
    const dockerProjectName = /^[a-z0-9][a-z0-9_-]{0,62}$/;
    for (const name of ['x', '9lives', 'a--b', `${'z'.repeat(100)}`, '@s/x']) {
      const [service] = await serviceOf({ admin: true, name });
      assert.match(service, dockerProjectName, name);
    }
  });

  it('never ships a direct SQLite or Better Auth dependency (auth lives in the framework)', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const pkg = JSON.parse(file(files, 'package.json')) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
      scripts: Record<string, string>;
    };
    // Better Auth + Kysely + mysql2 ship inside the framework's `auth` plugin,
    // never as direct starter dependencies.
    assert.equal(pkg.dependencies['better-auth'], undefined);
    assert.equal(pkg.dependencies['kysely'], undefined);
    assert.equal(pkg.dependencies['mysql2'], undefined);
    assert.equal(pkg.dependencies['better-sqlite3'], undefined);
    assert.equal(pkg.devDependencies['@types/better-sqlite3'], undefined);
    assert.equal(
      pkg.scripts['auth:migrate'],
      'node --env-file-if-exists=.env --env-file-if-exists=.env.local scripts/auth-migrate.mjs',
    );
    assert.equal(
      pkg.scripts['user:create'],
      'node --env-file-if-exists=.env --env-file-if-exists=.env.local scripts/create-user.mjs',
    );
    assert.equal(pkg.scripts['db:push'], 'node scripts/db-push.mjs');
  });

  it('overrides the name and jsails dependency', async () => {
    const { files } = await createStarterFiles({
      name: 'my-counter',
      jsailsDependency: 'file:../jsails',
    });
    const pkg = JSON.parse(file(files, 'package.json')) as {
      name: string;
      dependencies: Record<string, string>;
    };
    assert.equal(pkg.name, 'my-counter');
    assert.equal(pkg.dependencies['jsails'], 'file:../jsails');
  });

  it('merges packageDependencies over the admin variant defaults', async () => {
    const { files } = await createStarterFiles({
      admin: true,
      packageDependencies: {
        '@jsails/admin': 'file:/tmp/jsails-admin-1.0.0.tgz',
        '@jsails/auth': 'file:/tmp/jsails-auth-1.0.0.tgz',
      },
    });
    const pkg = JSON.parse(file(files, 'package.json')) as {
      dependencies: Record<string, string>;
    };
    // Overridden specs replace the default ^1.0.0.
    assert.equal(pkg.dependencies['@jsails/admin'], 'file:/tmp/jsails-admin-1.0.0.tgz');
    assert.equal(pkg.dependencies['@jsails/auth'], 'file:/tmp/jsails-auth-1.0.0.tgz');
    // Non-overridden defaults stay at ^1.0.0.
    assert.equal(pkg.dependencies['@jsails/mail'], '^1.0.0');
    assert.equal(pkg.dependencies['@jsails/filesystem'], '^1.0.0');
    // No preset depends on the plugin manager: every preset is locked.
    assert.equal(pkg.dependencies['@jsails/admin-plugin-manager'], undefined);
  });

  it('merges packageDependencies over the blog variant defaults', async () => {
    const { files } = await createStarterFiles({
      blog: true,
      packageDependencies: {
        '@jsails/blog': 'file:/tmp/jsails-blog-1.0.0.tgz',
        '@jsails/editor': 'file:/tmp/jsails-editor-1.0.0.tgz',
        '@jsails/media': 'file:/tmp/jsails-media-1.0.0.tgz',
      },
    });
    const pkg = JSON.parse(file(files, 'package.json')) as {
      dependencies: Record<string, string>;
    };
    assert.equal(pkg.dependencies['@jsails/blog'], 'file:/tmp/jsails-blog-1.0.0.tgz');
    assert.equal(pkg.dependencies['@jsails/editor'], 'file:/tmp/jsails-editor-1.0.0.tgz');
    assert.equal(pkg.dependencies['@jsails/media'], 'file:/tmp/jsails-media-1.0.0.tgz');
    // Admin defaults are inherited and untouched.
    assert.equal(pkg.dependencies['@jsails/admin'], '^1.0.0');
  });

  it('accepts an npm semver range as a packageDependency spec', async () => {
    const { files } = await createStarterFiles({
      admin: true,
      packageDependencies: { '@jsails/mail': '^1.2.0' },
    });
    const pkg = JSON.parse(file(files, 'package.json')) as {
      dependencies: Record<string, string>;
    };
    assert.equal(pkg.dependencies['@jsails/mail'], '^1.2.0');
  });

  it('rejects malformed packageDependencies value-free', async () => {
    await assert.rejects(
      createStarterFiles({ admin: true, packageDependencies: 42 as unknown as never }),
      StarterError,
    );
    await assert.rejects(
      createStarterFiles({
        admin: true,
        packageDependencies: { 'Not A Name': 'file:../x' },
      }),
      /valid npm package names/,
    );
    await assert.rejects(
      createStarterFiles({ admin: true, packageDependencies: { '@jsails/mail': '' } }),
      StarterError,
    );
    await assert.rejects(
      createStarterFiles({ admin: true, packageDependencies: { '@jsails/mail': 'file:' } }),
      StarterError,
    );
    await assert.rejects(
      createStarterFiles({ admin: true, packageDependencies: { '@jsails/mail': 'not@a@range' } }),
      StarterError,
    );
  });

  it('wires human-first scripts with no recursive build loop', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const pkg = JSON.parse(file(files, 'package.json')) as {
      scripts: Record<string, string>;
    };
    assert.equal(pkg.scripts['dev'], 'jsails dev');
    assert.equal(pkg.scripts['prepare'], 'jsails sync');
    assert.equal(pkg.scripts['build'], 'jsails build');
    assert.equal(pkg.scripts['typecheck'], 'jsails typecheck');
    assert.equal(pkg.scripts['check'], 'npm run build && npm run typecheck');
    assert.equal(pkg.scripts['test'], 'jsails build --test && node scripts/run-tests.mjs');
    assert.equal(
      pkg.scripts['test:report'],
      'npm test -- --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=test-results/junit.xml',
    );
    assert.equal(pkg.scripts['test:browser'], 'npm run build && playwright test');
    assert.equal(pkg.scripts['serve'], 'jsails serve --config jsails.app.js');
    assert.equal(pkg.scripts['export'], 'npm run build');
    assert.equal(
      pkg.scripts['auth:migrate'],
      'node --env-file-if-exists=.env --env-file-if-exists=.env.local scripts/auth-migrate.mjs',
    );
    assert.equal(
      pkg.scripts['user:create'],
      'node --env-file-if-exists=.env --env-file-if-exists=.env.local scripts/create-user.mjs',
    );
    assert.equal(pkg.scripts['db:push'], 'node scripts/db-push.mjs');

    // check -> build and export -> build; build never re-enters check/export.
    assert.doesNotMatch(pkg.scripts['build'], /npm run (build|check|export)/);
    assert.doesNotMatch(pkg.scripts['typecheck'], /npm run (build|check|export)/);
    assert.doesNotMatch(pkg.scripts['check'], /npm run check/);
    assert.doesNotMatch(pkg.scripts['export'], /npm run export/);
    // The default test path is server-only: no Vite build, no browser.
    assert.doesNotMatch(pkg.scripts['test'], /vite|playwright|test:browser/);
  });

  it('ships the Playwright browser wiring: files, devDependency, script, and privacy guards', async () => {
    const { files } = await createStarterFiles({ admin: true });

    // The three browser-test files are emitted with their `.template` suffix stripped.
    for (const key of [
      'playwright.config.ts',
      'test/browser/fixtures.ts',
      'test/browser/home.spec.ts',
      'test/browser/auth.spec.ts',
    ]) {
      assert.ok(file(files, key).length > 0, `${key} must be a non-empty generated file`);
    }

    const pkg = JSON.parse(file(files, 'package.json')) as {
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    assert.equal(pkg.scripts['test:browser'], 'npm run build && playwright test');
    assert.equal(pkg.devDependencies['@playwright/test'], '^1.65.2');
    // Browser tooling is dev-only: it never leaks into runtime dependencies.
    assert.equal(pkg.dependencies['@playwright/test'], undefined);

    const gitignore = file(files, '.gitignore');
    assert.ok(gitignore.includes('test-results/'), '.gitignore must ignore test-results/');
    assert.ok(
      gitignore.includes('playwright-report/'),
      '.gitignore must ignore playwright-report/',
    );
  });

  it('documents the problem document a denied or failed API request gets', async () => {
    const { files } = await createStarterFiles({ admin: true });
    for (const [name, content] of Object.entries(files)) {
      assert.doesNotMatch(content, /\{ error: \{ code/, `${name} documents a removed envelope`);
      assert.doesNotMatch(content, /422 `\{ error \}`/, `${name} documents a removed envelope`);
    }
    assert.match(file(files, 'api/me.ts'), /request\.unauthenticated/);
  });

  it('documents the browser workflow without LLM/MCP dependencies', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const guide = file(files, 'AGENTS.md');
    assert.match(guide, /npm run test:browser/);
    assert.match(guide, /test-results\/results\.json/);
    assert.match(guide, /playwright-report\//);
    assert.match(guide, /JSAILS_BROWSER_PATH/);
    assert.match(guide, /npx playwright install chromium/);
    assert.match(guide, /no automatic browser download/i);
    assert.match(guide, /JSAILS_TRACE=1/);
    assert.match(guide, /JSAILS_TEST_PORT/);
    assert.match(guide, /4173/);
    assert.match(guide, /standard Playwright API/);
    assert.match(guide, /no global MCP configuration/i);
    assert.match(guide, /no LLM service/i);
  });

  it('documents the in-process node:test suite and the jsails/testing seam', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const guide = file(files, 'AGENTS.md');
    assert.match(guide, /npm test/);
    assert.match(guide, /node:test/);
    assert.match(guide, /node:assert\/strict/);
    assert.match(guide, /createTestApp\(\{ lifecycle: t \}\)/);
    assert.match(guide, /jsails\/testing/);
    assert.match(guide, /test-results\/junit\.xml/);
    assert.match(guide, /shared by humans and AI agents/i);
    assert.match(guide, /no HTTP server listens/i);
    assert.match(guide, /no broadcast/i);
    assert.match(guide, /caller-owned/i);
    assert.match(guide, /no automatic database rollback/i);
    assert.match(guide, /no cookie jar/i);
    assert.match(guide, /isolated fixtures/i);
  });

  it('points agents at the docs site and the framework repo as the reference', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const guide = file(files, 'AGENTS.md');
    assert.match(guide, /Where to learn JSails/);
    assert.match(guide, /https:\/\/jsails\.org/);
    assert.match(guide, /https:\/\/jsails\.org\/docs\/getting-started/);
    assert.match(guide, /https:\/\/github\.com\/ronald2wing\/JSails/);
    assert.match(guide, /templates\/starter/);
    assert.match(guide, /https:\/\/jsails\.org\/docs\/architecture/);
    assert.match(guide, /docs\/CODEMAP\.md/);
    assert.match(guide, /package\.json/);
    assert.match(guide, /exports/);
  });

  it('ships the in-process test suite and runner as ready templates', async () => {
    const { files } = await createStarterFiles({ admin: true });

    const appTest = file(files, 'test/app.test.ts');
    assert.match(appTest, /from '\.\.\/app\/application-testing\.js'/);
    assert.doesNotMatch(appTest, /from 'jsails\/testing'/);
    assert.match(appTest, /createTestApp\(\{ lifecycle: t \}\)/);
    assert.match(appTest, /app\.request\(/);

    const runner = file(files, 'scripts/run-tests.mjs');
    assert.match(runner, /--enable-source-maps/);
    assert.match(runner, /--test/);
    assert.match(runner, /test-results/);
    // The runner runs the child as the test environment unless the caller chose another.
    assert.match(
      runner,
      /childEnv\.JSAILS_ENV === undefined && \(childEnv\.NODE_ENV \?\? 'test'\) === 'test'/,
    );
    assert.match(runner, /childEnv\.JSAILS_ENV = 'test'/);
    assert.match(runner, /childEnv\.NODE_ENV = 'test'/);
    assert.match(runner, /env: childEnv/);
  });

  it('installs @jsails/dev, which builds the app, as a devDependency of every preset', async () => {
    const presets = [{}, { admin: true }, { saas: true }, { blog: true }, { cli: true }] as const;
    for (const options of presets) {
      const { files } = await createStarterFiles(options);
      const pkg = JSON.parse(file(files, 'package.json')) as {
        dependencies: Record<string, string>;
        devDependencies: Record<string, string>;
        scripts: Record<string, string>;
      };
      const label = JSON.stringify(options);
      assert.match(pkg.scripts['build'] ?? '', /^jsails build(?: |$)/, label);
      assert.equal(pkg.scripts['prepare'], 'jsails sync', label);
      assert.equal(typeof pkg.devDependencies['@jsails/dev'], 'string', label);
      assert.equal(typeof pkg.devDependencies['vite'], 'string', label);
      assert.equal(pkg.dependencies['@jsails/dev'], undefined, label);
      const tsconfig = JSON.parse(file(files, 'tsconfig.json')) as {
        compilerOptions: Record<string, unknown>;
        include: string[];
      };
      // TypeScript checks; the build emits. Only declarations and the
      // `.jsails` sidecars are generated, which a web preset checks.
      assert.equal(tsconfig.compilerOptions['noEmit'], true, label);
      assert.equal(tsconfig.compilerOptions['outDir'], undefined, label);
      assert.deepEqual(
        tsconfig.include.filter((entry) => entry.startsWith('.jsails/')),
        'cli' in options
          ? ['.jsails/autoload.server.d.ts']
          : [
              '.jsails/autoload.server.d.ts',
              '.jsails/register.d.ts',
              '.jsails/sfc/**/*.tsx',
              '.jsails/sfc/**/*.script.ts',
            ],
        label,
      );
      if (!('cli' in options)) {
        assert.deepEqual(tsconfig.compilerOptions['rootDirs'], ['.', '.jsails/sfc'], label);
        assert.equal(tsconfig.compilerOptions['allowArbitraryExtensions'], true, label);
        // Browser code imports a view or an island by its `.jsails` path too,
        // which resolves only through the sidecars.
        const client = JSON.parse(file(files, 'tsconfig.client.json')) as {
          compilerOptions: Record<string, unknown>;
          include: string[];
        };
        assert.deepEqual(client.compilerOptions['rootDirs'], ['.', '.jsails/sfc'], label);
        assert.equal(client.compilerOptions['allowArbitraryExtensions'], true, label);
        for (const folder of ['islands', 'ui']) {
          assert.ok(client.include.includes(`.jsails/sfc/${folder}/**/*.tsx`), label);
        }
      }
    }
  });

  it('type-checks the common server source folders, emitting nothing', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const tsconfig = JSON.parse(file(files, 'tsconfig.json')) as {
      compilerOptions: Record<string, unknown>;
      include: string[];
      exclude: string[];
    };
    const include = tsconfig.include.join('\n');
    for (const dir of [
      'pages',
      'api',
      'app',
      'ui',
      'models',
      'jobs',
      'extensions',
      'commands',
      'test',
    ]) {
      assert.ok(include.includes(`${dir}/**/*.ts`), `tsconfig must include ${dir}/`);
    }
    assert.doesNotMatch(include, /client\//);
    assert.ok(
      include.includes('.jsails/autoload.server.d.ts'),
      'tsconfig must include the server declarations of the bare names',
    );
    // The deploy config imports what it uses: it sees no bare name.
    assert.doesNotMatch(include, /jamal/);
    assert.deepEqual(
      (JSON.parse(file(files, 'tsconfig.config.json')) as { include: string[] }).include,
      ['jamal.config.ts', 'vite.config.ts'],
    );
    // Models declare their fields; nothing in an app is a decorator.
    assert.equal(tsconfig.compilerOptions['experimentalDecorators'], undefined);
    assert.equal(tsconfig.compilerOptions['emitDecoratorMetadata'], undefined);
    assert.equal(tsconfig.compilerOptions['noEmit'], true);
    assert.equal(tsconfig.compilerOptions['jsxImportSource'], 'preact');

    // Browser specs use Playwright's own TS loader and stay out of the server build.
    assert.ok(tsconfig.exclude.includes('test/browser'), 'tsconfig must exclude test/browser');
    for (const dir of ['node_modules', 'dist', 'public', 'out']) {
      assert.ok(tsconfig.exclude.includes(dir), `tsconfig must exclude ${dir}`);
    }
  });

  it('ships the project-local app base modules and rewrites app imports to them', async () => {
    const { files } = await createStarterFiles({ admin: true });

    // Every base module is a non-empty thin re-export of one framework symbol.
    const shims: Array<[string, RegExp]> = [
      ['app/application-component.ts', /defineServerComponent/],
      ['app/application-component.ts', /defineAction/],
      ['app/application-resource.ts', /defineResource/],
      ['app/application-plugin.ts', /definePlugin/],
      ['app/application-command.ts', /defineCommand/],
      ['app/application-client.ts', /registerIsland/],
      ['app/application-client.ts', /startClient/],
      ['app/application-testing.ts', /createTestApp/],
      ['app/application-auth.ts', /createAuth/],
      ['app/application-auth.ts', /login/],
      ['app/application-auth.ts', /loadAuthMigrations/],
      ['app/application-auth.ts', /from '@jsails\/auth'/],
    ];
    for (const [key, pattern] of shims) {
      assert.match(file(files, key), pattern, `${key} must re-export ${String(pattern)}`);
    }

    // Application code imports from `./app/*`, never from a `jsails*` entry.
    const taskList = file(files, 'components/task-list.tsx');
    assert.match(taskList, /from '\.\.\/app\/application-component\.js'/);
    assert.doesNotMatch(taskList, /from 'jsails\/server-components'/);
    for (const key of ['commands/login.ts', 'commands/logout.ts', 'commands/whoami.ts']) {
      assert.match(file(files, key), /from '\.\.\/app\/application-command\.js'/);
      assert.doesNotMatch(file(files, key), /from 'jsails'/);
    }
    const client = file(files, 'client/main.tsx');
    assert.match(client, /from '\.\.\/app\/application-client\.js'/);
    assert.doesNotMatch(client, /from 'jsails\/client'/);
    // The rich-text editor island is registered from the editor subpath and
    // passed to startClient as a declarative map.
    assert.match(client, /from '@jsails\/editor\/preact'/);
    assert.match(client, /richTextIsland/);
    assert.match(client, /startClient\(\{ islands: richTextIsland \}\)/);
    const authTest = file(files, 'test/auth.test.ts');
    assert.match(authTest, /from '\.\.\/app\/application-testing\.js'/);
    assert.doesNotMatch(authTest, /from 'jsails\/testing'/);
    // The auth suite resolves migrations through the project-local auth shim,
    // never through Better Auth's transitive `db/migration` subpath.
    assert.match(authTest, /loadAuthMigrations/);
    // The suite releases the migration plan's pool, or the file's test process
    // never exits and `node --test` waits on it forever.
    assert.match(authTest, /\} finally \{\n\s+await migrations\.dispose\(\);/);
    assert.match(authTest, /import\('\.\.\/app\/application-auth\.js'\)/);
    assert.doesNotMatch(authTest, /better-auth\/db\/migration/);

    // Components are discovered from the compiler-generated registry instead of
    // a hand-written `app/registry.ts`, so no such file ships.
    assert.equal(files['app/registry.ts'], undefined);
  });

  it('strips the .template suffix and keeps plain template names', async () => {
    const { files } = await createStarterFiles({ admin: true });
    assert.ok(file(files, '.gitignore').includes('node_modules/'));
    assert.ok(file(files, 'jsails.app.js').includes('export default'));
    assert.ok(file(files, 'ui/field.tsx').includes('export function UiField'));
    assert.ok(file(files, 'ui/dialog.tsx').includes('export function UiDialog'));
    for (const key of Object.keys(files)) {
      assert.ok(!key.endsWith('.template'), `${key} must not keep a .template suffix`);
    }
  });

  it('ships the Tailwind + daisyUI stylesheet', async () => {
    const { files } = await createStarterFiles({ admin: true });
    assert.match(file(files, 'ui/styles.css'), /@import 'tailwindcss'/);
    assert.match(file(files, 'ui/styles.css'), /@plugin "daisyui"/);
  });

  it('the default starter uses plain daisyUI themes with no custom palette', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const css = file(files, 'ui/styles.css');
    // Plain daisyUI themes (no bespoke `shell`/`shell-dark` palette) so a user
    // can restyle freely; `aqua`/`night` are the stock built-ins chosen for the
    // JSails brand (sea/ocean).
    assert.match(css, /themes:\s*\n?\s*aqua --default,/);
    assert.match(css, /night --prefersdark;/);
    assert.doesNotMatch(css, /@plugin "daisyui\/theme"/);
    assert.doesNotMatch(css, /shell-dark|name: 'shell'/);
  });

  it('documents explicit island registration and the framework-owned lifecycle', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const guide = file(files, 'AGENTS.md');
    assert.match(guide, /explicitly registered in the client entry/i);
    assert.match(guide, /client\/main\.tsx/);
    assert.match(guide, /registerIsland/);
    assert.match(guide, /startClient/);
    assert.match(guide, /no automatic module discovery/i);
    assert.match(guide, /no hot module replacement/i);
    assert.match(guide, /jsails serve --config jsails\.app\.js/);
    assert.match(guide, /`npm run build` — `jsails build`/);
    assert.match(guide, /Working with JSails/);
  });

  it('documents the server-components task demo and its limits', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const guide = file(files, 'AGENTS.md');
    assert.match(guide, /jsails\/server-components/);
    assert.match(guide, /HMAC-signed snapshot/i);
    assert.match(guide, /staticFallback/);
    assert.match(guide, /static soft links/i);
    assert.match(guide, /ephemeral key/i);
    assert.match(guide, /JSAILS_COMPONENT_SECRET/);
    assert.match(guide, /PUBLIC/);
    assert.match(guide, /exactly-once/i);
  });

  it('documents dev, build, and no-HMR behavior truthfully', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const guide = file(files, 'AGENTS.md');
    assert.match(guide, /npm install/);
    assert.match(guide, /npm run dev/);
    assert.match(guide, /jsails dev/);
    assert.match(guide, /no hot module[\s\S]*replacement/i);
    assert.match(guide, /HMR/);
    assert.match(guide, /reload the browser manually/i);
    assert.match(guide, /npm run build/);
    assert.match(guide, /alias for `npm run build`/);
    assert.doesNotMatch(guide, /jsails init/);
  });

  it('accepts a guide override while still prepending starter instructions', async () => {
    const { files } = await createStarterFiles({ admin: true, guide: '# Custom Guide\n' });
    const guide = file(files, 'AGENTS.md');
    assert.match(guide, /# Custom Guide/);
    assert.match(guide, /explicitly registered in the client entry/i);
    assert.doesNotMatch(guide, /Working with JSails/);
  });

  it('is independent of the cwd and performs no filesystem writes', async () => {
    const before = await createStarterFiles({ admin: true });
    const dir = mkdtempSync(join(tmpdir(), 'jsails-starter-'));
    const previous = process.cwd();
    try {
      process.chdir(dir);
      const after = await createStarterFiles({ admin: true });
      assert.deepStrictEqual(after, before);
      assert.deepStrictEqual(readdirSync(dir), []);
    } finally {
      process.chdir(previous);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns a frozen, null-prototype file map', async () => {
    const result = await createStarterFiles({ admin: true });
    assert.ok(Object.isFrozen(result));
    assert.ok(Object.isFrozen(result.files));
    assert.equal(Object.getPrototypeOf(result.files), null);
  });

  it('ships the auth files and the admin-enabled app config', async () => {
    const { files } = await createStarterFiles({ admin: true });

    for (const key of [
      'app/application-auth.ts',
      'auth/README.md',
      'pages/login.tsx',
      'pages/register.tsx',
      'pages/dashboard.tsx',
      'pages/device.tsx',
      'api/me.ts',
      'commands/login.ts',
      'commands/logout.ts',
      'commands/whoami.ts',
      'scripts/auth-migrate.mjs',
      'scripts/create-user.mjs',
      '.env.auth.example',
      'test/auth.test.ts',
      'test/browser/auth.spec.ts',
    ]) {
      assert.ok(file(files, key).length > 0, `${key} must be generated`);
    }

    // `jsails.app.js` wires the first-party `auth` plugin, not a hand-rolled
    // auth extension, and the web starter includes the admin panel. The
    // cache/filesystem/mail plugins are wired in every web variant.
    const appConfig = file(files, 'jsails.app.js');
    assert.match(appConfig, /from '@jsails\/auth'/);
    assert.match(appConfig, /@jsails\/auth/);
    assert.match(appConfig, /jsails\/server-components/);
    assert.match(appConfig, /jsails\/cache/);
    assert.doesNotMatch(appConfig, /createDiskFromEnv/);
    assert.match(
      appConfig,
      /\['@jsails\/filesystem', \{ disks: \{ files: \{ driver: 'env' \} \} \}\]/,
    );
    assert.match(appConfig, /@jsails\/mail/);
    assert.doesNotMatch(appConfig, /^\s*enabled:/m);
    assert.match(appConfig, /defineAdminPanel/);
    assert.match(appConfig, /@jsails\/admin/);
    assert.doesNotMatch(appConfig, /authSessionToken|resolveSession/);
    assert.doesNotMatch(appConfig, /jsails.app.js.template/);

    // The migration script resolves the plan through the framework's
    // `@jsails/auth` barrel, never through Better Auth's transitive
    // `db/migration` subpath (which npm hoisting does not guarantee).
    const authMigrate = file(files, 'scripts/auth-migrate.mjs');
    assert.match(authMigrate, /from '@jsails\/auth'/);
    assert.match(authMigrate, /loadAuthMigrations/);
    assert.doesNotMatch(authMigrate, /better-auth\/db\/migration/);
    // Each script owns the connection pool it opened and releases it in a
    // `finally`, so the process ends on its own once the work is done. A forced
    // exit would hide a leaked pool, which then hangs other callers (a test file
    // `node --test` runs in its own process).
    assert.match(authMigrate, /\} finally \{\n\s+await migrations\.dispose\(\);/);
    assert.doesNotMatch(authMigrate, /process\.exit/);

    const createUser = file(files, 'scripts/create-user.mjs');
    assert.match(createUser, /from '@jsails\/auth'/);
    assert.match(createUser, /\} finally \{[^}]*await auth\.dispose\(\);/);
    assert.doesNotMatch(createUser, /process\.exit\(0\)/);
    // `--role` assigns the role through `setUserRole`, the only role writer.
    assert.match(createUser, /options: \{ role: \{ type: 'string' \} \}/);
    assert.match(createUser, /await setUserRole\(auth, email, role\)/);
    // The existence check goes through the exported helper, not Better Auth's
    // internal adapter.
    assert.match(createUser, /await findUserByEmail\(auth, email\)/);
    assert.doesNotMatch(createUser, /internalAdapter/);
    // Sign-up is off on a default instance, so the script opts in for itself.
    assert.match(createUser, /disableSignUp: false/);
  });

  it('create-user creates, promotes an existing account on rerun, and never fakes a creation', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const source = file(files, 'scripts/create-user.mjs');
    const scenarios = [
      {
        label: 'new account with a role',
        args: ['a@example.com', 'a long password', '--role', 'admin'],
        existing: false,
        code: 0,
        signUps: 1,
        roles: [['a@example.com', 'admin']],
        output: /Created user: a@example\.com[\s\S]*Assigned role: admin/,
      },
      {
        label: 'existing account with a role (rerun after a failed role step)',
        args: ['A@Example.com', '--role', 'admin'],
        existing: true,
        code: 0,
        signUps: 0,
        roles: [['A@Example.com', 'admin']],
        output: /User already exists: a@example\.com; password unchanged[\s\S]*Assigned role/,
      },
      {
        label: 'existing account without a role',
        args: ['a@example.com', 'a long password'],
        existing: true,
        code: 1,
        signUps: 0,
        roles: [],
        output: /already exists/,
      },
      {
        label: 'new account without a password',
        args: ['a@example.com', '--role', 'admin'],
        existing: false,
        code: 1,
        signUps: 0,
        roles: [],
        output: /needs a password/,
      },
    ];
    for (const scenario of scenarios) {
      const lookups: string[] = [];
      const signUps: unknown[] = [];
      const roles: [string, string][] = [];
      const lines: string[] = [];
      const exit = { code: undefined as number | undefined };
      const disposals = { count: 0 };
      const fakeProcess: { argv: string[]; exitCode?: number } = {
        argv: ['node', 'create-user.mjs', ...scenario.args],
      };
      const auth = {
        dispose: () => {
          disposals.count += 1;
          return Promise.resolve();
        },
        api: {
          signUpEmail: ({ body }: { body: { email: string } }) => {
            signUps.push(body);
            return Promise.resolve({ user: { id: 'u2', email: body.email } });
          },
        },
      };
      const sentinel = {};
      const body = source
        .replace(/^import .*;$/gm, '')
        .replace(/process\.exit\((\d)\);/g, 'exitWith($1);');
      await (
        runInNewContext(`(async () => { ${body} })()`, {
          parseArgs,
          process: fakeProcess,
          console: {
            log: (line: string) => lines.push(line),
            error: (line: string) => lines.push(line),
          },
          createAuth: () => auth,
          // Normalizes like the real helper, so the lookup is recorded as stored.
          findUserByEmail: (_auth: unknown, email: string) => {
            lookups.push(email.trim().toLowerCase());
            return Promise.resolve(scenario.existing ? { id: 'u1', email: 'a@example.com' } : null);
          },
          setUserRole: (_auth: unknown, email: string, role: string) => {
            roles.push([email, role]);
            return Promise.resolve(true);
          },
          exitWith: (code: number) => {
            exit.code = code;
            throw sentinel;
          },
        }) as Promise<void>
      ).catch((error: unknown) => {
        if (error !== sentinel) throw error;
      });
      exit.code ??= fakeProcess.exitCode ?? 0;
      const output = lines.join('\n');
      assert.equal(exit.code, scenario.code, `${scenario.label}: ${output}`);
      // The instance's pool is released on success and on failure alike.
      assert.equal(disposals.count, 1, `${scenario.label}: dispose calls`);
      assert.equal(signUps.length, scenario.signUps, scenario.label);
      assert.deepEqual(roles, scenario.roles, scenario.label);
      assert.deepEqual(lookups, ['a@example.com'], scenario.label);
      assert.match(output, scenario.output, scenario.label);
      assert.doesNotMatch(output, /a long password/, `${scenario.label}: password echoed`);
    }
  });

  it('the --admin variant wires the admin plugin with a default-deny signed-in gate', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const appConfig = file(files, 'jsails.app.js');
    assert.match(appConfig, /from '@jsails\/admin'/);
    assert.match(appConfig, /defineAdminPanel/);
    assert.match(appConfig, /@jsails\/admin/);
    assert.match(appConfig, /authorize/);
    // Admin pages load the build's client bundle themselves: no script URL is configured.
    assert.doesNotMatch(appConfig, /clientScripts|\/assets\//);
    // The panel reads the request's actor: it is given no identity seam of its own.
    assert.doesNotMatch(appConfig, /auth: |resolveSession/);
    assert.match(appConfig, /authorize: adminOnly,/);
    assert.doesNotMatch(appConfig, /authorize: \(session\) => session !== null/);
    // Auth, admin, and server-components are enabled out of the box, alongside
    // the always-wired cache/filesystem/mail plugins. The app is
    // locked: nothing is installed from the admin, and no removed
    // `plugins.enabled` list is written.
    assert.doesNotMatch(appConfig, /^\s*enabled:/m);
    assert.doesNotMatch(appConfig, /managed:/);
    assert.doesNotMatch(appConfig, /pluginStateEntities/);
    assert.match(appConfig, /jsails\/cache/);
    assert.match(appConfig, /jsails\/filesystem/);
    assert.match(appConfig, /@jsails\/mail/);
    // Server components are discovered from the manifest the build writes
    // (`jsails build`); the config imports no hand-written registry and
    // passes no explicit components map.
    assert.doesNotMatch(appConfig, /app\/registry/);
    assert.match(appConfig, /'jsails\/server-components'/);
    assert.doesNotMatch(appConfig, /jsails\/server-components.*\{ components \}/);
    assert.doesNotMatch(appConfig, /dist\/components\/task-list\.js/);
    // The admin variant shares the 56-file base set (no extra files).
    assert.equal(Object.keys(files).length, 56);
  });

  it('the --blog variant adds the blog plugin, admin, and the post page', async () => {
    const { files } = await createStarterFiles({ blog: true });

    // The blog variant ships the post page and theme helper (58 files); the
    // blog plugin's own route serves `/blog`, so no page claims that path.
    assert.equal(Object.keys(files).length, 58);
    assert.equal(files['pages/blog/index.tsx'], undefined);
    assert.ok(file(files, 'pages/blog/[slug].tsx').length > 0);

    const appConfig = file(files, 'jsails.app.js');
    assert.match(appConfig, /from '@jsails\/blog'/);
    assert.doesNotMatch(appConfig, /@jsails\/admin-plugin-manager/);
    assert.match(appConfig, /@jsails\/blog/);
    assert.match(appConfig, /blogAdmin\(/);
    assert.match(appConfig, /createDatabaseBlogRepository\(/);
    assert.match(appConfig, /getDataSource/);
    assert.doesNotMatch(appConfig, /createBlogStore\(/);
    assert.doesNotMatch(appConfig, /pluginManagerAdmin/);
    assert.doesNotMatch(appConfig, /firstPartyPluginDirectory/);
    assert.doesNotMatch(appConfig, /frameworkVersion/);
    assert.match(appConfig, /defineAdminPanel/);
    // Admin contributions are default-deny; the blog's plugins get `adminOnly`.
    assert.match(appConfig, /\.map\(\(plugin\) => withAdminAuthorize\(plugin, adminOnly\)\)/);
    assert.match(appConfig, /@jsails\/admin/);
    assert.doesNotMatch(appConfig, /clientScripts/);
    // Theme activation: a registry over the first-party built-in themes is
    // mounted as a `blog-themes` admin page over the shared repository.
    assert.match(appConfig, /from '@jsails\/theme'/);
    assert.match(appConfig, /builtinThemePackages/);
    assert.match(appConfig, /createThemeRegistry\(/);
    assert.match(appConfig, /blogThemeAdmin\(/);
    assert.match(appConfig, /registry:\s*themeRegistry/);
    assert.match(appConfig, /repository:\s*blogRepository/);
    assert.doesNotMatch(appConfig, /^\s*enabled:/m);
    assert.doesNotMatch(appConfig, /tenancy/);
    assert.doesNotMatch(appConfig, /managed:/);

    // One shared search engine is selected explicitly and handed to both the
    // public blog plugin and the admin save-time indexer.
    assert.match(appConfig, /createBlogSearchEngine/);
    assert.match(appConfig, /driver: process\.env\.SEARCH_DRIVER \?\? 'orama'/);
    assert.match(appConfig, /url: process\.env\.SEARCH_URL/);
    assert.match(appConfig, /apiKey: process\.env\.SEARCH_API_KEY/);
    assert.match(appConfig, /index: process\.env\.SEARCH_INDEX/);
    assert.match(appConfig, /const search = createBlogSearchEngine\(\{/);
    assert.match(appConfig, /blogAdmin\(\{[\s\S]*?search,/);
    assert.match(appConfig, /'@jsails\/blog',[\s\S]*?search,/);

    // No plugin is installed or enabled from the admin: no state store, no
    // installer, no plugins directory.
    assert.doesNotMatch(appConfig, /stateSource/);
    assert.doesNotMatch(appConfig, /createDatabasePluginStateStore/);
    assert.doesNotMatch(appConfig, /createPluginInstaller/);
    assert.doesNotMatch(appConfig, /storage\/plugins/);
    // The media library stores on the filesystem plugin's own `files` disk,
    // resolved per operation, and media metadata is persisted through the
    // shared database index.
    assert.doesNotMatch(appConfig, /createDiskFromEnv/);
    assert.match(
      appConfig,
      /disk: \(\) => currentServices\(\)\.get\(filesystemToken\)\.disk\('files'\)/,
    );
    assert.match(appConfig, /diskName: 'files'/);
    assert.match(
      appConfig,
      /\['@jsails\/filesystem', \{ disks: \{ files: \{ driver: 'env' \} \} \}\]/,
    );
    assert.match(appConfig, /createDatabaseMediaIndex\(\{ getDataSource \}\)/);
    assert.match(appConfig, /metadata: mediaIndex/);
    assert.match(appConfig, /createMediaLibrary\(\{[\s\S]*?metadata: mediaIndex/);
    // Content, media, and site config run on the connection of `database()`.
    assert.match(
      appConfig,
      /database\(\{ \.\.\.databaseOptions, models: \(\) => models, legacyEntities: legacy \}\)/,
    );
    assert.match(appConfig, /const \{ getDataSource \} = legacy;/);
    assert.doesNotMatch(appConfig, /JsailsDataSource/);
    // The live plugin has no default origin, so the config states it.
    assert.match(appConfig, /allowedOrigins: publicOrigin/);
    // The site settings are the `blog.site` config set, edited on the config admin page.
    assert.match(
      appConfig,
      /configPlugin\(\{ sets: \[blogSiteConfig\], store: configStoreToken \}\)/,
    );
    assert.match(
      appConfig,
      /services\.provide\(configStoreToken, createDatabaseConfigStore\(\{ dataSource \}\)\)/,
    );
    assert.match(appConfig, /^      siteConfigStore\(\),$/m);
    assert.match(appConfig, /configAdmin\(\),/);
    assert.doesNotMatch(appConfig, /extensions:/);

    // The schema config lists the package entities so db:push creates their tables.
    const schemaConfig = file(files, 'jsails.database.js');
    assert.match(schemaConfig, /from '@jsails\/media'/);
    assert.match(schemaConfig, /from '@jsails\/config\/database'/);
    assert.match(schemaConfig, /legacyEntities\(\[\.\.\.blogEntities, \.\.\.mediaEntities\]\)/);
    assert.match(
      schemaConfig,
      /defineSchemaConfig\(\{ database, models, legacyEntities: legacy \}\)/,
    );

    // The blog guide section documents the database-backed module.
    const guide = file(files, 'AGENTS.md');
    assert.match(guide, /@jsails\/blog/);
    assert.match(guide, /blogPlugin/);
    assert.match(guide, /blogAdmin/);
    assert.match(guide, /blogRepositoryToken/);
    assert.match(guide, /config:export/);
    assert.match(guide, /createDatabaseBlogRepository/);
    assert.match(guide, /db:push/);
  });

  it('ships the server theme helper and applies persisted theme CSS on pages', async () => {
    const { files } = await createStarterFiles({ blog: true });

    // The helper ships with the blog shape, where `@jsails/blog` exists.
    assert.ok(file(files, 'server/theme.ts').length > 0, 'blog theme helper is generated');
    const themeTs = file(files, 'server/theme.ts');
    assert.match(themeTs, /export async function loadThemeCss/);
    assert.match(themeTs, /createThemeRegistry\(/);
    assert.match(themeTs, /builtinThemePackages/);
    assert.match(themeTs, /from '@jsails\/blog'/);
    assert.match(themeTs, /blogRepositoryToken/);

    // The post page resolves the active theme CSS alongside the layout and
    // merges it into the assets handed to `<UiLayout>`.
    const detail = file(files, 'pages/blog/[slug].tsx');
    assert.match(detail, /loadThemeCss\(context\)/);
    assert.match(detail, /themeCss/);

    // The layout inlines the resolved CSS as a `<style>` and no longer puts the
    // token map on `<html>` via a `style` attribute.
    const layout = file(files, 'ui/layout.tsx');
    assert.match(layout, /themeCss\?: string/);
    assert.match(layout, /dangerouslySetInnerHTML=\{\{ __html: themeCss \}\}/);
    assert.doesNotMatch(layout, /style=\{themeTokens\?\.toCss\(\)\}/);
    assert.doesNotMatch(layout, /themeTokens/);
  });

  it('the --blog variant depends on the standalone blog/editor/media workspace packages', async () => {
    const { files } = await createStarterFiles({ blog: true });
    const pkg = JSON.parse(file(files, 'package.json')) as {
      dependencies: Record<string, string>;
    };
    assert.equal(pkg.dependencies['@jsails/blog'], '^1.0.0');
    assert.equal(pkg.dependencies['@jsails/config'], '^1.0.0');
    assert.equal(pkg.dependencies['@jsails/editor'], '^1.0.0');
    assert.equal(pkg.dependencies['@jsails/media'], '^1.0.0');
    // The theme package is a shared web-variant dependency (not blog-only).
    assert.equal(pkg.dependencies['@jsails/theme'], '^1.0.0');

    // The post page imports from the workspace packages, not framework subpaths.
    assert.match(file(files, 'pages/blog/[slug].tsx'), /from '@jsails\/blog'/);
    assert.match(file(files, 'pages/blog/[slug].tsx'), /from '@jsails\/editor\/server'/);
    assert.doesNotMatch(file(files, 'pages/blog/[slug].tsx'), /from 'jsails\/(blog|editor)/);
  });

  it('the --admin variant does not depend on the blog/media workspace packages', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const pkg = JSON.parse(file(files, 'package.json')) as {
      dependencies: Record<string, string>;
    };
    assert.equal(pkg.dependencies['@jsails/blog'], undefined);
    assert.equal(pkg.dependencies['@jsails/media'], undefined);
  });

  it('the --admin and --blog variants depend on the standalone auth/mail packages', async () => {
    for (const shape of [{ admin: true }, { blog: true }] as const) {
      const { files } = await createStarterFiles(shape);
      const pkg = JSON.parse(file(files, 'package.json')) as {
        dependencies: Record<string, string>;
      };
      assert.equal(pkg.dependencies['@jsails/auth'], '^1.0.0');
      assert.equal(pkg.dependencies['@jsails/mail'], '^1.0.0');
    }

    // The app config and scripts import from the standalone packages, never the
    // framework subpaths.
    const admin = await createStarterFiles({ admin: true });
    assert.match(file(admin.files, 'jsails.app.js'), /from '@jsails\/auth'/);
    assert.match(file(admin.files, 'jsails.app.js'), /'@jsails\/mail'/);
    assert.doesNotMatch(file(admin.files, 'jsails.app.js'), /'jsails\/auth'|'jsails\/mail'/);
    assert.match(file(admin.files, 'scripts/create-user.mjs'), /from '@jsails\/auth'/);
  });

  it('the default and --cli shapes ship no auth/mail/notifications workspace packages', async () => {
    for (const shape of [{}, { cli: true }] as const) {
      const { files } = await createStarterFiles(shape);
      const pkg = JSON.parse(file(files, 'package.json')) as {
        dependencies: Record<string, string>;
      };
      assert.equal(pkg.dependencies['@jsails/auth'], undefined);
      assert.equal(pkg.dependencies['@jsails/mail'], undefined);
      assert.equal(pkg.dependencies['@jsails/notifications'], undefined);
    }
  });

  it('the --saas variant adds the tenant-owned model to the web starter set (57 files)', async () => {
    const { files } = await createStarterFiles({ saas: true });
    assert.deepStrictEqual(
      Object.keys(files).sort(),
      [...EXPECTED_KEYS, 'models/project.ts'].sort(),
    );
    assert.equal(Object.keys(files).length, 57);
    assert.equal(files['pages/blog/index.tsx'], undefined);
    assert.equal(files['pages/blog/[slug].tsx'], undefined);
  });

  it('the --saas database holds the tenant models the plugin binds', async () => {
    const { files } = await createStarterFiles({ saas: true });
    const schemaConfig = file(files, 'jsails.database.js');
    assert.match(schemaConfig, /^import \{ tenancyModels \} from '@jsails\/tenancy';$/m);
    assert.match(schemaConfig, /export const models = \[\.\.\.tenancyModels\];/);
    assert.match(schemaConfig, /defineSchemaConfig\(\{ database, models \}\)/);
    assert.doesNotMatch(schemaConfig, /legacyEntities/);
    assert.match(
      file(files, 'jsails.app.js'),
      /^      database\(\{ \.\.\.databaseOptions, models: \(\) => models \}\),$/m,
    );
  });

  it('the --saas model is tenant-scoped on an integer tenantId', async () => {
    const { files } = await createStarterFiles({ saas: true });
    const model = file(files, 'models/project.ts');
    assert.match(
      model,
      /import \{ ApplicationRecord, type ModelOptions \} from '@jsails\/database';/,
    );
    assert.match(model, /^export class Project extends ApplicationRecord \{$/m);
    assert.match(model, /^    tenant: 'tenantId',$/m);
    assert.match(model, /^  declare tenantId: number;$/m);
    assert.match(model, /^  declare name: string;$/m);
  });

  it('the --saas model compiles to a project table with an integer tenantId column', async () => {
    const { files } = await createStarterFiles({ saas: true });
    const codes: string[] = [];
    const [extracted] = extractModels(
      file(files, 'models/project.ts'),
      'models/project.ts',
      (code) => {
        codes.push(code);
      },
    );
    assert.deepEqual(codes, []);
    assert.equal(extracted?.className, 'Project');
    assert.equal(extracted.tableName, 'project');
    const kinds = Object.fromEntries(
      extracted.fields.map((field) => [field.name, `${field.field}:${field.kind}`]),
    );
    assert.deepEqual(kinds, { tenantId: 'column:integer', name: 'column:string' });
  });

  it('only the --saas variant ships the tenant-scoped model', async () => {
    for (const shape of [{ admin: true }, { blog: true }, { cli: true }, {}] as const) {
      const { files } = await createStarterFiles(shape);
      assert.equal(files['models/project.ts'], undefined, JSON.stringify(shape));
    }
  });

  it('the --saas variant wires tenancy, flags, admin, and the shared web plugins', async () => {
    const { files } = await createStarterFiles({ saas: true });
    const appConfig = file(files, 'jsails.app.js');
    assert.match(appConfig, /from '@jsails\/tenancy'/);
    assert.match(appConfig, /'@jsails\/flags'/);
    assert.match(appConfig, /'@jsails\/tenancy'/);
    assert.match(appConfig, /\{ resolveTenant \}/);
    assert.match(appConfig, /subdomainTenantResolver\(\{ rootDomain: tenantRootDomain \}\)/);
    // Request scoping is the plugin default, so the config never turns it off.
    assert.doesNotMatch(appConfig, /scopeRequests/);
    // A client-chosen header never names the tenant.
    assert.doesNotMatch(appConfig, /x-tenant-slug/i);
    assert.doesNotMatch(appConfig, /headers\.get/);
    assert.match(appConfig, /from '@jsails\/admin'/);
    assert.match(appConfig, /defineAdminPanel/);
    assert.match(appConfig, /'jsails\/server-components'/);
    assert.doesNotMatch(appConfig, /^\s*enabled:/m);
    assert.doesNotMatch(appConfig, /managed:/);
    assert.match(
      appConfig,
      /\['@jsails\/filesystem', \{ disks: \{ files: \{ driver: 'env' \} \} \}\]/,
    );
    // The saas shape ships no blog/plugin-manager wiring (blog-only concerns).
    assert.doesNotMatch(appConfig, /@jsails\/blog/);
    assert.doesNotMatch(appConfig, /@jsails\/admin-plugin-manager/);
    assert.doesNotMatch(appConfig, /pluginManagerAdmin/);
  });

  it('the web variants wire the dev plugin before the admin/blog route plugins', async () => {
    const shapes = [{ admin: true }, { blog: true }, { saas: true }] as const;
    for (const shape of shapes) {
      const { files } = await createStarterFiles(shape);
      const appConfig = file(files, 'jsails.app.js');
      const devIndex = appConfig.search(/['"]jsails\/dev['"]/);
      assert.ok(devIndex >= 0, `${JSON.stringify(shape)} must wire jsails/dev`);
      // The dev plugin mounts the live-reload SSE route and HTML injection, so
      // it must be registered before the admin/blog route hooks it augments.
      for (const plugin of ['@jsails/admin', '@jsails/blog', '@jsails/live']) {
        const useEntry = new RegExp(`\\[\\s*['"]${plugin.replaceAll('/', '\\/')}['"]`);
        const pluginIndex = appConfig.search(useEntry);
        if (pluginIndex === -1) continue;
        assert.ok(
          devIndex < pluginIndex,
          `jsails/dev must precede ${plugin} in ${JSON.stringify(shape)}`,
        );
      }
    }
  });

  it('the default static starter does not wire the dev plugin', async () => {
    const { files } = await createStarterFiles();
    assert.doesNotMatch(file(files, 'jsails.app.js'), /['"]jsails\/dev['"]/);
  });

  it('every vite config is jsails() first, then Tailwind, and nothing of jsails/build', async () => {
    for (const shape of [{}, { admin: true }, { blog: true }, { saas: true }] as const) {
      const { files } = await createStarterFiles(shape);
      const viteConfig = file(files, 'vite.config.ts');
      assert.match(viteConfig, /import \{ jsails \} from '@jsails\/dev';/);
      assert.match(viteConfig, /defineConfig\(\{ plugins: \[jsails\(\), tailwindcss\(\)\] \}\)/);
      assert.doesNotMatch(viteConfig, /jsails\/build|rolldownOptions|preact\(\)/);
    }
  });

  it('the --saas variant depends on tenancy, flags, and the admin workspace packages', async () => {
    const { files } = await createStarterFiles({ saas: true });
    const pkg = JSON.parse(file(files, 'package.json')) as {
      dependencies: Record<string, string>;
    };
    assert.equal(pkg.dependencies['@jsails/tenancy'], '^1.0.0');
    assert.equal(pkg.dependencies['@jsails/flags'], '^1.0.0');
    assert.equal(pkg.dependencies['@jsails/admin'], '^1.0.0');
    assert.equal(pkg.dependencies['@jsails/auth'], '^1.0.0');
    assert.equal(pkg.dependencies['@jsails/mail'], '^1.0.0');
    // No blog-only workspace dependencies.
    assert.equal(pkg.dependencies['@jsails/blog'], undefined);
    assert.equal(pkg.dependencies['@jsails/media'], undefined);
  });

  it('the --saas guide documents tenancy, flags, and the db:push workflow without blog', async () => {
    const { files } = await createStarterFiles({ saas: true });
    const guide = file(files, 'AGENTS.md');
    assert.match(guide, /@jsails\/tenancy/);
    assert.match(guide, /@jsails\/flags/);
    assert.match(guide, /resolveTenant/);
    assert.match(guide, /db:push/);
    assert.match(guide, /models\/project\.ts/);
    assert.match(guide, /tenant: 'tenantId'/);
    assert.doesNotMatch(guide, /blogPlugin|blogAdmin|createDatabaseBlogRepository/);
    assert.doesNotMatch(guide, /pluginManagerAdmin/);
  });

  it('emits the env example and un-ignores it in the gitignore', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const envExample = file(files, '.env.auth.example');
    assert.match(envExample, /BETTER_AUTH_SECRET/);
    assert.match(envExample, /DATABASE_HOST/);
    assert.match(envExample, /DATABASE_NAME/);
    assert.match(envExample, /DATABASE_USER/);
    assert.match(envExample, /BETTER_AUTH_URL/);
    assert.match(envExample, /^PUBLIC_ORIGIN=|^#PUBLIC_ORIGIN=/m);
    // The admin panel checks a role, not an email allowlist.
    assert.doesNotMatch(envExample, /ADMIN_EMAILS/);
    assert.match(envExample, /^JSAILS_COMPONENT_SECRET=/m);
    assert.match(envExample, /^DATABASE_ROOT_PASSWORD=/m);
    // `.env` is loaded by every jsails command; the example must not claim otherwise.
    assert.doesNotMatch(envExample, /does not auto-load|never auto-loads?/i);
    assert.match(envExample, /Copy this file to `\.env`/);

    const gitignore = file(files, '.gitignore');
    assert.ok(
      gitignore.includes('!.env.*.example'),
      '.gitignore must un-ignore the committed .env.*.example files',
    );
  });

  it('documents the auth workflow in the guide', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const guide = file(files, 'AGENTS.md');
    assert.match(guide, /npm run auth:migrate/);
    assert.match(guide, /npm run user:create/);
    assert.match(guide, /BETTER_AUTH_SECRET/);
    assert.match(guide, /MariaDB/);
    assert.match(guide, /jamal up/);
    assert.match(guide, /DATABASE_HOST/);
    assert.match(guide, /DATABASE_NAME/);
  });

  it('documents that auth:migrate, not db:push, owns the Better Auth tables', async () => {
    for (const shape of WEB_SHAPES) {
      const guide = file((await createStarterFiles(shape)).files, 'AGENTS.md');
      assert.match(guide, /db:push leaves Better Auth's tables alone; auth:migrate\s+owns them/);
      assert.match(guide, /configured\s+auth database/, JSON.stringify(shape));
    }
  });

  it('documents the user-facing CLI login flow', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const guide = file(files, 'AGENTS.md');
    assert.match(guide, /jsails login/);
    assert.match(guide, /jsails whoami/);
    assert.match(guide, /jsails logout/);
    assert.match(guide, /\/device/);
    assert.match(guide, /RFC 8628/);
    assert.match(guide, /~\/\.config\/jsails\/<app>\/credentials\.json/);
    assert.match(guide, /0600/);
    assert.match(guide, /0700/);
    assert.match(guide, /commands\/\*\.ts/);
    assert.match(guide, /framework builtins/);
    assert.match(guide, /jamal/);
    assert.match(guide, /developer commands/);
  });

  it('documents the admin panel, locked plugins, and jamal in the guide', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const guide = file(files, 'AGENTS.md');
    const prefix = guide.slice(0, guide.indexOf('## Where to learn JSails'));
    assert.match(guide, /admin/);
    assert.match(guide, /plugins/);
    assert.match(prefix, /The app is locked: `plugins\.activation: \{ mode: 'locked' \}`/);
    assert.match(prefix, /Nothing is installed, enabled, or activated from/);
    assert.doesNotMatch(prefix, /plugins\.enabled/);
    assert.match(prefix, /withAdminAuthorize\(plugin, adminOnly\)/);
    assert.doesNotMatch(prefix, /plugins\.managed|managed: true/);
    assert.doesNotMatch(prefix, /jsails_plugin_state|pluginStateEntities/);
    assert.doesNotMatch(prefix, /clientAddress/);
    assert.match(prefix, /JSAILS_TRUSTED_PROXIES/);
    assert.match(guide, /jamal/);
    assert.match(guide, /`adminOnly`/);
    assert.match(guide, /--role admin/);
    assert.doesNotMatch(guide, /ADMIN_EMAILS/);
    assert.match(guide, /`rateLimits` replaces a group/);
    assert.doesNotMatch(guide, /login\.rateLimit|createMemoryRateLimiter/);
    assert.match(guide, /PUBLIC_ORIGIN/);
    assert.doesNotMatch(guide, /allows any signed-in/i);
  });

  it('rejects non-object options', async () => {
    await assert.rejects(createStarterFiles('nope' as unknown as never), StarterError);
    await assert.rejects(createStarterFiles(42 as unknown as never), StarterError);
    await assert.rejects(createStarterFiles(null as unknown as never), StarterError);
    await assert.rejects(createStarterFiles([] as unknown as never), StarterError);
  });

  it('rejects invalid names with StarterError', async () => {
    await assert.rejects(createStarterFiles({ name: 42 as unknown as string }), StarterError);
    await assert.rejects(createStarterFiles({ name: '' }), StarterError);
    await assert.rejects(createStarterFiles({ name: 'Invalid Name' }), StarterError);
    await assert.rejects(createStarterFiles({ name: '.hidden' }), StarterError);
    await assert.rejects(createStarterFiles({ name: 'my\u0000app' }), StarterError);
  });

  it('rejects invalid jsails dependency specs', async () => {
    await assert.rejects(
      createStarterFiles({ jsailsDependency: 42 as unknown as string }),
      StarterError,
    );
    await assert.rejects(createStarterFiles({ jsailsDependency: '' }), StarterError);
    await assert.rejects(createStarterFiles({ jsailsDependency: 'file:' }), StarterError);
    await assert.rejects(createStarterFiles({ jsailsDependency: 'file:x\u0000y' }), StarterError);
    // Not a dependency: a semver range is now the public-release path.
    await assert.rejects(createStarterFiles({ jsailsDependency: 'not@a@range' }), StarterError);
  });

  it('accepts an npm semver range for jsailsDependency', async () => {
    const { files } = await createStarterFiles({ jsailsDependency: '^1.0.0' });
    const pkg = JSON.parse(files['package.json']!) as { dependencies?: Record<string, string> };
    assert.equal(pkg.dependencies?.['jsails'], '^1.0.0');

    const pinned = await createStarterFiles({ jsailsDependency: '1.0.0' });
    const pinnedPkg = JSON.parse(pinned.files['package.json']!) as {
      dependencies?: Record<string, string>;
    };
    assert.equal(pinnedPkg.dependencies?.['jsails'], '1.0.0');
  });

  it('rejects invalid guide values', async () => {
    await assert.rejects(createStarterFiles({ guide: 42 as unknown as string }), StarterError);
    await assert.rejects(createStarterFiles({ guide: '' }), StarterError);
    await assert.rejects(createStarterFiles({ guide: 'bad\u0000guide' }), StarterError);
  });

  it('the --cli variant returns exactly the 8-file CLI-only set', async () => {
    const { files } = await createStarterFiles({ cli: true });
    assert.deepStrictEqual(Object.keys(files).sort(), [...EXPECTED_CLI_KEYS].sort());
    assert.equal(Object.keys(files).length, 8);
    // No web surface: the CLI-only shape never ships web directories.
    for (const key of Object.keys(files)) {
      assert.ok(!key.startsWith('pages/'), `cli variant must not ship ${key}`);
      assert.ok(!key.startsWith('api/'), `cli variant must not ship ${key}`);
      assert.ok(!key.startsWith('client/'), `cli variant must not ship ${key}`);
      assert.ok(!key.startsWith('ui/'), `cli variant must not ship ${key}`);
    }
    const appConfig = file(files, 'jsails.app.js');
    assert.match(appConfig, /plugins: \{ use: \[\] \}/);
    assert.match(appConfig, /use: \[\]/);
    assert.doesNotMatch(appConfig, /commands:/);
    assert.doesNotMatch(appConfig, /from 'jsails/);
    assert.doesNotMatch(appConfig, /\.\/dist\//);
  });

  it('the --cli variant emits a minimal private package.json with no web scripts', async () => {
    const { files } = await createStarterFiles({ cli: true, name: 'my-cli' });
    const pkg = JSON.parse(file(files, 'package.json')) as {
      name: string;
      private: boolean;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
      scripts: Record<string, string>;
    };
    assert.equal(pkg.name, 'my-cli');
    assert.equal(pkg.private, true);
    assert.equal(pkg.dependencies['jsails'], FRAMEWORK_VERSION);
    // Minimal scripts: no dev/serve/export/test/browser/auth surface.
    assert.equal(pkg.scripts['build'], 'jsails build');
    assert.equal(pkg.scripts['typecheck'], 'jsails typecheck');
    assert.equal(pkg.scripts['check'], 'npm run build && npm run typecheck');
    for (const key of ['dev', 'serve', 'export', 'test', 'test:browser', 'test:report']) {
      assert.equal(pkg.scripts[key], undefined, `cli variant must not define ${key}`);
    }
    assert.equal(pkg.scripts['auth:migrate'], undefined);
    assert.equal(pkg.scripts['user:create'], undefined);
    // The web-only auth/UI tooling never ships in the CLI-only shape.
    assert.equal(pkg.dependencies['zod'], undefined);
    assert.equal(pkg.dependencies['preact'], undefined);
    // `@jsails/dev` builds the commands with Vite, its peer.
    assert.equal(pkg.devDependencies['vite'], '^8.4.1');
    assert.equal(pkg.devDependencies['@tailwindcss/vite'], undefined);
    assert.equal(pkg.devDependencies['@playwright/test'], undefined);
    assert.equal(pkg.devDependencies['typescript'], '^7.0.2');
  });

  it('the --cli variant type-checks commands/, services/, and app/ with NodeNext and no JSX/DOM', async () => {
    const { files } = await createStarterFiles({ cli: true });
    const tsconfig = JSON.parse(file(files, 'tsconfig.json')) as {
      compilerOptions: Record<string, unknown>;
      include: string[];
      exclude: string[];
    };
    assert.equal(tsconfig.compilerOptions['module'], 'NodeNext');
    assert.equal(tsconfig.compilerOptions['moduleResolution'], 'NodeNext');
    assert.equal(tsconfig.compilerOptions['jsx'], undefined, 'no JSX in the CLI-only project');
    assert.equal(tsconfig.compilerOptions['jsxImportSource'], undefined);
    assert.deepEqual(tsconfig.compilerOptions['lib'], ['ES2023'], 'no DOM lib');
    assert.equal(tsconfig.compilerOptions['experimentalDecorators'], undefined);
    assert.deepEqual(tsconfig.include, [
      '.jsails/autoload.server.d.ts',
      'commands/**/*.ts',
      'services/**/*.ts',
      'app/**/*.ts',
    ]);
    assert.ok(tsconfig.exclude.includes('node_modules'));
    assert.ok(tsconfig.exclude.includes('dist'));
    for (const dir of ['pages', 'api', 'public', 'client', 'ui', 'test']) {
      assert.ok(
        !tsconfig.include.some((entry) => entry.startsWith(`${dir}/`)),
        `${dir} not included`,
      );
    }
  });

  it('the --cli variant ships the defineCommand shim and the hello and about commands', async () => {
    const { files } = await createStarterFiles({ cli: true });

    const shim = file(files, 'app/application-command.ts');
    assert.equal(
      shim.match(/^export .*$/gm)?.join('\n'),
      "export { defineCommand } from 'jsails';",
    );

    const hello = file(files, 'commands/hello.ts');
    assert.match(hello, /from '\.\.\/app\/application-command\.js'/);
    assert.doesNotMatch(hello, /from 'jsails'/);
    assert.match(hello, /export default defineCommand\(\{/);
    assert.match(hello, /summary: 'Greet someone by name'/);
    assert.match(
      hello,
      /positionals: \[\{ name: 'name', summary: 'Who to greet', required: false \}\]/,
    );
    assert.match(hello, /context\.prompter\.text\(/);
    assert.match(hello, /context\.stdout\(`Hello, \$\{name\}!`\)/);

    const about = file(files, 'commands/about.ts');
    assert.match(about, /from '\.\.\/app\/application-command\.js'/);
    assert.match(about, /summary: 'Show framework and project information'/);
  });

  it('the --cli variant documents the build-then-run workflow in AGENTS.md', async () => {
    const { files } = await createStarterFiles({ cli: true });
    const guide = file(files, 'AGENTS.md');
    assert.match(guide, /# JSails CLI Starter/);
    assert.match(guide, /no web surface/i);
    assert.match(guide, /npm run build/);
    assert.match(guide, /npx jsails hello/);
    assert.match(guide, /npx jsails about/);
    assert.doesNotMatch(guide, /plugins\.enabled/);
    assert.match(guide, /plugins\.use/);
    assert.match(guide, /nothing else activates plugin code/);
    assert.match(guide, /jsails\.app\.js/);
    assert.match(guide, /`jsails build`/);
    assert.doesNotMatch(guide, /build:meta|inject:auto-imports/);
    assert.match(guide, /node:readline\/promises/);
    // The framework's own guide is still bundled underneath.
    assert.match(guide, /Working with JSails/);
  });

  it('the --cli variant ships an app config with the extension seam and no commands', async () => {
    const { files } = await createStarterFiles({ cli: true });
    const appConfig = file(files, 'jsails.app.js');
    assert.match(appConfig, /rootDir: '\.'/);
    assert.match(appConfig, /plugins: \{ use: \[\] \}/);
    assert.match(appConfig, /use: \[\]/);
    assert.doesNotMatch(appConfig, /commands:/);
    // A CLI project has no web surface: the config declares no web keys.
    assert.doesNotMatch(appConfig, /pages:/);
    assert.doesNotMatch(appConfig, /api:/);
    assert.doesNotMatch(appConfig, /public:/);
  });

  it('the --cli variant ships a gitignore without the web-specific paths', async () => {
    const { files } = await createStarterFiles({ cli: true });
    const gitignore = file(files, '.gitignore');
    assert.ok(gitignore.includes('node_modules/'));
    assert.ok(gitignore.includes('dist/'));
    assert.doesNotMatch(gitignore, /public\/assets/);
    assert.doesNotMatch(gitignore, /test-results/);
    assert.doesNotMatch(gitignore, /playwright-report/);
    assert.doesNotMatch(gitignore, /\.env\.auth\.example/);
  });

  it('ignores the cache the dispatcher writes when an app command runs, and .jsails/, in every preset', async () => {
    const cacheDir = `${SUMMARY_CACHE.slice(0, SUMMARY_CACHE.indexOf('/'))}/`;
    assert.equal(cacheDir, 'node_modules/');
    for (const options of [{ starter: true }, { admin: true }, { cli: true }]) {
      const lines = file((await createStarterFiles(options)).files, '.gitignore').split('\n');
      assert.ok(lines.includes(cacheDir), JSON.stringify(options));
      assert.ok(lines.includes('.jsails/'), JSON.stringify(options));
    }
  });

  it('rejects --cli combined with --admin or --blog', async () => {
    await assert.rejects(
      createStarterFiles({ cli: true, admin: true }),
      /options\.cli cannot be combined with options\.admin, options\.blog, options\.saas, or options\.starter/,
    );
    await assert.rejects(
      createStarterFiles({ cli: true, blog: true }),
      /options\.cli cannot be combined with options\.admin, options\.blog, options\.saas, or options\.starter/,
    );
    await assert.rejects(
      createStarterFiles({ cli: true, admin: true, blog: true }),
      /options\.cli cannot be combined/,
    );
  });

  it('rejects an invalid cli flag value', async () => {
    await assert.rejects(createStarterFiles({ cli: 'yes' as unknown as boolean }), StarterError);
  });

  it('the default starter returns exactly the 37-file static-site set', async () => {
    const { files } = await createStarterFiles({ starter: true });
    assert.deepStrictEqual(Object.keys(files).sort(), [...EXPECTED_STARTER_KEYS].sort());
    assert.equal(Object.keys(files).length, 37);
  });

  it('the default starter ships no auth, API, server-component, or Jamal files', async () => {
    const { files } = await createStarterFiles({ starter: true });
    const keys = Object.keys(files);
    for (const forbidden of [
      'api/me.ts',
      'components/task-list.tsx',
      'pages/tasks.tsx',
      'pages/login.tsx',
      'pages/dashboard.tsx',
      'pages/device.tsx',
      'jamal.config.ts',
      'jsails.database.js',
      '.env.auth.example',
      'auth/README.md',
      'commands/login.ts',
      'playwright.config.ts',
    ]) {
      assert.ok(!keys.includes(forbidden), `static starter must not ship ${forbidden}`);
    }
  });

  it('the default starter emits a private package.json with build/serve scripts and no auth scripts', async () => {
    const { files } = await createStarterFiles({ starter: true, name: 'my-starter' });
    const pkg = JSON.parse(file(files, 'package.json')) as {
      name: string;
      private: boolean;
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    assert.equal(pkg.name, 'my-starter');
    assert.equal(pkg.private, true);
    assert.equal(pkg.scripts.build, 'jsails build && node scripts/generate-feeds.mjs');
    assert.equal(pkg.scripts['typecheck'], 'jsails typecheck');
    assert.equal(pkg.scripts['auth:migrate'], undefined);
    assert.equal(pkg.scripts['db:push'], undefined);
    assert.equal(pkg.scripts['user:create'], undefined);
    assert.equal(pkg.dependencies['jsails'], FRAMEWORK_VERSION);
    assert.equal(pkg.dependencies['preact'] !== undefined, true);
    assert.equal(pkg.dependencies['zod'] !== undefined, true);
  });

  it('the default starter type-checks pages/app/ui with JSX and a separate client project', async () => {
    const { files } = await createStarterFiles({ starter: true });
    const server = JSON.parse(file(files, 'tsconfig.json')) as {
      compilerOptions: Record<string, unknown>;
      include: string[];
    };
    assert.equal(server.compilerOptions['jsx'], 'react-jsx');
    assert.equal(server.compilerOptions['jsxImportSource'], 'preact');
    assert.equal(server.compilerOptions['noEmit'], true);
    assert.ok(server.include.some((entry) => entry.startsWith('pages/')));
    assert.ok(server.include.some((entry) => entry.startsWith('ui/')));

    const client = JSON.parse(file(files, 'tsconfig.client.json')) as {
      compilerOptions: Record<string, unknown>;
      include: string[];
    };
    assert.equal(client.compilerOptions['jsxImportSource'], 'preact');
    assert.ok(client.include.some((entry) => entry.startsWith('client/')));
    // Each project declares the bare names of its side; the one build imports them.
    assert.ok(server.include.includes('.jsails/autoload.server.d.ts'));
    assert.ok(client.include.includes('.jsails/autoload.client.d.ts'));
    assert.deepEqual(
      (JSON.parse(file(files, 'tsconfig.config.json')) as { include: string[] }).include,
      ['vite.config.ts'],
    );
  });

  it('the default starter ships an app config with an empty plugins.use and no marketplace block', async () => {
    const { files } = await createStarterFiles({ starter: true });
    const config = file(files, 'jsails.app.js');
    assert.match(config, /plugins:\s*\{/);
    assert.match(config, /use:\s*\[\]/);
    assert.doesNotMatch(config, /enabled:/);
    assert.doesNotMatch(config, /managed:/);
    assert.doesNotMatch(config, /jsails\/auth/);
    assert.doesNotMatch(config, /jsails\/server-components/);
  });

  it('the default starter uses plain daisyUI themes with no custom palette', async () => {
    const { files } = await createStarterFiles({ starter: true });
    const css = file(files, 'ui/styles.css');
    // Built-in theme names, declared straight from daisyUI so the app owns its
    // look and can switch or restyle freely — no bespoke palette is declared.
    assert.match(css, /themes:\s*\n?\s*light --default,/);
    assert.match(css, /dark --prefersdark;/);
    assert.doesNotMatch(css, /@plugin "daisyui\/theme"/);
    // No bespoke theme names may linger.
    assert.doesNotMatch(css, /paper-dark|name: 'paper'|name: 'light'|name: 'shell'/);
  });

  it('the default starter ships the client shim, browser entry, and content config', async () => {
    const { files } = await createStarterFiles({ starter: true });
    const shim = file(files, 'app/application-client.ts');
    assert.match(shim, /from 'jsails\/client'/);
    assert.match(shim, /startClient/);
    // The build registers the `.jsails` islands; the app registers none by hand.
    assert.doesNotMatch(shim, /registerIsland/);

    const entry = file(files, 'client/main.ts');
    assert.match(entry, /import '\.\.\/ui\/styles\.css';/);
    assert.match(entry, /startClient\(\)/);
    assert.doesNotMatch(entry, /registerIsland/);

    const content = file(files, 'server/content.ts');
    assert.match(content, /defineContentCollection/);
    assert.match(content, /defineTaxonomies/);
    assert.doesNotMatch(content, /from 'jsails\/content'/);
  });

  it('the default starter writes every page, view and island as a .jsails component', async () => {
    const { files } = await createStarterFiles({ starter: true });
    const keys = Object.keys(files);
    assert.deepEqual(
      keys.filter((key) => /^(pages|ui|islands|components)\/.*\.(ts|tsx)$/.test(key)),
      [],
    );
    // The document shell is the page tree's layout; it links the bundle through ClientAssetTags.
    const layout = file(files, 'pages/layout.jsails');
    assert.match(layout, /import \{ ClientAssetTags \} from 'jsails\/view';/);
    assert.match(layout, /<ClientAssetTags :assets="context\.clientAssets\?\.\(\)" \/>/);
    assert.match(layout, /<slot \/>/);
    // A page reads its load result by name and a view by its catalog name, with no import.
    const index = file(files, 'pages/index.jsails');
    assert.match(index, /export function load\(\)/);
    assert.match(index, /<PostCard\b/);
    assert.doesNotMatch(index, /from '\.\.\/ui\//);
    // The island takes its seed as typed props, which cross to the browser as JSON.
    assert.match(
      file(files, 'islands/load-more.jsails'),
      /defineProps<\{ seed: readonly DemoEntry\[\] \}>\(\)/,
    );
    assert.match(file(files, 'pages/load-more.jsails'), /<LoadMore :seed="LOAD_MORE_SEED" \/>/);
    // Tailwind reads the class names written in `.jsails` templates.
    assert.match(file(files, 'ui/styles.css'), /@source '\.\.\/\*\*\/\*\.jsails';/);
  });

  it('the default starter documents the build-and-deploy workflow in AGENTS.md', async () => {
    const { files } = await createStarterFiles({ starter: true });
    const guide = file(files, 'AGENTS.md');
    assert.match(guide, /# JSails Starter/);
    assert.match(guide, /deploy `out\/`/);
    assert.match(guide, /plugins\.use: \[\]/);
  });

  it('the default starter ships a gitignore without the auth env un-ignore', async () => {
    const { files } = await createStarterFiles({ starter: true });
    const gitignore = file(files, '.gitignore');
    assert.match(gitignore, /node_modules\//);
    assert.match(gitignore, /out\//);
    assert.doesNotMatch(gitignore, /\.env\.auth\.example/);
    // The CLI bootstrap loads credentials for every app, so the key stays out of git.
    assert.match(gitignore, /^config\/credentials\/\*\.key$/m);
  });

  it('keeps the three gitignores in one order, with starter-web the superset', async () => {
    const lines = async (options: Parameters<typeof createStarterFiles>[0]) =>
      file((await createStarterFiles(options)).files, '.gitignore')
        .split('\n')
        .filter((line) => line !== '');
    const web = await lines({ admin: true });
    for (const options of [{ starter: true }, { cli: true }]) {
      const positions = (await lines(options)).map((line) => web.indexOf(line));
      assert.ok(!positions.includes(-1), JSON.stringify(options));
      assert.deepEqual(
        positions,
        [...positions].sort((a, b) => a - b),
        JSON.stringify(options),
      );
    }
  });

  it('rejects --starter combined with --admin, --blog, or --cli', async () => {
    await assert.rejects(
      createStarterFiles({ starter: true, admin: true }),
      /options\.starter cannot be combined with options\.admin, options\.blog, or options\.saas/,
    );
    await assert.rejects(
      createStarterFiles({ starter: true, blog: true }),
      /options\.starter cannot be combined with options\.admin, options\.blog, or options\.saas/,
    );
    await assert.rejects(
      createStarterFiles({ starter: true, cli: true }),
      /options\.cli cannot be combined/,
    );
  });

  it('rejects --saas combined with --admin, --blog, --cli, or --starter', async () => {
    await assert.rejects(
      createStarterFiles({ saas: true, admin: true }),
      /options\.saas cannot be combined with options\.admin or options\.blog/,
    );
    await assert.rejects(
      createStarterFiles({ saas: true, blog: true }),
      /options\.saas cannot be combined with options\.admin or options\.blog/,
    );
    await assert.rejects(
      createStarterFiles({ saas: true, cli: true }),
      /options\.cli cannot be combined/,
    );
    await assert.rejects(
      createStarterFiles({ saas: true, starter: true }),
      /options\.starter cannot be combined with options\.admin, options\.blog, or options\.saas/,
    );
  });

  it('rejects an invalid saas flag value', async () => {
    await assert.rejects(createStarterFiles({ saas: 'yes' as unknown as boolean }), StarterError);
  });

  it('rejects an invalid starter flag value', async () => {
    await assert.rejects(
      createStarterFiles({ starter: 'yes' as unknown as boolean }),
      StarterError,
    );
  });
});

/**
 * The data-driven shape catalog: `STARTER_FEATURES` names the build-time
 * features and `STARTER_PRESETS` composes them into the five shapes. These
 * tests pin the catalog's invariants (unique ids, frozen arrays, referenced
 * features resolve) and prove each preset resolves the same file set as its
 * historical flag form.
 */
describe('starter presets', () => {
  function featuresFor(id: string): readonly string[] {
    const preset = STARTER_PRESETS.find((candidate) => candidate.id === id);
    assert.ok(preset !== undefined, `expected a preset with id "${id}"`);
    return preset.requires;
  }

  function fileCountFor(options: Parameters<typeof createStarterFiles>[0]): Promise<number> {
    return createStarterFiles(options).then(({ files }) => Object.keys(files).length);
  }

  it('declares five presets with unique ids', () => {
    assert.equal(STARTER_PRESETS.length, 5);
    const ids = STARTER_PRESETS.map((preset) => preset.id).sort();
    assert.deepStrictEqual(ids, ['admin', 'blog', 'cli', 'saas', 'starter']);
  });

  it('declares every feature id referenced by a preset', () => {
    const featureIds = new Set(STARTER_FEATURES.map((feature) => feature.id));
    for (const preset of STARTER_PRESETS) {
      for (const feature of preset.requires) {
        assert.ok(
          featureIds.has(feature),
          `preset "${preset.id}" references unknown feature "${feature}"`,
        );
      }
    }
  });

  it('declares every feature with a non-empty description and unique id', () => {
    const seen = new Set<string>();
    for (const feature of STARTER_FEATURES) {
      assert.ok(!seen.has(feature.id), `duplicate feature id "${feature.id}"`);
      seen.add(feature.id);
      assert.ok(feature.description.length > 0, `feature "${feature.id}" needs a description`);
    }
  });

  it('freezes the preset and feature catalogs', () => {
    assert.ok(Object.isFrozen(STARTER_PRESETS));
    assert.ok(Object.isFrozen(STARTER_FEATURES));
    for (const preset of STARTER_PRESETS) {
      assert.ok(Object.isFrozen(preset), `preset "${preset.id}" must be frozen`);
      assert.ok(Object.isFrozen(preset.requires), `preset "${preset.id}" requires must be frozen`);
    }
    for (const feature of STARTER_FEATURES) {
      assert.ok(Object.isFrozen(feature), `feature "${feature.id}" must be frozen`);
      if (feature.templates !== undefined) {
        assert.ok(Object.isFrozen(feature.templates), `feature "${feature.id}" templates frozen`);
        assert.ok(
          Object.isFrozen(feature.templates.files),
          `feature "${feature.id}" template files frozen`,
        );
      }
    }
  });

  it('declares the blog preset with the blog and media features and no plugin manager', () => {
    const features = featuresFor('blog');
    assert.ok(!features.includes('plugin-manager'));
    assert.ok(features.includes('blog'));
    assert.ok(features.includes('media'));
  });

  it('declares the saas preset with the tenancy and flags features', () => {
    const features = featuresFor('saas');
    assert.ok(features.includes('tenancy'));
    assert.ok(features.includes('flags'));
  });

  it('declares neither blog, media, nor tenancy features for the admin preset', () => {
    const features = featuresFor('admin');
    assert.ok(!features.includes('blog'));
    assert.ok(!features.includes('media'));
    assert.ok(!features.includes('tenancy'));
    assert.ok(!features.includes('plugin-manager'));
  });

  it('resolves each preset to its historical file count', async () => {
    assert.equal(await fileCountFor({}), 37); // default -> starter
    assert.equal(await fileCountFor({ starter: true }), 37);
    assert.equal(await fileCountFor({ admin: true }), 56);
    assert.equal(await fileCountFor({ blog: true }), 58);
    assert.equal(await fileCountFor({ saas: true }), 57);
    assert.equal(await fileCountFor({ cli: true }), 8);
  });

  it('resolves each flag form to its preset id', () => {
    const cases: Array<{ flags: Parameters<typeof resolveStarterPreset>[0]; id: string }> = [
      { flags: { starter: true }, id: 'starter' },
      { flags: { admin: true }, id: 'admin' },
      { flags: { blog: true }, id: 'blog' },
      { flags: { saas: true }, id: 'saas' },
      { flags: { cli: true }, id: 'cli' },
      { flags: {}, id: 'starter' },
    ];
    for (const { flags, id } of cases) {
      const resolution = resolveStarterPreset(flags);
      assert.equal(resolution.ok, true, `flags for "${id}" must resolve`);
      if (resolution.ok) {
        assert.equal(resolution.preset.id, id);
        const expectedKind = id === 'cli' ? 'cli' : id === 'starter' ? 'static' : 'web';
        assert.equal(resolution.preset.kind, expectedKind);
      }
    }
  });

  it('declares a database config only for the web presets', () => {
    for (const preset of STARTER_PRESETS) {
      const hasMigration = resolveStarterFeatures(preset).some(
        (feature) => feature.databaseConfig !== undefined,
      );
      assert.equal(hasMigration, preset.kind === 'web', `preset "${preset.id}" migration mismatch`);
    }
  });

  it('generates every preset locked, with no managed plugin policy', async () => {
    for (const preset of STARTER_PRESETS) {
      assert.equal('managedPlugins' in preset, false, preset.id);
      const features = resolveStarterFeatures(preset);
      for (const feature of features) {
        assert.equal(
          feature.dependencies?.['@jsails/admin-plugin-manager'],
          undefined,
          `${preset.id}/${feature.id}`,
        );
      }
    }
    for (const options of [{}, { admin: true }, { blog: true }, { saas: true }, { cli: true }]) {
      const { files } = await createStarterFiles(options);
      for (const [key, contents] of Object.entries(files)) {
        assert.doesNotMatch(contents, /__JSAILS_MANAGED_PLUGINS__/, key);
      }
      const appConfig = file(files, 'jsails.app.js');
      assert.doesNotMatch(
        appConfig,
        /^\s*enabled:|managed: true|mode: 'managed'/m,
        JSON.stringify(options),
      );
      const pkg = JSON.parse(file(files, 'package.json')) as {
        dependencies?: Record<string, string>;
      };
      assert.equal(pkg.dependencies?.['@jsails/admin-plugin-manager'], undefined);
      const database = files['jsails.database.js'];
      if (database !== undefined) {
        assert.doesNotMatch(database, /pluginStateEntities|plugins\.managed/);
      }
    }
  });

  it('still enables package-imported plugins through plugins.use', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const appConfig = file(files, 'jsails.app.js');
    const pkg = JSON.parse(file(files, 'package.json')) as {
      dependencies: Record<string, string>;
    };
    assert.match(appConfig, /'@jsails\/auth'/);
    assert.doesNotMatch(appConfig, /^\s*enabled:/m);
    assert.equal(pkg.dependencies['@jsails/auth'], '^1.0.0');
  });

  it('reports a conflicting flag combination through resolveStarterPreset', () => {
    const resolution = resolveStarterPreset({ admin: true, blog: true });
    assert.equal(resolution.ok, false);
    if (!resolution.ok) {
      assert.match(resolution.message, /conflict/);
    }
  });

  it('defaults to the starter preset when no shape flag is given', () => {
    const resolution = resolveStarterPreset({});
    assert.equal(resolution.ok, true);
    if (resolution.ok) {
      assert.equal(resolution.preset.id, 'starter');
      assert.equal(resolution.preset.kind, 'static');
    }
  });
});

/**
 * Guards the template trees against silent lint/format regression: the starter
 * ships these files verbatim to every user, so every code template must be
 * covered by the repo's ESLint and Prettier configuration. If a future change
 * adds a template in a language the tooling does not cover (or re-adds a
 * `templates/**` ignore), this fails instead of shipping unlinted code.
 */
describe('template lint/format coverage', () => {
  /**
   * Code extensions under `templates/` the tooling is known to cover. `.template`
   * is a suffix, not a language: a file's language is the extension before it
   * (`pages/index.tsx.template` is TSX). `css`/`json` are Prettier-only (ESLint
   * does not lint them); `ts`/`tsx`/`js`/`mjs` are covered by both; `jsails`
   * is formatted by Prettier's `vue` parser and linted by the `sfc-lint` gate
   * (`scripts/sfc-lint.mjs`), which lints the generated starter.
   */
  const PRETTIER_CODE_EXTENSIONS = new Set(['ts', 'tsx', 'js', 'mjs', 'css', 'json', 'jsails']);
  const ESLINT_CODE_EXTENSIONS = new Set(['ts', 'tsx', 'js', 'mjs']);

  /**
   * Template basenames that are deliberately NOT code and are narrow-excluded
   * by config: dotfiles without a code language, `.env.*`, and Markdown.
   */
  const NON_CODE_TEMPLATES = new Set([
    '.gitignore',
    '.env.auth.example',
    'README.md',
    'about.md',
    'islands-without-the-framework-tax.md',
    'static-sites-with-typed-content.md',
    'why-we-built-jsails.md',
  ]);

  /** Every file under a directory, relative to the package root. */
  function walk(dir: string): string[] {
    return readdirSync(join(PACKAGE_ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
      const rel = `${dir}/${entry.name}`;
      return entry.isDirectory() ? walk(rel) : [rel];
    });
  }

  /** A template basename with the `.template` suffix stripped. */
  function baseName(rel: string): string {
    const name = rel.split('/').pop() ?? rel;
    return name.endsWith('.template') ? name.slice(0, -'.template'.length) : name;
  }

  it('every template is either a known non-code file or a tooling-covered code language', () => {
    const templates = walk('templates');
    const uncovered = templates.filter((rel) => {
      if (NON_CODE_TEMPLATES.has(baseName(rel))) return false;
      const ext = baseName(rel).split('.').pop();
      return ext === undefined || !PRETTIER_CODE_EXTENSIONS.has(ext);
    });
    assert.deepEqual(
      uncovered,
      [],
      `templates with an uncovered extension — add them to the linter/formatter config or the non-code list: ${uncovered.join(', ')}`,
    );
  });

  it('the top-level eslint ignores do not blanket-ignore the templates tree', () => {
    // The regression: a `'templates/**'` entry in the first (top-level) `ignores`
    // array silently un-lints every template. The type-checked blocks legitimately
    // ignore `templates/**` (no tsconfig covers them), so only the top-level array
    // is checked — it precedes the first `configs.recommendedTypeChecked` spread.
    const eslintConfig = readFileSync(join(REPO_ROOT, 'eslint.config.mjs'), 'utf8');
    const head = eslintConfig.slice(0, eslintConfig.indexOf('configs.recommendedTypeChecked'));
    assert.doesNotMatch(head, /'templates\/\*\*'/);
  });

  it('prettier does not blanket-ignore template files', () => {
    const prettierIgnore = readFileSync(join(REPO_ROOT, '.prettierignore'), 'utf8');
    assert.doesNotMatch(prettierIgnore, /^\s*\*\.template\s*$/m);
    assert.doesNotMatch(prettierIgnore, /^\s*templates\/\*\*\/\*\.template\s*$/m);
  });

  it('the prettier config declares a parser override for every templated code extension', () => {
    // Prettier infers language by extension; a `foo.tsx.template` file is not
    // recognized as TSX, so a `.prettierrc.json` override must map it explicitly.
    const prettierrc = JSON.parse(readFileSync(join(REPO_ROOT, '.prettierrc.json'), 'utf8')) as {
      overrides?: { files: string }[];
    };
    const overrides = (prettierrc.overrides ?? []).map((o) => o.files).join('\n');
    for (const ext of ['ts', 'tsx', 'js', 'mjs', 'json']) {
      assert.match(
        overrides,
        new RegExp(`\\*\\.${ext}\\.template`),
        `.prettierrc.json must map .${ext}.template to a parser`,
      );
    }
  });

  it('the eslint config declares globs for every covered template code language', () => {
    // The historical miss was JS templates (`.js.template`/`.mjs.template`):
    // they end in `.template`, so no `.ts`/`.tsx` glob matched and ESLint
    // reported "ignored because no matching configuration". Assert the config
    // itself carries a glob for each ESLint-covered language so the miss cannot return.
    const eslintConfig = readFileSync(join(REPO_ROOT, 'eslint.config.mjs'), 'utf8');
    for (const ext of ESLINT_CODE_EXTENSIONS) {
      assert.match(
        eslintConfig,
        new RegExp(`templates/\\*\\*/\\*\\.${ext}`),
        `eslint.config.mjs must declare a templates glob for .${ext}`,
      );
    }
  });
});

const WEB_SHAPES = [{ admin: true }, { blog: true }, { saas: true }] as const;

describe('starter security defaults', () => {
  it('gates the admin panel on the admin role in every web preset', async () => {
    for (const shape of WEB_SHAPES) {
      const { files } = await createStarterFiles(shape);
      const appConfig = file(files, 'jsails.app.js');
      assert.match(appConfig, /import \{ adminOnly \} from '@jsails\/auth';/);
      assert.match(appConfig, /authorize: adminOnly,/);
      assert.doesNotMatch(appConfig, /authorize: \(session\) => session !== null/);
      assert.doesNotMatch(appConfig, /ADMIN_EMAILS|isAdminSession/);
      // The guide and README name the way to make the first admin.
      assert.match(appConfig, /npm run user:create -- you@example\.com '<password>' --role admin/);
      assert.match(file(files, 'auth/README.md'), /--role admin/);
    }
  });

  it('takes the actor from the auth plugin, with no identity seam of its own', async () => {
    for (const shape of WEB_SHAPES) {
      const { files } = await createStarterFiles(shape);
      const appConfig = file(files, 'jsails.app.js');
      // One Better Auth instance: no second memoized instance, no extra pool,
      // and no app-level resolver or bridge extension beside the plugin's
      // authenticator.
      assert.doesNotMatch(appConfig, /createAuth|disposeCachedAuth|resolveSessionFromRequest/);
      assert.doesNotMatch(appConfig, /resolveSession|authSessions|extensions:/);
      assert.match(appConfig, /authenticatorToken/);
      // Every reader of who the request acts for reads `context.actor`.
      for (const path of ['api/me.ts', 'pages/dashboard.tsx', 'pages/device.tsx']) {
        const source = file(files, path);
        assert.match(source, /isUser\(/, path);
        assert.doesNotMatch(source, /context\.session/, path);
      }
    }
  });

  it('reuses the auth plugin instance for device approval instead of building a second one', async () => {
    for (const shape of WEB_SHAPES) {
      const { files } = await createStarterFiles(shape);
      const device = file(files, 'pages/device.tsx');
      assert.doesNotMatch(device, /createAuth/);
      assert.match(device, /services\.get\(authServiceToken\)\.getAuth\(\)/);
    }
  });

  it('turns self-registration on and ships no dead password-reset page', async () => {
    for (const shape of WEB_SHAPES) {
      const { files } = await createStarterFiles(shape);
      const appConfig = file(files, 'jsails.app.js');
      assert.match(appConfig, /\['@jsails\/auth', \{ registration: \{ enabled: true \} \}\]/);
      assert.ok(file(files, 'pages/register.tsx').length > 0);
      assert.ok(file(files, 'ui/register-form.tsx').length > 0);
      assert.equal(files['pages/reset-password.tsx'], undefined);
      assert.equal(files['ui/reset-password.tsx'], undefined);
      const login = file(files, 'pages/login.tsx');
      assert.match(login, /href="\/register"/);
      assert.doesNotMatch(login, /reset-password/);
      assert.doesNotMatch(file(files, 'client/main.tsx'), /reset-password|UiResetForm/);
      assert.match(file(files, 'test/auth.test.ts'), /'\/api\/register'/);
    }
  });

  it('grants every blog admin plugin an explicit admin-only gate and installs nothing from the admin', async () => {
    const { files } = await createStarterFiles({ blog: true });
    const appConfig = file(files, 'jsails.app.js');
    assert.match(appConfig, /withAdminAuthorize\(plugin, adminOnly\)/);
    const code = appConfig.replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /allowUnverified|authorizeInstall|installer:/);
  });

  it('limits credential routes with the auth plugin presets in every web preset', async () => {
    for (const shape of WEB_SHAPES) {
      const { files } = await createStarterFiles(shape);
      const appConfig = file(files, 'jsails.app.js');
      // No `rateLimits` is passed, so the plugin's presets (failures per
      // account and client address, per account, and attempts per address)
      // apply. `@jsails/cache` provides the store they are counted in.
      assert.match(appConfig, /\['@jsails\/auth', \{ registration: \{ enabled: true \} \}\]/);
      const code = appConfig.replace(/^\s*\/\/.*$/gm, '');
      assert.doesNotMatch(code, /rateLimit/);
      assert.doesNotMatch(code, /MemoryCacheStore/);
      assert.match(code, /'@jsails\/cache'/);
      assert.match(appConfig, /carry the plugin's rate\n/);
      // An empty PUBLIC_ORIGIN (an unset Compose interpolation) is treated as unset.
      assert.match(appConfig, /process\.env\.PUBLIC_ORIGIN \|\| undefined/);
    }
  });

  it('says that anyone can lock password sign-in for an account, and what still works', async () => {
    for (const shape of WEB_SHAPES) {
      const { files } = await createStarterFiles(shape);
      for (const key of ['jsails.app.js', 'auth/README.md', 'AGENTS.md']) {
        const text = file(files, key).replace(/\s+(?:\/\/ )?/g, ' ');
        assert.doesNotMatch(text, /stranger cannot lock|stops a stranger locking/, key);
        assert.match(text, /locks its password sign-in for an hour/, key);
        assert.match(text, /password reset does not lift it/, key);
        assert.match(text, /[Mm]agic links/, key);
      }
    }
  });

  it('documents that no sign-up can grant the admin role', async () => {
    for (const shape of WEB_SHAPES) {
      const { files } = await createStarterFiles(shape);
      const guide = file(files, 'AGENTS.md');
      assert.match(guide, /no sign-up or profile\s+endpoint can write/);
      assert.doesNotMatch(guide, /whoever registers a listed address/);
      for (const key of ['jsails.app.js', 'auth/README.md']) {
        const contents = file(files, key);
        assert.match(contents, /npm run user:create/, key);
        assert.match(contents, /setUserRole/, key);
      }
    }
  });

  it('forwards TENANT_ROOT_DOMAIN on deploy only for the saas preset', async () => {
    const saas = file((await createStarterFiles({ saas: true })).files, 'jamal.config.ts');
    assert.match(
      saas,
      /TENANT_ROOT_DOMAIN: \{ value: secret\('TENANT_ROOT_DOMAIN'\), clear: true \},/,
    );
    for (const shape of [{ admin: true }, { blog: true }] as const) {
      const jamal = file((await createStarterFiles(shape)).files, 'jamal.config.ts');
      assert.doesNotMatch(jamal, /TENANT_ROOT_DOMAIN/);
    }
    for (const shape of WEB_SHAPES) {
      const jamal = file((await createStarterFiles(shape)).files, 'jamal.config.ts');
      assert.doesNotMatch(jamal, /__JSAILS_/);
    }
  });

  it('forwards the public origin on deploy so production cookies are Secure', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const jamal = file(files, 'jamal.config.ts');
    assert.match(jamal, /BETTER_AUTH_URL: \{ value: secret\('PUBLIC_ORIGIN'\), clear: true \}/);
    assert.match(jamal, /PUBLIC_ORIGIN: \{ value: secret\('PUBLIC_ORIGIN'\), clear: true \}/);
    assert.doesNotMatch(jamal, /ADMIN_EMAILS/);
  });

  it('never tells a generated app that `.env` is not loaded', async () => {
    for (const shape of WEB_SHAPES) {
      const { files } = await createStarterFiles(shape);
      for (const [key, contents] of Object.entries(files)) {
        if (key === 'AGENTS.md') continue;
        assert.doesNotMatch(
          contents,
          /never (auto-)?loads? (a )?`?\.env|does not auto-load|NOT auto-load|never loads `\.env`/i,
          `${key} must not claim .env is never loaded`,
        );
      }
    }
  });

  it('runs db:push through node and the jsails bin entry, never a .cmd shim', async () => {
    const { files } = await createStarterFiles({ admin: true });
    const dbPush = file(files, 'scripts/db-push.mjs');
    assert.doesNotMatch(dbPush, /jsails\.cmd/);
    assert.match(dbPush, /spawnSync\(process\.execPath, \[cli, 'db:push'/);
    assert.match(dbPush, /require\.resolve\('jsails\/package\.json'\)/);
  });

  it('ships no managed plugin mode or plugin manager in any web preset', async () => {
    for (const options of [{ admin: true }, { saas: true }, { blog: true }] as const) {
      const appConfig = file((await createStarterFiles(options)).files, 'jsails.app.js');
      assert.doesNotMatch(appConfig, /managed: true/);
      assert.doesNotMatch(appConfig, /pluginManagerAdmin/);
      assert.doesNotMatch(appConfig, /createPluginInstaller/);
      assert.doesNotMatch(appConfig, /clientAddress/);
      assert.match(appConfig, /JSAILS_TRUSTED_PROXIES/);
    }
  });

  it('states no database, session or identity key in any preset config', async () => {
    for (const options of [{}, { cli: true }, ...WEB_SHAPES]) {
      const appConfig = file((await createStarterFiles(options)).files, 'jsails.app.js');
      // Two spaces deep is the config's own level; a plugin's options are deeper.
      assert.doesNotMatch(
        appConfig,
        /^ {2}(?:database|dataSource|session|resolveSession|identity)\b/m,
      );
    }
  });

  it('leaves the trusted-proxy count to jamal deploy in every web preset', async () => {
    for (const options of WEB_SHAPES) {
      const { files } = await createStarterFiles(options);
      // jamal derives the setting from the proxies it deploys and refuses a
      // hand-written one; an app config that stated trustedProxies would win
      // over it and break the moment the topology changed.
      const jamal = file(files, 'jamal.config.ts');
      const env = /\n  env: \{([\s\S]*?)\n  \},/.exec(jamal)?.[1] ?? '';
      assert.ok(env.includes('PUBLIC_ORIGIN'), JSON.stringify(options));
      assert.doesNotMatch(env, /JSAILS_TRUSTED_PROXIES/, JSON.stringify(options));
      assert.match(jamal, /^ {2}\/\/ proxy: \{ forwardHeaders: true, upstreamCidrs: \[.+\] \},$/m);
      assert.doesNotMatch(file(files, 'jsails.app.js'), /trustedProxies:/, JSON.stringify(options));
    }
  });

  it('teaches the same first run in auth/README.md as the guide', async () => {
    for (const options of WEB_SHAPES) {
      const readme = file((await createStarterFiles(options)).files, 'auth/README.md');
      const setup = readme.slice(readme.indexOf('## One-time setup'), readme.indexOf('## How'));
      const order = [
        'cp .env.auth.example .env',
        'JSAILS_COMPONENT_SECRET=',
        'DATABASE_ROOT_PASSWORD=',
        'npx jsails jamal up',
        'npm run build',
        'npm run db:push',
        'npm run auth:migrate',
        'npm run user:create',
        'npm run dev',
      ];
      let previous = -1;
      for (const step of order) {
        const index = setup.indexOf(step, previous + 1);
        assert.ok(index > previous, `${step} must follow the previous step`);
        previous = index;
      }
      assert.doesNotMatch(readme, /clientAddress/);
    }
  });

  it('leaves the public blog create route unmounted', async () => {
    const { files } = await createStarterFiles({ blog: true });
    const appConfig = file(files, 'jsails.app.js');
    assert.doesNotMatch(appConfig, /createRoute:/);
  });
});

describe('first-party package ranges', () => {
  it('derives the preset range from the framework major version', () => {
    const major = FRAMEWORK_VERSION.split('.')[0];
    assert.equal(FIRST_PARTY_PACKAGE_RANGE, `^${major}.0.0`);
  });

  it('declares no first-party version in a template package.json', () => {
    for (const base of ['starter', 'starter-web', 'starter-cli']) {
      const manifest = JSON.parse(
        readFileSync(join(PACKAGE_ROOT, 'templates', base, 'package.json.template'), 'utf8'),
      ) as { dependencies?: Record<string, string> };
      for (const name of Object.keys(manifest.dependencies ?? {})) {
        assert.ok(!name.startsWith('@jsails/'), `${base} template pins ${name}`);
      }
    }
  });

  it('the static preset depends on @jsails/content at the shared range', async () => {
    const { files } = await createStarterFiles();
    const pkg = JSON.parse(file(files, 'package.json')) as {
      dependencies: Record<string, string>;
    };
    assert.equal(pkg.dependencies['@jsails/content'], FIRST_PARTY_PACKAGE_RANGE);
  });

  it('every workspace names first-party packages with the shared caret range', () => {
    const workspaces = [PACKAGE_ROOT];
    for (const dir of readdirSync(join(REPO_ROOT, 'packages'))) {
      workspaces.push(join(REPO_ROOT, 'packages', dir));
    }
    for (const workspace of workspaces) {
      let manifest: Record<string, unknown>;
      try {
        manifest = JSON.parse(readFileSync(join(workspace, 'package.json'), 'utf8')) as Record<
          string,
          unknown
        >;
      } catch {
        continue;
      }
      // A workspace on `jsails/internal` or `jsails/build` pins the kernel to the exact lockstep
      // version instead (the declared-deps gate holds the pin).
      const kernelRange = importsLockstepSubpath(join(workspace, 'src'))
        ? FRAMEWORK_VERSION
        : FIRST_PARTY_PACKAGE_RANGE;
      for (const field of ['dependencies', 'peerDependencies', 'devDependencies']) {
        const group = (manifest[field] ?? {}) as Record<string, string>;
        for (const [name, range] of Object.entries(group)) {
          if (name !== 'jsails' && !name.startsWith('@jsails/')) continue;
          const expected = name === 'jsails' ? kernelRange : FIRST_PARTY_PACKAGE_RANGE;
          assert.equal(
            range,
            expected,
            `${String(manifest.name)} ${field}.${name} must be ${expected}`,
          );
        }
      }
    }
  });

  it('every preset @jsails dependency range is satisfied by the workspace package and the framework', () => {
    assert.ok(satisfiesRange(FRAMEWORK_VERSION, FIRST_PARTY_PACKAGE_RANGE));
    const packagesDir = join(REPO_ROOT, 'packages');
    const versions = new Map<string, string>();
    for (const dir of readdirSync(packagesDir)) {
      let manifest: { name?: unknown; version?: unknown };
      try {
        manifest = JSON.parse(readFileSync(join(packagesDir, dir, 'package.json'), 'utf8')) as {
          name?: unknown;
          version?: unknown;
        };
      } catch {
        continue;
      }
      if (typeof manifest.name === 'string' && typeof manifest.version === 'string') {
        versions.set(manifest.name, manifest.version);
      }
    }
    for (const feature of STARTER_FEATURES) {
      for (const [name, range] of Object.entries(feature.dependencies ?? {})) {
        const version = versions.get(name);
        assert.ok(version !== undefined, `${name} is not a workspace package`);
        assert.equal(range, FIRST_PARTY_PACKAGE_RANGE);
        assert.ok(satisfiesRange(version, range), `${name}@${version} does not satisfy ${range}`);
      }
    }
  });
});

describe('createStarterFiles: production image', () => {
  it('gives every server-rendered preset the image make:dockerfile renders', async () => {
    for (const preset of ['admin', 'blog', 'saas'] as const) {
      const { files } = await createStarterFiles({ [preset]: true });
      assert.equal(file(files, 'Dockerfile'), renderAppDockerfile(), preset);
      assert.equal(file(files, '.dockerignore'), renderAppDockerignore(), preset);
      assert.match(file(files, 'AGENTS.md'), /make:dockerfile --force/, preset);
    }
  });

  it('ships no image with the static and CLI presets, which jamal does not deploy', async () => {
    for (const options of [{}, { cli: true }]) {
      const { files } = await createStarterFiles(options);
      assert.equal(files['Dockerfile'], undefined);
      assert.equal(files['.dockerignore'], undefined);
    }
  });

  it('declares the image from the web-base feature only', () => {
    const owners = STARTER_FEATURES.filter((feature) => feature.productionImage === true);
    assert.deepEqual(
      owners.map((feature) => feature.id),
      ['web-base'],
    );
  });

  it("mounts a storage volume at the image's one writable directory", async () => {
    const { files } = await createStarterFiles({ admin: true });
    assert.match(
      file(files, 'jamal.config.ts'),
      /^ {2}volumes: \{ storage: '\/app\/storage' \},$/m,
    );
    assert.match(file(files, 'Dockerfile'), /^WORKDIR \/app$/m);
    assert.match(file(files, 'Dockerfile'), /^RUN install -d -o node -g node storage$/m);
  });
});
