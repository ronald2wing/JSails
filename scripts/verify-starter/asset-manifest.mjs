/**
 * The asset build of a generated app (stages `asset-manifest` and
 * `asset-serve`).
 *
 * `checkAssetManifest` reads what `jsails build` left in `dist/assets/`: the
 * manifest lists exactly the servable files of `public/` with their real size
 * and hash, every compressible one has a brotli and a gzip copy that decodes
 * to it, and no interrupted write is left (a build keeps the copies of the one
 * before it). `needles` are texts the stylesheets must hold, checked in the
 * file and in its brotli copy.
 *
 * `checkBuiltAssets` asks a production server for the home page and its
 * assets: every asset URL the page links carries the manifest's hash, a
 * stylesheet is answered from its brotli copy under `"<hash>.br"`, and no URL
 * reaches the build directory. `runAssetServeStage` runs it against `jsails
 * serve`, then shows that a file the build did not see stops the start.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

import { BETTER_AUTH_SECRET } from './database.mjs';
import { installedCli } from './fixtures.mjs';
import { findFreePort, runCommandResult, spawnServer } from './processes.mjs';

/** Extensions the starters ship that must have copies from 1 KiB up. */
const COMPRESSED = new Set(['.css', '.js', '.svg', '.json', '.txt', '.xml', '.html']);

/** The smallest file the build compresses. */
const MIN_BYTES = 1024;

/** The manifest's file name in `dist/assets/`. */
const MANIFEST_FILE = 'assets.manifest';

const hashOf = (bytes) => createHash('sha256').update(bytes).digest('base64url').slice(0, 16);

/** The servable files under `dir`, as URL paths, sorted. */
function servableFiles(dir, prefix = '') {
  const paths = [];
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const path = `${prefix}/${entry.name}`;
    if (entry.name.startsWith('.') && path !== '/.well-known') continue;
    if (entry.isDirectory()) paths.push(...servableFiles(dir, path));
    else if (entry.isFile()) paths.push(path);
  }
  return paths.sort();
}

function readManifest(fixtureDir) {
  return JSON.parse(readFileSync(join(fixtureDir, 'dist', 'assets', MANIFEST_FILE), 'utf8'));
}

/** The bytes of the recorded `copy`, decoded, its size and name checked. */
function decodedCopy(fixtureDir, path, copy, extension, decode) {
  const bytes = readFileSync(join(fixtureDir, 'dist', 'assets', `${copy.hash}${extension}`));
  if (bytes.byteLength !== copy.size) {
    throw new Error(
      `${path}: its ${extension} copy is ${bytes.byteLength} bytes, listed ${copy.size}`,
    );
  }
  if (hashOf(bytes) !== copy.hash) {
    throw new Error(`${path}: its ${extension} copy is not named by its content`);
  }
  return decode(bytes);
}

/** Check the asset build of the app in `fixtureDir`; resolves a summary line. */
export function checkAssetManifest(fixtureDir, { needles = [] } = {}) {
  const { version, assets } = readManifest(fixtureDir);
  if (version !== 1) throw new Error(`asset manifest version ${version}, expected 1`);
  const publicDir = join(fixtureDir, 'public');
  const paths = servableFiles(publicDir);
  const listed = Object.keys(assets);
  if (JSON.stringify(listed) !== JSON.stringify(paths)) {
    throw new Error(
      `the asset manifest lists ${JSON.stringify(listed)}, public/ holds ${JSON.stringify(paths)}`,
    );
  }
  let copies = 0;
  const styles = { identity: '', br: '' };
  for (const path of paths) {
    const entry = assets[path];
    const bytes = readFileSync(join(publicDir, ...path.slice(1).split('/')));
    if (entry.size !== bytes.byteLength || entry.hash !== hashOf(bytes)) {
      throw new Error(`${path}: the asset manifest lists another size or hash`);
    }
    const compressed = COMPRESSED.has(extname(path)) && bytes.byteLength >= MIN_BYTES;
    if (compressed && (entry.br === undefined || entry.gzip === undefined)) {
      throw new Error(`${path}: no precompressed copies`);
    }
    for (const [copy, extension, decode] of [
      [entry.br, '.br', brotliDecompressSync],
      [entry.gzip, '.gz', gunzipSync],
    ]) {
      if (copy === undefined) continue;
      const decoded = decodedCopy(fixtureDir, path, copy, extension, decode);
      if (!decoded.equals(bytes)) throw new Error(`${path}: its ${extension} copy differs`);
      copies += 1;
      if (extension === '.br' && extname(path) === '.css') styles.br += decoded.toString('utf8');
    }
    if (extname(path) === '.css') styles.identity += bytes.toString('utf8');
  }
  for (const needle of needles) {
    for (const [copy, text] of Object.entries(styles)) {
      if (!text.includes(needle)) throw new Error(`no stylesheet (${copy}) holds ${needle}`);
    }
  }
  const stray = readdirSync(join(fixtureDir, 'dist', 'assets')).filter((name) =>
    name.endsWith('.tmp'),
  );
  if (stray.length > 0) throw new Error(`interrupted asset build files: ${stray.join(', ')}`);
  return `${paths.length} asset(s) listed, ${copies} precompressed copies decode to them`;
}

/** Check the app in `fixtureDir` served in production at `origin`; resolves a summary line. */
export async function checkBuiltAssets(fixtureDir, origin, request = fetch) {
  const { assets } = readManifest(fixtureDir);
  const page = await request(new URL('/', origin));
  if (page.status !== 200) throw new Error(`the home page answered ${page.status}`);
  const html = await page.text();
  const links = [...html.matchAll(/(?:href|src)="(\/assets\/[^"]+)"/g)].map(
    ([, url]) => new URL(url.replaceAll('&amp;', '&'), origin),
  );
  if (links.length === 0) throw new Error('the home page links no asset');
  for (const url of links) {
    const entry = assets[decodeURIComponent(url.pathname)];
    if (entry === undefined) throw new Error(`the home page links ${url.pathname}, not an asset`);
    if (!entry.immutable && url.searchParams.get('v') !== entry.hash) {
      throw new Error(`the home page links ${url.pathname} without the manifest's hash`);
    }
    const response = await request(url, { headers: { 'accept-encoding': 'br' } });
    const etag = response.headers.get('etag');
    // Without a copy the finalizer may compress the answer itself, weakening its tag.
    if (entry.br !== undefined && etag !== `"${entry.hash}.br"`) {
      throw new Error(`${url.pathname}: ETag ${etag}, expected "${entry.hash}.br"`);
    }
    if (response.headers.get('cache-control') !== 'public, max-age=31536000, immutable') {
      throw new Error(`${url.pathname}: a hashed URL is not immutable`);
    }
    // fetch decodes the body it received.
    if (hashOf(Buffer.from(await response.arrayBuffer())) !== entry.hash) {
      throw new Error(`${url.pathname}: the body is not the listed content`);
    }
  }
  const copy = Object.values(assets).find(({ br }) => br !== undefined)?.br.hash;
  const hidden = ['/dist/assets', '/assets', ''].map(
    (directory) => `${directory}/${MANIFEST_FILE}`,
  );
  if (copy !== undefined)
    hidden.push(`/${copy}.br`, `/assets/${copy}.br`, `/dist/assets/${copy}.br`);
  for (const path of hidden) {
    const { status } = await request(new URL(path, origin));
    if (status !== 404) throw new Error(`${path} answered ${status}, not 404`);
  }
  return `${links.length} linked asset(s) served from the manifest, the build directory by no URL`;
}

/** The stage: the app in `fixtureDir` under `jsails serve` in production. */
export async function runAssetServeStage(fixtureDir) {
  const [port, closedPort] = [await findFreePort(), await findFreePort()];
  const origin = `http://127.0.0.1:${port}`;
  const serve = {
    cmd: process.execPath,
    args: [installedCli(fixtureDir), 'serve', '--config', 'jsails.app.js'],
    cwd: fixtureDir,
    env: {
      PORT: String(port),
      JSAILS_ENV: 'production',
      NODE_ENV: 'production',
      PUBLIC_ORIGIN: origin,
      BETTER_AUTH_SECRET,
      BETTER_AUTH_URL: origin,
      // Nothing listens here: the home page and its assets need no database.
      DATABASE_TYPE: 'mariadb',
      DATABASE_HOST: '127.0.0.1',
      DATABASE_PORT: String(closedPort),
      DATABASE_USER: 'verify',
      DATABASE_PASSWORD: 'verify',
      DATABASE_NAME: 'verify',
    },
    label: 'jsails serve (production, built assets)',
  };
  const served = await spawnServer({ ...serve, match: /Serving at (https?:\/\/\S+)/ });
  let summary;
  try {
    summary = await checkBuiltAssets(fixtureDir, origin);
  } finally {
    await served.stop();
  }

  const unlisted = join(fixtureDir, 'public', 'unlisted.txt');
  writeFileSync(unlisted, 'written after the build');
  try {
    const refused = await runCommandResult(serve.cmd, serve.args, {
      cwd: serve.cwd,
      env: serve.env,
      timeoutMs: 60_000,
      label: 'jsails serve over an unlisted file',
    });
    if (refused.code !== 1 || !refused.stderr.includes('1 unlisted')) {
      throw new Error(
        `serve over an unlisted public file exited ${refused.code}: ${refused.stderr}`,
      );
    }
  } finally {
    rmSync(unlisted, { force: true });
  }
  return `${summary}; an unlisted public file stops the start`;
}
