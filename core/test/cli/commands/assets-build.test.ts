/**
 * `jsails assets:build`, and the asset build inside `jsails build`, as child
 * processes over a real project; then the built project as a production
 * application, in process: its pages link the manifest's hashes, its files are
 * answered from the precompressed copies, and it refuses to start over files
 * the build did not see.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, describe, it } from 'node:test';
import { brotliDecompressSync } from 'node:zlib';

import { createApplication, type Application } from '../../../src/app/application.js';
import { AssetErrors } from '../../../src/assets/asset-errors.js';
import { MANIFEST_FILE, type AssetManifest } from '../../../src/assets/manifest.js';
import { loadApp } from '../../../src/kernel/load-app.js';
import { writeBuiltManifest } from '../../fixtures/route-sources.js';
import { CLI_SUITE_CONCURRENCY, runCli, type ProcessResult } from '../spawn-cli.js';

const indexUrl = pathToFileURL(
  fileURLToPath(new URL('../../../src/index.js', import.meta.url)),
).href;

// Fixtures live under dist/ so bare imports resolve to the repo's node_modules.
const fixturesRoot = mkdtempSync(
  join(fileURLToPath(new URL('../..', import.meta.url)), 'assets-cli-fixture-'),
);
after(() => rmSync(fixturesRoot, { recursive: true, force: true }));

const CSS = 'body { color: black } '.repeat(200);
const HASH = createHash('sha256').update(CSS).digest('base64url').slice(0, 16);

/** A project with one page linking its stylesheet, a chunk, and a robots file. */
function project(name: string): string {
  const dir = join(fixturesRoot, name);
  const write = (relative: string, contents: string): void => {
    const file = join(dir, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  };
  write('pages/index.js', 'export default function Page() { return null; };\n');
  write('public/assets/app.css', CSS);
  write('public/assets/chunk-1a2b3c.js', 'export {};');
  write('public/robots.txt', 'User-agent: *\n');
  write(
    'jsails.app.js',
    `import { documentOutcome } from ${JSON.stringify(indexUrl)};
export default {
  port: 0,
  server: { origin: 'http://localhost' },
  renderer: {
    render(entry, context) {
      const css = context.assetUrl('/assets/app.css');
      const chunk = context.assetUrl('/assets/chunk-1a2b3c.js');
      return documentOutcome('<html><body>' + css + ' ' + chunk + '</body></html>');
    },
  },
};
`,
  );
  writeBuiltManifest(dir);
  return dir;
}

function cli(args: string[], cwd: string): Promise<ProcessResult> {
  return runCli(args, { cwd });
}

function manifestOf(dir: string): AssetManifest {
  return JSON.parse(
    readFileSync(join(dir, 'dist', 'assets', MANIFEST_FILE), 'utf8'),
  ) as AssetManifest;
}

/** The project as a production application. */
async function production(dir: string): Promise<Application> {
  const env = { ...process.env, JSAILS_ENV: 'production', NODE_ENV: 'production' };
  const app = await loadApp({ configPath: join(dir, 'jsails.app.js'), cwd: dir });
  return createApplication(app, { env });
}

describe('cli: asset build', { concurrency: CLI_SUITE_CONCURRENCY }, () => {
  it('runs inside build, and the export links the manifest hashes', async () => {
    const dir = project('build');
    const result = await cli(['build'], dir);
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /Indexed 3 asset\(s\), 1 with precompressed copies \(dist\/assets\)\.\n/,
    );
    const manifest = manifestOf(dir);
    assert.equal(manifest.assets['/assets/app.css']?.hash, HASH);
    const chunk = manifest.assets['/assets/chunk-1a2b3c.js']?.hash ?? '';
    assert.equal(
      readFileSync(join(dir, 'out', 'index.html'), 'utf8'),
      `<html><body>/assets/app.css?v=${HASH} /assets/chunk-1a2b3c.js?v=${chunk}</body></html>`,
    );
    assert.ok(existsSync(join(dir, 'out', 'assets', 'app.css')));
    assert.equal(existsSync(join(dir, 'out', MANIFEST_FILE)), false);
  });

  it('builds alone, taking the fingerprinted paths from a file, and serves the result', async () => {
    const dir = project('alone');
    writeFileSync(join(dir, 'hashed.json'), '["/assets/chunk-1a2b3c.js"]');
    const result = await cli(['assets:build', '--fingerprinted', 'hashed.json'], dir);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Indexed 3 asset\(s\)/);
    assert.equal(existsSync(join(dir, 'out')), false, 'nothing is exported');
    assert.equal(manifestOf(dir).assets['/assets/chunk-1a2b3c.js']?.immutable, true);

    const app = await production(dir);
    try {
      const page = await app.fetch(new Request('http://localhost/'));
      assert.match(
        await page.text(),
        new RegExp(`/assets/app\\.css\\?v=${HASH} /assets/chunk-1a2b3c\\.js<`),
      );
      const css = await app.fetch(
        new Request(`http://localhost/assets/app.css?v=${HASH}`, {
          headers: { 'accept-encoding': 'br' },
        }),
      );
      assert.equal(css.headers.get('etag'), `"${HASH}.br"`);
      assert.equal(css.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      assert.equal(brotliDecompressSync(Buffer.from(await css.arrayBuffer())).toString(), CSS);
      for (const path of [`/dist/assets/${MANIFEST_FILE}`, `/assets/${MANIFEST_FILE}`]) {
        assert.equal((await app.fetch(new Request(`http://localhost${path}`))).status, 404);
      }
    } finally {
      await app.close();
    }

    // A file the build did not see: production refuses to assemble.
    writeFileSync(join(dir, 'public', 'upload.txt'), 'late');
    const late = await production(dir);
    try {
      await assert.rejects(
        late.fetch(new Request('http://localhost/')),
        (error: unknown) => AssetErrors.is(error) && error.code === 'asset.manifest_mismatch',
      );
    } finally {
      await late.close();
    }
  });

  it('refuses a fingerprinted file that is not a JSON array of paths', async () => {
    const dir = project('bad-list');
    writeFileSync(join(dir, 'object.json'), '{"secret-token": true}');
    const results = await Promise.all([
      cli(['assets:build', '--fingerprinted', 'absent.json'], dir),
      cli(['assets:build', '--fingerprinted', 'object.json'], dir),
    ]);
    for (const result of results) {
      assert.equal(result.status, 2);
      assert.match(result.stderr, /--fingerprinted takes a JSON file holding an array/);
      assert.doesNotMatch(result.stderr, /secret-token|absent/);
    }
    assert.equal(existsSync(join(dir, 'dist', 'assets')), false);
  });

  it('reports a failed build with its value-free error', async () => {
    const dir = project('unknown');
    writeFileSync(join(dir, 'hashed.json'), '["/assets/absent.js"]');
    const result = await cli(['assets:build', '--fingerprinted', 'hashed.json'], dir);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /1 fingerprinted path\(s\) name no asset, first assets\/absent\.js/,
    );
  });
});
