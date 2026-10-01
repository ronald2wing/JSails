/**
 * Static site generation tests.
 *
 * Page fixtures are real compiled ESM modules written to a temp directory and
 * imported through Node's normal loader with an absolute file URL to the
 * repository's built JSX runtime. Nothing here starts a server, an ORM, or a
 * queue; rendering, escaping, and asset copying all run in-process.
 */

import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';

import { createAssetIndex, type AssetIndex } from '../../src/assets/asset-index.js';
import type { PageRenderer } from '../../src/contracts/render.js';
import {
  createServiceToken,
  runExtensions,
  type ServiceRegistry,
} from '../../src/extensions/index.js';
import {
  generateStaticSite,
  StaticSiteError,
  type GenerateStaticSiteResult,
} from '../../src/pages/static-site/index.js';
import {
  assertNoSymlinkAncestors,
  isOperatingSystemLink,
  systemDirectoryPath,
  type SystemLinkFacts,
} from '../../src/pages/static-site/write.js';
import { OutputRegistry } from '../../src/pages/static-site/plan.js';
import type { RouteManifest, RouteManifestEntry } from '../../src/routing/routes.js';
import { importFile } from '../../src/support/project-paths.server.js';
import { documentOutcome } from '../../src/pages/page.js';
import { fileModule } from '../fixtures/route-sources.js';

const root = mkdtempSync(join(tmpdir(), 'jsails-static-site-'));

after(() => {
  rmSync(root, { recursive: true, force: true });
});

const runtimeUrl = new URL('../../src/jsx/jsx-runtime.js', import.meta.url).href;
const apiUrl = new URL('../../src/api/index.js', import.meta.url).href;

let sequence = 0;
/** Write a unique compiled ESM fixture and return its absolute path. */
function writeModule(source: string): string {
  const file = join(root, `module-${sequence++}.js`);
  writeFileSync(file, source);
  return file;
}

/** Create an isolated directory for one test case. */
/** The asset index of one public directory, as an application builds it. */
function publicIndex(dir: string): Promise<AssetIndex> {
  return createAssetIndex({ roots: [{ dir }] });
}

function caseDir(): string {
  return mkdtempSync(join(root, 'case-'));
}

function pageEntry(
  route: string,
  file: string,
  dynamic = false,
  params: string[] = [],
  catchAll = false,
): RouteManifestEntry {
  return { kind: 'page', route, ...fileModule(file), dynamic, catchAll, params };
}

function apiEntry(route: string, file: string): RouteManifestEntry {
  return { kind: 'api', route, ...fileModule(file), dynamic: false, catchAll: false, params: [] };
}

function manifestOf(entries: RouteManifestEntry[]): RouteManifest {
  return {
    entries,
    byRoute: new Map(entries.map((entry) => [entry.route, entry])),
  };
}

const jsx = (children: string): string => `import { jsx } from ${JSON.stringify(runtimeUrl)};
export default function Page() { return jsx('div', { children: ${JSON.stringify(children)} }); }
`;

describe('generateStaticSite', () => {
  it('renders static and dynamic pages, copies assets, skips API, and rebuilds its own output', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const pub = join(base, 'public');
    mkdirSync(join(pub, 'assets'), { recursive: true });

    const home = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export default function Page() { return jsx('h1', { children: 'Home' }); }
      `,
    );
    const post = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export function load(context) { return { slug: context.params.slug }; }
       export const getStaticPaths = () => [{ slug: 'a' }, { slug: 'b' }];
       export default function Page({ slug }) { return jsx('p', { children: 'post ' + slug }); }
      `,
    );
    writeFileSync(join(pub, 'robots.txt'), 'User-agent: *\n');
    writeFileSync(join(pub, 'assets', 'app.css'), 'body{color:red}');

    const manifest = manifestOf([
      pageEntry('/', home),
      pageEntry('/blog/:slug', post, true, ['slug']),
      apiEntry('/api/ping', join(base, 'api-ping.js')),
    ]);

    const first: GenerateStaticSiteResult = await generateStaticSite({
      root,
      manifest,
      outDir: out,
      assets: await publicIndex(pub),
      baseUrl: 'https://example.com',
    });

    assert.deepEqual(Object.keys(first).sort(), [
      'copied',
      'liveOnly',
      'notFound',
      'raw',
      'redirects',
      'skipped',
      'written',
    ]);
    assert.deepEqual(first.redirects, []);
    assert.deepEqual(first.notFound, []);
    assert.deepEqual(first.skipped, ['/api/ping']);
    assert.deepEqual(first.liveOnly, []);
    assert.deepEqual(first.written, [
      join(out, 'index.html'),
      join(out, 'blog', 'a', 'index.html'),
      join(out, 'blog', 'b', 'index.html'),
    ]);
    assert.deepEqual(first.copied, [join(out, 'assets', 'app.css'), join(out, 'robots.txt')]);
    assert.deepEqual(first.raw, []);

    assert.match(readFileSync(join(out, 'index.html'), 'utf8'), /<h1>Home<\/h1>/);
    assert.match(readFileSync(join(out, 'blog', 'a', 'index.html'), 'utf8'), /<p>post a<\/p>/);
    assert.match(readFileSync(join(out, 'blog', 'b', 'index.html'), 'utf8'), /<p>post b<\/p>/);
    assert.equal(readFileSync(join(out, 'robots.txt'), 'utf8'), 'User-agent: *\n');

    // The second build replaces a directory this build itself owns.
    const second = await generateStaticSite({
      root,
      manifest,
      outDir: out,
      assets: await publicIndex(pub),
      baseUrl: 'https://example.com',
    });
    assert.deepEqual(second.written, first.written);
    assert.match(readFileSync(join(out, 'blog', 'a', 'index.html'), 'utf8'), /<p>post a<\/p>/);
  });

  it('writes Unicode and space parameters to user-friendly directories', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const post = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export const getStaticPaths = () => [{ slug: 'café' }, { slug: 'hello world' }];
       export function load(context) { return { slug: context.params.slug }; }
       export default function Page({ slug }) { return jsx('p', { children: slug }); }
      `,
    );

    const result = await generateStaticSite({
      root,
      manifest: manifestOf([pageEntry('/blog/:slug', post, true, ['slug'])]),
      outDir: out,
    });

    assert.deepEqual(result.written, [
      join(out, 'blog', 'café', 'index.html'),
      join(out, 'blog', 'hello world', 'index.html'),
    ]);
    assert.match(readFileSync(join(out, 'blog', 'café', 'index.html'), 'utf8'), /café/);
    assert.match(
      readFileSync(join(out, 'blog', 'hello world', 'index.html'), 'utf8'),
      /hello world/,
    );
  });

  it('builds request URLs from baseUrl and rejects non-http(s) values', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const file = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export default function Page(_props, context) { return jsx('span', { children: context.url.origin }); }
      `,
    );
    const manifest = manifestOf([pageEntry('/', file)]);

    await generateStaticSite({
      root,
      manifest,
      outDir: out,
      baseUrl: 'https://example.com',
    });
    assert.match(readFileSync(join(out, 'index.html'), 'utf8'), /https:\/\/example\.com/);

    await assert.rejects(
      () =>
        generateStaticSite({
          root,
          manifest,
          outDir: join(base, 'other'),
          baseUrl: 'ftp://example.com',
        }),
      (error: unknown) => error instanceof StaticSiteError && /http or https/.test(error.message),
    );
    assert.equal(existsSync(join(base, 'other')), false);
  });

  it('escapes rendered text through Preact rather than a bespoke escaper', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const file = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export function load() { return { text: "<script>alert('x')</script>" }; }
       export default function Page({ text }) { return jsx('div', { children: text }); }
      `,
    );

    await generateStaticSite({
      root,
      manifest: manifestOf([pageEntry('/', file)]),
      outDir: out,
    });
    const html = readFileSync(join(out, 'index.html'), 'utf8');
    assert.match(html, /&lt;script>alert\('x'\)&lt;\/script>/);
    assert.doesNotMatch(html, /<script>alert/);
  });

  it('never writes a page only the live server answers', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const api = JSON.stringify(apiUrl);
    const runtime = JSON.stringify(runtimeUrl);
    const gated = writeModule(
      `import { jsx } from ${runtime};
       import { definePage } from ${api};
       export const route = definePage('/reports', {
         access: ({ actor }) => actor.roles?.includes('admin') === true,
       });
       export function load() { return { secret: 'TOP-SECRET-REPORT' }; }
       export default function Page({ secret }) { return jsx('p', { children: secret }); }
      `,
    );
    // Gated and dynamic without getStaticPaths: left out before its paths are asked for.
    const gatedDynamic = writeModule(
      `import { definePage } from ${api};
       export const route = definePage('/reports/:id', { access: () => false });
       export default () => 'report';
      `,
    );
    const open = writeModule(
      `import { jsx } from ${runtime};
       import { definePage, publicAccess } from ${api};
       export const route = definePage('/about', { access: publicAccess('anyone may read it') });
       export default function Page() { return jsx('h1', { children: 'About' }); }
      `,
    );
    const streamOnly = writeModule(`export async function* stream() { yield '<p>live</p>'; }\n`);

    const result = await generateStaticSite({
      root,
      manifest: manifestOf([
        pageEntry('/reports', gated),
        pageEntry('/reports/:id', gatedDynamic, true, ['id']),
        pageEntry('/about', open),
        pageEntry('/feed', streamOnly),
      ]),
      outDir: out,
    });

    assert.deepEqual(result.liveOnly, ['/reports', '/reports/:id', '/feed']);
    assert.deepEqual(result.written, [join(out, 'about', 'index.html')]);
    assert.equal(existsSync(join(out, 'reports')), false);
    assert.equal(existsSync(join(out, 'feed')), false);
    assert.match(readFileSync(join(out, 'about', 'index.html'), 'utf8'), /<h1>About<\/h1>/);
  });

  it('fails before writing when a dynamic page lacks getStaticPaths', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const file = writeModule(jsx('x'));

    await assert.rejects(
      () =>
        generateStaticSite({
          root,
          manifest: manifestOf([pageEntry('/blog/:slug', file, true, ['slug'])]),
          outDir: out,
        }),
      (error: unknown) => error instanceof StaticSiteError && /getStaticPaths/.test(error.message),
    );
    assert.equal(existsSync(out), false);
  });

  it('rejects invalid and duplicate dynamic parameter records before writing', async () => {
    const base = caseDir();
    const out = join(base, 'out');

    const bad = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export const getStaticPaths = () => [{ slug: 7 }];
       export default function Page() { return jsx('p', { children: 'x' }); }
      `,
    );
    await assert.rejects(
      () =>
        generateStaticSite({
          root,
          manifest: manifestOf([pageEntry('/blog/:slug', bad, true, ['slug'])]),
          outDir: out,
        }),
      (error: unknown) =>
        error instanceof StaticSiteError && /must be a string/.test(error.message),
    );

    const dup = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export const getStaticPaths = () => [{ slug: 'a' }, { slug: 'a' }];
       export default function Page({ slug }) { return jsx('p', { children: slug }); }
      `,
    );
    await assert.rejects(
      () =>
        generateStaticSite({
          root,
          manifest: manifestOf([pageEntry('/blog/:slug', dup, true, ['slug'])]),
          outDir: out,
        }),
      (error: unknown) => error instanceof StaticSiteError && /collision/.test(error.message),
    );
    assert.equal(existsSync(out), false);
  });

  it('preserves a prior build when the next build fails to render', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const good = writeModule(jsx('stable'));
    const manifest = manifestOf([pageEntry('/', good)]);

    await generateStaticSite({ root, manifest, outDir: out });
    assert.match(readFileSync(join(out, 'index.html'), 'utf8'), /stable/);

    const boom = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export default function Page() { throw new Error('boom'); }
      `,
    );
    await assert.rejects(() =>
      generateStaticSite({
        root,
        manifest: manifestOf([pageEntry('/', boom)]),
        outDir: out,
      }),
    );
    assert.match(readFileSync(join(out, 'index.html'), 'utf8'), /stable/);
  });

  it('refuses a foreign non-empty output directory without touching it', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    mkdirSync(out);
    writeFileSync(join(out, 'keep.txt'), 'precious');
    const file = writeModule(jsx('x'));

    await assert.rejects(
      () =>
        generateStaticSite({
          root,
          manifest: manifestOf([pageEntry('/', file)]),
          outDir: out,
        }),
      (error: unknown) =>
        error instanceof StaticSiteError && /ownership marker/.test(error.message),
    );
    assert.equal(readFileSync(join(out, 'keep.txt'), 'utf8'), 'precious');
    assert.deepEqual(readdirSync(out), ['keep.txt']);
  });

  it('refuses a forged or truncated ownership marker without touching the directory', async () => {
    const file = writeModule(jsx('x'));

    for (const forged of ['{"generator":"other","version":1}\n', '{"generator":"jsails"']) {
      const base = caseDir();
      const out = join(base, 'out');
      mkdirSync(out);
      writeFileSync(join(out, '.jsails-static-site.json'), forged);
      writeFileSync(join(out, 'valuable.txt'), 'precious');

      await assert.rejects(
        () =>
          generateStaticSite({
            root,
            manifest: manifestOf([pageEntry('/', file)]),
            outDir: out,
          }),
        (error: unknown) =>
          error instanceof StaticSiteError && /ownership marker/.test(error.message),
      );
      assert.equal(readFileSync(join(out, 'valuable.txt'), 'utf8'), 'precious');
      assert.deepEqual(readdirSync(out).sort(), ['.jsails-static-site.json', 'valuable.txt']);
    }
  });

  it('rejects dot-prefixed dynamic parameters without writing a hidden page', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const file = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export const getStaticPaths = () => [{ slug: '.hidden' }];
       export default function Page() { return jsx('p', { children: 'x' }); }
      `,
    );

    await assert.rejects(() =>
      generateStaticSite({
        root,
        manifest: manifestOf([pageEntry('/p/:slug', file, true, ['slug'])]),
        outDir: out,
      }),
    );
    assert.equal(existsSync(out), false);
    assert.equal(existsSync(join(out, 'p', '.hidden', 'index.html')), false);
  });

  it('rejects public-asset collisions with rendered pages', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const pub = join(base, 'public');
    mkdirSync(pub);
    writeFileSync(join(pub, 'index.html'), 'taken');
    const file = writeModule(jsx('x'));

    await assert.rejects(
      async () =>
        generateStaticSite({
          root,
          manifest: manifestOf([pageEntry('/', file)]),
          outDir: out,
          assets: await publicIndex(pub),
        }),
      (error: unknown) => error instanceof StaticSiteError && /collision/.test(error.message),
    );
    assert.equal(existsSync(out), false);
  });

  it('skips hidden public files so secrets are not published', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const pub = join(base, 'public');
    mkdirSync(join(pub, '.well-known'), { recursive: true });
    writeFileSync(join(pub, '.env'), 'SECRET=1');
    writeFileSync(join(pub, '.well-known', 'security.txt'), 'Contact: x');
    writeFileSync(join(pub, 'ok.txt'), 'ok');
    const file = writeModule(jsx('x'));

    const result = await generateStaticSite({
      root,
      manifest: manifestOf([pageEntry('/', file)]),
      outDir: out,
      assets: await publicIndex(pub),
    });

    assert.deepEqual(result.copied, [
      join(out, '.well-known', 'security.txt'),
      join(out, 'ok.txt'),
    ]);
    assert.equal(existsSync(join(out, '.env')), false);
    assert.equal(existsSync(join(out, 'ok.txt')), true);
  });

  it('leaves symlinks in the public directory out of the export', async (t) => {
    if (process.platform === 'win32') return t.skip('symlinks need a privilege on Windows');
    const base = caseDir();
    const out = join(base, 'out');
    const pub = join(base, 'public');
    mkdirSync(pub);
    writeFileSync(join(base, 'target.css'), 'x');
    symlinkSync(join(base, 'target.css'), join(pub, 'linked.css'));
    writeFileSync(join(pub, 'ok.css'), 'ok');
    const file = writeModule(jsx('x'));

    const result = await generateStaticSite({
      root,
      manifest: manifestOf([pageEntry('/', file)]),
      outDir: out,
      assets: await publicIndex(pub),
    });
    assert.deepEqual(result.copied, [join(out, 'ok.css')]);
    assert.equal(existsSync(join(out, 'linked.css')), false);
  });

  it('rejects a symlinked output path ancestry below the root', async () => {
    const base = caseDir();
    const real = join(base, 'real');
    mkdirSync(real);
    const link = join(base, 'link');
    symlinkSync(real, link);
    const file = writeModule(jsx('x'));

    await assert.rejects(
      () =>
        generateStaticSite({
          root: base,
          manifest: manifestOf([pageEntry('/', file)]),
          outDir: join(link, 'out'),
        }),
      (error: unknown) =>
        error instanceof StaticSiteError &&
        error.code === 'unsafe_output_dir' &&
        error.message.includes(`"${link}" is a symlink`),
    );
    assert.equal(existsSync(join(real, 'out')), false);
  });

  // The operator's layout above the project (macOS /var -> /private/var, a
  // symlinked home) is not the project's to police; only what lies below the
  // root, or outside it, is written through untrusted.
  it('builds when the root or a directory above it is a symlink', async () => {
    const base = caseDir();
    const real = join(base, 'real');
    mkdirSync(join(real, 'project'), { recursive: true });
    const link = join(base, 'link');
    symlinkSync(real, link);
    const file = writeModule(jsx('through the link'));

    const viaParent = await generateStaticSite({
      root: join(link, 'project'),
      manifest: manifestOf([pageEntry('/', file)]),
      outDir: join(link, 'project', 'out'),
    });
    assert.deepEqual(viaParent.written, [join(link, 'project', 'out', 'index.html')]);
    assert.match(readFileSync(join(real, 'project', 'out', 'index.html'), 'utf8'), /through/);

    const projectLink = join(base, 'project-link');
    symlinkSync(join(real, 'project'), projectLink);
    const viaRoot = await generateStaticSite({
      root: projectLink,
      manifest: manifestOf([pageEntry('/', file)]),
      outDir: join(projectLink, 'site'),
    });
    assert.deepEqual(viaRoot.written, [join(projectLink, 'site', 'index.html')]);
  });

  it('checks an outDir outside the root from the directory they share', async () => {
    const base = caseDir();
    const project = join(base, 'project');
    mkdirSync(project);
    const real = join(base, 'real');
    mkdirSync(real);
    const link = join(base, 'elsewhere');
    symlinkSync(real, link);
    const file = writeModule(jsx('x'));

    await assert.rejects(
      () =>
        generateStaticSite({
          root: project,
          manifest: manifestOf([pageEntry('/', file)]),
          outDir: join(link, 'out'),
        }),
      (error: unknown) =>
        error instanceof StaticSiteError && error.message.includes(`"${link}" is a symlink`),
    );

    const sibling = await generateStaticSite({
      root: project,
      manifest: manifestOf([pageEntry('/', file)]),
      outDir: join(base, 'site'),
    });
    assert.deepEqual(sibling.written, [join(base, 'site', 'index.html')]);
  });

  it('trusts the working directory when no root is given', async (t) => {
    const base = caseDir();
    const real = join(base, 'real');
    mkdirSync(join(real, 'project'), { recursive: true });
    const link = join(base, 'link');
    symlinkSync(real, link);
    const file = writeModule(jsx('x'));
    const cwd = process.cwd();
    t.after(() => process.chdir(cwd));

    process.chdir(join(real, 'project'));
    const result = await generateStaticSite({
      manifest: manifestOf([pageEntry('/', file)]),
      outDir: 'out',
    });
    assert.deepEqual(result.written, [join(process.cwd(), 'out', 'index.html')]);

    await assert.rejects(
      () =>
        generateStaticSite({
          manifest: manifestOf([pageEntry('/', file)]),
          outDir: join(link, 'out'),
        }),
      (error: unknown) => error instanceof StaticSiteError && /is a symlink/.test(error.message),
    );
  });

  // The working directory is a real path, while an absolute outDir may be
  // spelled through a symlink above it (macOS os.tmpdir() under /var).
  it('trusts an outDir that reaches the root through another spelling', async (t) => {
    const base = caseDir();
    const real = join(base, 'real');
    mkdirSync(join(real, 'project'), { recursive: true });
    const link = join(base, 'link');
    symlinkSync(real, link);
    const file = writeModule(jsx('respelled'));

    const explicit = await generateStaticSite({
      root: join(real, 'project'),
      manifest: manifestOf([pageEntry('/', file)]),
      outDir: join(link, 'project', 'out'),
    });
    assert.deepEqual(explicit.written, [join(link, 'project', 'out', 'index.html')]);

    const cwd = process.cwd();
    t.after(() => process.chdir(cwd));
    process.chdir(join(link, 'project'));
    const implicit = await generateStaticSite({
      manifest: manifestOf([pageEntry('/', file)]),
      outDir: join(link, 'project', 'site'),
    });
    assert.deepEqual(implicit.written, [join(link, 'project', 'site', 'index.html')]);
    assert.match(readFileSync(join(real, 'project', 'site', 'index.html'), 'utf8'), /respelled/);
  });

  it('refuses a symlink that resolves above the root or back to it from inside', async () => {
    const base = caseDir();
    const project = join(base, 'project');
    mkdirSync(project);
    const up = join(base, 'up');
    symlinkSync(base, up);
    const self = join(project, 'self');
    symlinkSync(project, self);
    const file = writeModule(jsx('x'));

    for (const [link, outDir] of [
      [up, join(up, 'out')],
      [self, join(self, 'out')],
    ] as const) {
      await assert.rejects(
        () =>
          generateStaticSite({
            root: project,
            manifest: manifestOf([pageEntry('/', file)]),
            outDir,
          }),
        (error: unknown) =>
          error instanceof StaticSiteError && error.message.includes(`"${link}" is a symlink`),
      );
    }
    assert.equal(existsSync(join(base, 'out')), false);
    assert.equal(existsSync(join(project, 'out')), false);
  });

  // The operating system's own links (macOS /var and /tmp into /private) are
  // owned by the superuser; a test stands one in through isSystemLink.
  it('trusts a superuser-owned link outside the project, and no link inside it', () => {
    const base = caseDir();
    const project = join(base, 'project');
    mkdirSync(join(project, 'real'), { recursive: true });
    const systemReal = join(base, 'system-real');
    mkdirSync(systemReal);
    const system = join(base, 'system');
    symlinkSync(systemReal, system);
    const inside = join(project, 'link');
    symlinkSync(join(project, 'real'), inside);
    // The project reached through another link: its own link is still inside it.
    const alias = join(base, 'alias');
    symlinkSync(base, alias);
    const respelledRoot = join(alias, 'project');
    const everyLinkIsSystem = (): boolean => true;

    assert.doesNotThrow(() =>
      assertNoSymlinkAncestors(join(system, 'out'), project, everyLinkIsSystem),
    );
    assert.throws(
      () => assertNoSymlinkAncestors(join(system, 'out'), project),
      (error: unknown) => error instanceof StaticSiteError && error.message.includes(system),
      'a link the test user owns is not a system link',
    );
    for (const outDir of [join(inside, 'out'), join(respelledRoot, 'link', 'out')]) {
      assert.throws(
        () => assertNoSymlinkAncestors(outDir, project, everyLinkIsSystem),
        (error: unknown) => error instanceof StaticSiteError && /is a symlink/.test(error.message),
        outDir,
      );
    }
  });

  it("counts a link as the system's only when no one but the superuser could have made it", () => {
    const facts = (over: Partial<SystemLinkFacts> = {}): SystemLinkFacts => ({
      link: { uid: 0, isSymbolicLink: () => true },
      atFilesystemRoot: true,
      targetIsSystem: true,
      filesystemRoot: { uid: 0, mode: 0o40755 },
      platform: 'darwin',
      euid: 501,
      ...over,
    });
    assert.equal(isOperatingSystemLink(facts()), true, 'macOS /var');
    assert.equal(isOperatingSystemLink(facts({ platform: 'linux' })), true, 'usr-merged /bin');
    const refused: readonly [string, Partial<SystemLinkFacts>][] = [
      ['a link another user owns', { link: { uid: 501, isSymbolicLink: () => true } }],
      ['not a link', { link: { uid: 0, isSymbolicLink: () => false } }],
      // Below the top level ownership proves nothing: a hard link to a
      // root-owned symlink in a shared directory, a checkout root copied in,
      // a filesystem that reports every file as the superuser's.
      ['a link below the filesystem root', { atFilesystemRoot: false }],
      // An admin's /scratch -> /home/alice/s: alice can repoint or replace s.
      ['a link into a directory another user controls', { targetIsSystem: false }],
      ['a filesystem root another user owns', { filesystemRoot: { uid: 501, mode: 0o40755 } }],
      ['a world-writable root', { filesystemRoot: { uid: 0, mode: 0o41777 } }],
      ['a group-writable root', { filesystemRoot: { uid: 0, mode: 0o40775 } }],
      // A root build owns every link it could have made itself.
      ['a build running as the superuser', { euid: 0 }],
      ['a platform without user ids', { euid: undefined }],
      ['Windows, which reports no owners', { platform: 'win32' }],
    ];
    for (const [name, over] of refused) {
      assert.equal(isOperatingSystemLink(facts(over)), false, name);
    }
  });

  it(
    "counts a target as the system's only when no one but the superuser can change its path",
    { skip: process.platform === 'win32' ? 'Windows reports no owners' : false },
    () => {
      // The system's own directories hold nothing anyone else can replace.
      assert.equal(systemDirectoryPath('/usr'), true);
      const base = caseDir();
      mkdirSync(join(base, 'mine'));
      assert.equal(
        systemDirectoryPath(join(base, 'mine')),
        false,
        'a directory the test user owns',
      );
      symlinkSync(join(base, 'mine'), join(base, 'link'));
      assert.equal(systemDirectoryPath(join(base, 'link')), false, 'a path through a link');
      assert.equal(systemDirectoryPath(join(base, 'missing')), false, 'a missing path');
    },
  );

  it('rejects an empty or non-string root', async () => {
    const file = writeModule(jsx('x'));
    for (const bad of ['', 42]) {
      await assert.rejects(
        () =>
          generateStaticSite({
            root: bad as string,
            manifest: manifestOf([pageEntry('/', file)]),
            outDir: join(caseDir(), 'out'),
          }),
        { name: 'TypeError', message: 'root must be a non-empty string when provided' },
      );
    }
  });

  it('rejects traversal in dynamic parameter values', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const file = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export const getStaticPaths = () => [{ slug: '..' }];
       export default function Page() { return jsx('p', { children: 'x' }); }
      `,
    );

    await assert.rejects(() =>
      generateStaticSite({
        root,
        manifest: manifestOf([pageEntry('/p/:slug', file, true, ['slug'])]),
        outDir: out,
      }),
    );
    assert.equal(existsSync(out), false);
  });

  it('rejects an outDir that contains its source modules', async () => {
    const file = writeModule(jsx('x'));

    await assert.rejects(
      () =>
        generateStaticSite({
          root,
          manifest: manifestOf([pageEntry('/', file)]),
          outDir: dirname(file),
        }),
      (error: unknown) =>
        error instanceof StaticSiteError && /contain manifest module/.test(error.message),
    );
  });

  it('rejects an outDir that contains its not-found module', async () => {
    const page = writeModule(jsx('home'));
    const out = caseDir();
    const notFound = join(out, 'not-found.js');
    writeFileSync(notFound, jsx('lost'));

    await assert.rejects(
      () =>
        generateStaticSite({
          root,
          manifest: {
            ...manifestOf([pageEntry('/', page)]),
            notFound: [{ scope: '/', ...fileModule(notFound), layouts: [] }],
          },
          outDir: out,
        }),
      (error: unknown) =>
        error instanceof StaticSiteError && /contain manifest module/.test(error.message),
    );
    assert.equal(existsSync(notFound), true);
  });

  // --- Route group + nested layout static-export parity (Slice 4) ---
  // No production code change was needed: the layout chain folds inside the
  // renderer, and the static export already calls renderer.render with
  // staticMode:true.  These tests prove the integration.

  it('renders a page under a route group with nested layouts, outermost-first', async () => {
    const base = caseDir();
    const out = join(base, 'out');

    // Root layout: the outermost wrapper.
    const rootLayout = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export default function Layout({ children }) {
         return jsx('root-layout', { children });
       }
      `,
    );
    // Group layout: intermediary wrapper inside the root.
    const groupLayout = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export default function Layout({ children }) {
         return jsx('group-layout', { children });
       }
      `,
    );
    // Page under (marketing) group — group segment is stripped from the URL.
    const pageFile = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export default function Page() { return jsx('page', { children: 'about' }); }
      `,
    );
    // Outermost-first, as the route law orders layouts.
    const entry = {
      ...pageEntry('/about', pageFile),
      layouts: [fileModule(rootLayout), fileModule(groupLayout)],
    };

    const result = await generateStaticSite({
      root,
      manifest: manifestOf([entry]),
      outDir: out,
    });

    // Output path uses the URL (group stripped), not the filesystem path.
    assert.deepEqual(result.written, [join(out, 'about', 'index.html')]);
    const html = readFileSync(join(out, 'about', 'index.html'), 'utf8');
    assert.ok(
      html.includes('<root-layout><group-layout><page>about</page></group-layout></root-layout>'),
      `expected outermost-first nested layout markup; got: ${html}`,
    );
  });

  it('renders a page without layouts unchanged (regression)', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const pageFile = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export default function Page() { return jsx('div', { children: 'plain' }); }
      `,
    );

    const entry = pageEntry('/', pageFile);
    // No layouts property.

    const result = await generateStaticSite({
      root,
      manifest: manifestOf([entry]),
      outDir: out,
    });

    assert.deepEqual(result.written, [join(out, 'index.html')]);
    const html = readFileSync(join(out, 'index.html'), 'utf8');
    assert.match(html, /<div>plain<\/div>/);
  });

  it('renders a dynamic page under a route group with getStaticPaths and layouts', async () => {
    const base = caseDir();
    const out = join(base, 'out');

    // Group layout for (shop).
    const groupLayout = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export default function Layout({ children }) {
         return jsx('shop-layout', { children });
       }
      `,
    );
    // Dynamic page under (shop) with getStaticPaths.
    const pageFile = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export const getStaticPaths = () => [{ product: 'widget' }, { product: 'gadget' }];
       export function load(context) { return { product: context.params.product }; }
       export default function Page({ product }) {
         return jsx('p', { children: 'product: ' + product });
       }
      `,
    );

    const entry = {
      ...pageEntry('/products/:product', pageFile, true, ['product']),
      layouts: [fileModule(groupLayout)],
    };

    const result = await generateStaticSite({
      root,
      manifest: manifestOf([entry]),
      outDir: out,
    });

    assert.deepEqual(result.written, [
      join(out, 'products', 'widget', 'index.html'),
      join(out, 'products', 'gadget', 'index.html'),
    ]);
    const widgetHtml = readFileSync(join(out, 'products', 'widget', 'index.html'), 'utf8');
    assert.ok(
      widgetHtml.includes('<shop-layout><p>product: widget</p></shop-layout>'),
      `expected group layout around dynamic page; got: ${widgetHtml}`,
    );
    const gadgetHtml = readFileSync(join(out, 'products', 'gadget', 'index.html'), 'utf8');
    assert.ok(
      gadgetHtml.includes('<shop-layout><p>product: gadget</p></shop-layout>'),
      `expected group layout around dynamic page; got: ${gadgetHtml}`,
    );
  });
});

describe('catch-all static export', () => {
  it('renders a catch-all page with multi-segment params to nested directories', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const page = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export const getStaticPaths = () => [{ slug: 'api/auth' }, { slug: 'guide' }];
       export function load(context) { return { slug: context.params.slug }; }
       export default function Page({ slug }) { return jsx('p', { children: 'slug: ' + slug }); }
      `,
    );

    const result = await generateStaticSite({
      root,
      manifest: manifestOf([pageEntry('/docs/*slug', page, true, ['slug'], true)]),
      outDir: out,
    });

    assert.deepEqual(result.written, [
      join(out, 'docs', 'api', 'auth', 'index.html'),
      join(out, 'docs', 'guide', 'index.html'),
    ]);
    assert.match(
      readFileSync(join(out, 'docs', 'api', 'auth', 'index.html'), 'utf8'),
      /slug: api\/auth/,
    );
    assert.match(readFileSync(join(out, 'docs', 'guide', 'index.html'), 'utf8'), /slug: guide/);
  });

  it('renders a static /docs page alongside a catch-all sub-path page without collision', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const staticPage = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export default function Page() { return jsx('p', { children: 'static' }); }
      `,
    );
    const catchPage = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export const getStaticPaths = () => [{ slug: 'guide' }];
       export function load(context) { return { slug: context.params.slug }; }
       export default function Page({ slug }) { return jsx('p', { children: 'guide: ' + slug }); }
      `,
    );

    const result = await generateStaticSite({
      root,
      manifest: manifestOf([
        pageEntry('/docs', staticPage),
        pageEntry('/docs/*slug', catchPage, true, ['slug'], true),
      ]),
      outDir: out,
    });

    assert.deepEqual(result.written, [
      join(out, 'docs', 'index.html'),
      join(out, 'docs', 'guide', 'index.html'),
    ]);
    assert.match(readFileSync(join(out, 'docs', 'index.html'), 'utf8'), /static/);
    assert.match(readFileSync(join(out, 'docs', 'guide', 'index.html'), 'utf8'), /guide: guide/);
  });
});

describe('generateStaticSite custom renderer', () => {
  it('renders static and dynamic routes through the supplied renderer, never the page component', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    // Both components throw: reaching the Preact path would fail the build.
    const home = writeModule(
      `export default function Page() { throw new Error('preact path must not run'); }`,
    );
    const post = writeModule(
      `export const getStaticPaths = () => [{ slug: 'a' }, { slug: 'b' }];
       export default function Page() { throw new Error('preact path must not run'); }`,
    );
    const calls: string[] = [];
    const renderer: PageRenderer = {
      render(entry, context) {
        calls.push(`${entry.route}|${context.params.slug ?? '-'}`);
        return documentOutcome(
          `<custom data-route="${entry.route}">${context.params.slug ?? 'home'}</custom>`,
        );
      },
    };

    const result = await generateStaticSite({
      root,
      manifest: manifestOf([pageEntry('/', home), pageEntry('/blog/:slug', post, true, ['slug'])]),
      outDir: out,
      renderer,
    });

    assert.deepEqual(result.written, [
      join(out, 'index.html'),
      join(out, 'blog', 'a', 'index.html'),
      join(out, 'blog', 'b', 'index.html'),
    ]);
    assert.deepEqual(calls, ['/|-', '/blog/:slug|a', '/blog/:slug|b']);
    assert.match(
      readFileSync(join(out, 'index.html'), 'utf8'),
      /^<custom data-route="\/">home<\/custom>$/,
    );
    assert.match(
      readFileSync(join(out, 'blog', 'a', 'index.html'), 'utf8'),
      /^<custom data-route="\/blog\/:slug">a<\/custom>$/,
    );
  });

  it('threads storagePath into the synthesized page context', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const file = writeModule(
      `export default function Page() { throw new Error('preact path must not run'); }`,
    );
    let seenStoragePath: string | undefined;
    const renderer: PageRenderer = {
      render(_entry, context) {
        seenStoragePath = context.storagePath;
        return documentOutcome('<p>x</p>');
      },
    };

    await generateStaticSite({
      root,
      manifest: manifestOf([pageEntry('/', file)]),
      outDir: out,
      renderer,
      storagePath: '/data/app/storage',
    });

    assert.equal(seenStoragePath, '/data/app/storage');
  });

  it('leaves storagePath absent from the synthesized context when not supplied', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const file = writeModule(
      `export default function Page() { throw new Error('preact path must not run'); }`,
    );
    let seenStoragePath: string | undefined = 'absent';
    const renderer: PageRenderer = {
      render(_entry, context) {
        seenStoragePath = context.storagePath;
        return documentOutcome('<p>x</p>');
      },
    };

    await generateStaticSite({
      root,
      manifest: manifestOf([pageEntry('/', file)]),
      outDir: out,
      renderer,
    });

    assert.equal(seenStoragePath, undefined);
  });

  it('still enforces the compiled getStaticPaths contract for dynamic routes', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const file = writeModule(
      `export default function Page() { throw new Error('preact path must not run'); }`,
    );
    let rendered = false;
    const renderer: PageRenderer = {
      render() {
        rendered = true;
        return documentOutcome('<p>x</p>');
      },
    };

    await assert.rejects(
      () =>
        generateStaticSite({
          root,
          manifest: manifestOf([pageEntry('/blog/:slug', file, true, ['slug'])]),
          outDir: out,
          renderer,
        }),
      (error: unknown) => error instanceof StaticSiteError && /getStaticPaths/.test(error.message),
    );
    assert.equal(rendered, false);
    assert.equal(existsSync(out), false);
  });

  it('awaits async renderer results and rejects an answer that is not an outcome', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const file = writeModule(
      `export default function Page() { throw new Error('preact path must not run'); }`,
    );
    const asyncRenderer: PageRenderer = {
      async render() {
        await Promise.resolve();
        return documentOutcome('<async>ok</async>');
      },
    };

    const result = await generateStaticSite({
      root,
      manifest: manifestOf([pageEntry('/', file)]),
      outDir: out,
      renderer: asyncRenderer,
    });
    assert.deepEqual(result.written, [join(out, 'index.html')]);
    assert.equal(readFileSync(join(out, 'index.html'), 'utf8'), '<async>ok</async>');

    const answers: readonly unknown[] = [
      42,
      // A redirect needs a redirect status and a Location the redirect rule produces.
      { kind: 'redirect', status: 200, location: '/elsewhere' },
      { kind: 'redirect', status: 302, location: '//evil.example/' },
    ];
    for (const [index, answer] of answers.entries()) {
      const badOut = join(base, `bad-out-${index}`);
      const badRenderer: PageRenderer = {
        render: (() => answer) as unknown as PageRenderer['render'],
      };
      await assert.rejects(
        () =>
          generateStaticSite({
            root,
            manifest: manifestOf([pageEntry('/', file)]),
            outDir: badOut,
            renderer: badRenderer,
          }),
        (error: unknown) =>
          error instanceof StaticSiteError &&
          error.code === 'invalid_render' &&
          /must answer with a page outcome/.test(error.message),
      );
      assert.equal(existsSync(badOut), false);
    }
  });

  it('exposes a typed non-database service from runExtensions through context.services', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const file = writeModule(
      `export default function Page() { throw new Error('preact path must not run'); }`,
    );
    const token = createServiceToken<{ label: string }>('greeter');
    const runtime = await runExtensions(
      [
        {
          name: 'greeter-extension',
          setup({ services }) {
            services.provide(token, { label: 'from-extension' });
          },
        },
      ],
      { rootDir: import.meta.dirname },
    );

    try {
      let observed: ServiceRegistry | undefined;
      const renderer: PageRenderer = {
        render(_entry, context) {
          observed = context.services;
          const service = context.services?.get(token);
          return documentOutcome(`<p>${service?.label ?? 'missing'}</p>`);
        },
      };

      await generateStaticSite({
        root,
        manifest: manifestOf([pageEntry('/', file)]),
        outDir: out,
        renderer,
        services: runtime.services,
      });

      assert.equal(observed, runtime.services);
      assert.equal(readFileSync(join(out, 'index.html'), 'utf8'), '<p>from-extension</p>');
    } finally {
      await runtime.close();
    }
  });

  it('leaves context.services absent when no registry is supplied', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const file = writeModule(
      `export default function Page() { throw new Error('preact path must not run'); }`,
    );
    let present: boolean | undefined;
    const renderer: PageRenderer = {
      render(_entry, context) {
        present = 'services' in context;
        return documentOutcome('<p>no services</p>');
      },
    };

    await generateStaticSite({
      root,
      manifest: manifestOf([pageEntry('/', file)]),
      outDir: out,
      renderer,
    });

    assert.equal(present, false);
    assert.equal(readFileSync(join(out, 'index.html'), 'utf8'), '<p>no services</p>');
  });
});

describe('generateStaticSite rendering pipeline', () => {
  it('runs generateMetadata once per page with the built-in renderer', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const file = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       let calls = 0;
       export function metadataCalls() { return calls; }
       export function generateMetadata(context) {
         calls += 1;
         return context.params.slug === 'a' ? { title: 'A', robots: 'noindex' } : { title: 'T' };
       }
       export const getStaticPaths = () => [{ slug: 'a' }, { slug: 'b' }, { slug: 'c' }];
       export default function Page() { return jsx('p', { children: 'x' }); }
      `,
    );
    await generateStaticSite({
      root,
      manifest: manifestOf([pageEntry('/p/:slug', file, true, ['slug'])]),
      outDir: out,
      seo: { siteName: 'S' },
    });
    const fixture = await importFile<{ metadataCalls(): number }>(file);
    assert.equal(fixture.metadataCalls(), 3);
    // The reported metadata still drives the sitemap: only `a` is noindex.
    const sitemap = readFileSync(join(out, 'sitemap.xml'), 'utf8');
    assert.doesNotMatch(sitemap, /\/p\/a</);
    assert.match(sitemap, /\/p\/b</);
  });

  it('renders pages concurrently up to the limit and keeps manifest order', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const file = writeModule(jsx('x'));
    const slugs = Array.from({ length: 12 }, (_, i) => `s${String(i).padStart(2, '0')}`);
    const dynamic = writeModule(
      `import { jsx } from ${JSON.stringify(runtimeUrl)};
       export const getStaticPaths = () => ${JSON.stringify(slugs.map((slug) => ({ slug })))};
       export default function Page() { return jsx('p', { children: 'x' }); }
      `,
    );
    let inFlight = 0;
    let peak = 0;
    const renderer: PageRenderer = {
      async render(_entry, context) {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        // Later pages finish first, so order must come from the plan, not timing.
        const index = slugs.indexOf(context.url.pathname.split('/').pop() ?? '');
        await new Promise((resolve) => setTimeout(resolve, 2 + (slugs.length - index)));
        inFlight -= 1;
        return documentOutcome(`<p>${context.url.pathname}</p>`);
      },
    };

    const result = await generateStaticSite({
      root,
      manifest: manifestOf([pageEntry('/', file), pageEntry('/d/:slug', dynamic, true, ['slug'])]),
      outDir: out,
      renderer,
      concurrency: 4,
    });

    assert.equal(peak, 4);
    assert.deepEqual(result.written, [
      join(out, 'index.html'),
      ...slugs.map((slug) => join(out, 'd', slug, 'index.html')),
    ]);
    assert.equal(readFileSync(join(out, 'd', 's05', 'index.html'), 'utf8'), '<p>/d/s05</p>');
  });

  it('renders strictly one page at a time with concurrency 1', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const a = writeModule(jsx('a'));
    const b = writeModule(jsx('b'));
    let inFlight = 0;
    let peak = 0;
    const renderer: PageRenderer = {
      async render() {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 2));
        inFlight -= 1;
        return documentOutcome('<p></p>');
      },
    };
    await generateStaticSite({
      root,
      manifest: manifestOf([pageEntry('/a', a), pageEntry('/b', b)]),
      outDir: out,
      renderer,
      concurrency: 1,
    });
    assert.equal(peak, 1);
  });

  it('rejects a non-positive or fractional concurrency', async () => {
    const base = caseDir();
    const file = writeModule(jsx('x'));
    for (const concurrency of [0, -1, 1.5]) {
      await assert.rejects(
        () =>
          generateStaticSite({
            root,
            manifest: manifestOf([pageEntry('/', file)]),
            outDir: join(base, 'out'),
            concurrency,
          }),
        TypeError,
      );
    }
  });

  it('reports the earliest failing page regardless of timing and leaves no output', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const files = ['/a', '/b', '/c', '/d'].map((route) => pageEntry(route, writeModule(jsx('x'))));
    const renderer: PageRenderer = {
      async render(entry) {
        // `/d` fails first in time, `/b` is earlier in the manifest.
        const delay = entry.route === '/b' ? 15 : 1;
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (entry.route === '/b' || entry.route === '/d') {
          throw new Error(`fail ${entry.route}`);
        }
        return documentOutcome('<p></p>');
      },
    };
    await assert.rejects(
      () => generateStaticSite({ root, manifest: manifestOf(files), outDir: out, renderer }),
      /fail \/b/,
    );
    assert.equal(existsSync(out), false);
    assert.deepEqual(
      readdirSync(base).filter((name) => name.startsWith('.jsails-site-')),
      [],
      'the staging directory must be removed',
    );
  });

  it('detects file-inside-file and file-over-directory collisions without a scan', async () => {
    const base = caseDir();
    const out = join(base, 'out');
    const pub = join(base, 'public');
    mkdirSync(join(pub, 'about'), { recursive: true });
    writeFileSync(join(pub, 'about', 'index.html'), 'asset');
    const file = writeModule(jsx('x'));
    await assert.rejects(
      async () =>
        generateStaticSite({
          root,
          manifest: manifestOf([pageEntry('/about', file)]),
          outDir: out,
          assets: await publicIndex(pub),
        }),
      (error: unknown) => error instanceof StaticSiteError && error.code === 'duplicate_output',
    );

    const pub2 = join(base, 'public2');
    mkdirSync(pub2, { recursive: true });
    // A public file named `docs` conflicts with the page directory `docs/`.
    writeFileSync(join(pub2, 'docs'), 'asset');
    await assert.rejects(
      async () =>
        generateStaticSite({
          root,
          manifest: manifestOf([pageEntry('/docs', file)]),
          outDir: out,
          assets: await publicIndex(pub2),
        }),
      (error: unknown) =>
        error instanceof StaticSiteError && /conflicting with directory/.test(error.message),
    );
    assert.equal(existsSync(out), false);
  });
});

describe('OutputRegistry', () => {
  it('rejects duplicates, files under files, and files over directories', () => {
    const outputs = new OutputRegistry();
    outputs.add('blog/a/index.html', 'page a');
    assert.throws(() => outputs.add('blog/a/index.html', 'page b'), /both resolve/);
    assert.throws(() => outputs.add('blog/a', 'asset'), /conflicting with directory/);
    assert.throws(() => outputs.add('blog', 'asset'), /conflicting with directory/);
    outputs.add('feed', 'asset');
    assert.throws(() => outputs.add('feed/index.html', 'page'), /inside output file "feed"/);
    outputs.add('blog/b/index.html', 'page b');
    assert.equal(outputs.size, 3);
  });

  it('registers tens of thousands of outputs in linear time', () => {
    const outputs = new OutputRegistry();
    const started = performance.now();
    for (let i = 0; i < 40_000; i += 1) {
      outputs.add(`posts/${i}/index.html`, `page ${i}`);
    }
    const elapsed = performance.now() - started;
    assert.equal(outputs.size, 40_000);
    assert.ok(elapsed < 2_000, `registering 40k outputs took ${Math.round(elapsed)}ms`);
  });
});
