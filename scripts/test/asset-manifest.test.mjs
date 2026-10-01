/**
 * Tests for the asset build checks of `verify:starter`
 * (`scripts/verify-starter/asset-manifest.mjs`): each way a build directory or
 * a served page can disagree with `public/` fails, naming it.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { brotliCompressSync, gzipSync } from 'node:zlib';

import { checkAssetManifest, checkBuiltAssets } from '../verify-starter/asset-manifest.mjs';

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const CSS = '.card[data-s] { color: red } '.repeat(60);
const hashOf = (text) => createHash('sha256').update(text).digest('base64url').slice(0, 16);

/** A built app with one stylesheet; `change` edits its manifest before it is written. */
function build(change = () => {}) {
  const root = mkdtempSync(join(tmpdir(), 'jsails-asset-manifest-'));
  roots.push(root);
  const built = join(root, 'dist', 'assets');
  mkdirSync(built, { recursive: true });
  mkdirSync(join(root, 'public', 'assets', '.vite'), { recursive: true });
  writeFileSync(join(root, 'public', 'assets', 'app.css'), CSS);
  writeFileSync(join(root, 'public', 'assets', '.vite', 'manifest.json'), '{}');
  const br = brotliCompressSync(CSS);
  const gz = gzipSync(CSS);
  const hash = hashOf(CSS);
  writeFileSync(join(built, `${hashOf(br)}.br`), br);
  writeFileSync(join(built, `${hashOf(gz)}.gz`), gz);
  const entry = {
    hash,
    size: CSS.length,
    immutable: false,
    owner: 'app',
    br: { hash: hashOf(br), size: br.byteLength },
    gzip: { hash: hashOf(gz), size: gz.byteLength },
  };
  const manifest = { version: 1, assets: { '/assets/app.css': entry } };
  change(manifest.assets, built);
  writeFileSync(join(built, 'assets.manifest'), JSON.stringify(manifest));
  return root;
}

describe('checkAssetManifest', () => {
  it('passes a build whose copies decode to the listed files', () => {
    assert.equal(
      checkAssetManifest(build(), { needles: ['.card[data-s]'] }),
      '1 asset(s) listed, 2 precompressed copies decode to them',
    );
  });

  it('fails an unlisted file, a wrong hash, a missing copy, a stray one, and a missing rule', () => {
    const cases = [
      [(assets) => delete assets['/assets/app.css'], /lists \[\]/],
      [(assets) => (assets['/assets/app.css'].hash = 'A'.repeat(16)), /another size or hash/],
      [(assets) => delete assets['/assets/app.css'].br, /no precompressed copies/],
      [(assets) => (assets['/assets/app.css'].gzip.size += 1), /its \.gz copy is/],
      [
        (assets, built) => {
          const { br } = assets['/assets/app.css'];
          writeFileSync(join(built, `${br.hash}.br`), Buffer.alloc(br.size));
        },
        /its \.br copy is not named by its content/,
      ],
      [
        (_assets, built) => writeFileSync(join(built, 'x.br.tmp'), ''),
        /interrupted asset build files: x\.br\.tmp/,
      ],
    ];
    for (const [change, message] of cases) {
      assert.throws(() => checkAssetManifest(build(change)), message);
    }
    assert.throws(
      () => checkAssetManifest(build(), { needles: ['.absent'] }),
      /no stylesheet \(identity\) holds \.absent/,
    );
  });
});

describe('checkBuiltAssets', () => {
  const origin = 'http://app.invalid/';

  /** A server of `build()`, answering with `overrides` of its correct behaviour. */
  function server({ version = hashOf(CSS), etag = `"${hashOf(CSS)}.br"`, hidden = 404 } = {}) {
    return async (url) => {
      const { pathname } = new URL(url);
      if (pathname === '/') {
        return new Response(`<link href="/assets/app.css?v=${version}">`);
      }
      if (pathname === '/assets/app.css') {
        return new Response(CSS, {
          headers: { etag, 'cache-control': 'public, max-age=31536000, immutable' },
        });
      }
      return new Response(null, { status: hidden });
    };
  }

  it('passes a page whose links carry the manifest hashes', async () => {
    assert.match(await checkBuiltAssets(build(), origin, server()), /^1 linked asset\(s\) served/);
  });

  it('fails a stale link, another validator, and a reachable build directory', async () => {
    const root = build();
    for (const [overrides, message] of [
      [{ version: 'stale' }, /without the manifest's hash/],
      [{ etag: `W/"${hashOf(CSS)}"` }, /ETag W/],
      [{ hidden: 200 }, /assets\.manifest answered 200, not 404/],
    ]) {
      await assert.rejects(checkBuiltAssets(root, origin, server(overrides)), message);
    }
  });
});
