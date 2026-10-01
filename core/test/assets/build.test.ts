/**
 * The asset build pass, its manifest, and the index a production server opens
 * from it: what is written, that two builds agree byte for byte, every
 * difference that fails the start, and how the built copies are served.
 *
 * Every fixture is a real app layout under a temporary directory; nothing
 * listens.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';

import { assetLayout, createApp } from '../../src/app/index.js';
import { buildAppAssets, openAppAssets } from '../../src/app/app-assets.js';
import { AssetErrors } from '../../src/assets/asset-errors.js';
import { INLINE_MAX_BYTES, type AssetIndex } from '../../src/assets/asset-index.js';
import {
  buildAssets,
  COMPRESS_MAX_BYTES,
  COMPRESS_MIN_BYTES,
  type BuildAssetsOptions,
} from '../../src/assets/build.js';
import {
  MANIFEST_FILE,
  openBuiltAssets,
  type AssetManifest,
  type AssetManifestEntry,
} from '../../src/assets/manifest.js';
import type { RouteManifest } from '../../src/routing/routes.js';

const workspace = mkdtempSync(join(tmpdir(), 'jsails-asset-build-'));
after(() => rmSync(workspace, { recursive: true, force: true }));

const posixOnly = process.platform === 'win32' ? 'symlinks need a privilege on Windows' : false;

/** A permission bit denies this process a read: not as root, and not on Windows. */
const permissionsHold =
  process.platform === 'win32'
    ? 'Windows ignores the POSIX read bits'
    : process.getuid?.() === 0
      ? 'root reads any file'
      : false;

const EMPTY: RouteManifest = { entries: [], byRoute: new Map() };

/** Compressible text of exactly `size` bytes. */
function text(size: number, seed = 'body { color: black } '): string {
  return seed.repeat(Math.ceil(size / seed.length)).slice(0, size);
}

/** `size` bytes no coding shrinks, the same on every run. */
function noise(size: number): Buffer {
  const blocks: Buffer[] = [];
  for (let block = 0; block * 32 < size; block += 1) {
    blocks.push(createHash('sha256').update(String(block)).digest());
  }
  return Buffer.concat(blocks).subarray(0, size);
}

function hashOf(contents: string | Uint8Array): string {
  return createHash('sha256').update(contents).digest('base64url').slice(0, 16);
}

/** The file names of the brotli and the gzip copy `entry` records. */
function copyNames(entry: AssetManifestEntry | undefined): readonly string[] {
  assert.ok(entry?.br !== undefined && entry.gzip !== undefined, 'it has both copies');
  return [`${entry.br.hash}.br`, `${entry.gzip.hash}.gz`];
}

/** A project directory with files under `public/`. */
function project(files: Readonly<Record<string, string | Uint8Array>> = {}): {
  readonly dir: string;
  readonly built: string;
  readonly layout: BuildAssetsOptions;
  write(relative: string, contents: string | Uint8Array): void;
} {
  const dir = mkdtempSync(join(workspace, 'case-'));
  mkdirSync(join(dir, 'public'));
  const write = (relative: string, contents: string | Uint8Array): void => {
    const file = join(dir, 'public', relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  };
  for (const [relative, contents] of Object.entries(files)) write(relative, contents);
  const layout = assetLayout({ rootDir: dir, publicDir: join(dir, 'public') });
  return { dir, built: layout.outDir, layout, write };
}

async function opened(layout: BuildAssetsOptions): Promise<AssetIndex> {
  const index = await openBuiltAssets(layout);
  assert.ok(index !== undefined, 'a manifest was written');
  return index;
}

/** Expect `open` to fail with `asset.manifest_mismatch` and these counts. */
async function assertMismatch(
  open: Promise<unknown>,
  counts: { changed?: number; missing?: number; unlisted?: number; path: string },
): Promise<void> {
  const { changed = 0, missing = 0, unlisted = 0, path } = counts;
  await assert.rejects(open, (error: unknown) => {
    assert.ok(AssetErrors.is(error));
    assert.equal(error.code, 'asset.manifest_mismatch');
    assert.deepEqual(error.context, {
      count: changed + missing + unlisted,
      changed,
      missing,
      unlisted,
      path,
    });
    assert.ok(!error.message.includes(workspace), 'the message names no filesystem location');
    return true;
  });
}

function isAssetError(code: string): (error: unknown) => boolean {
  return (error) => {
    assert.ok(AssetErrors.is(error));
    assert.equal(error.code, `asset.${code}`);
    return true;
  };
}

describe('buildAssets', () => {
  it('records every file and writes the copies of compressible ones by content', async () => {
    const css = text(4000);
    const { built, layout } = project({
      'assets/app.css': css,
      'assets/tiny.js': 'let a;',
      'photo.png': noise(4000),
      '.env': 'SECRET=1',
      '.well-known/security.txt': 'Contact: x',
    });
    const manifest = await buildAssets(layout);

    assert.deepEqual(Object.keys(manifest.assets), [
      '/.well-known/security.txt',
      '/assets/app.css',
      '/assets/tiny.js',
      '/photo.png',
    ]);
    const hash = hashOf(css);
    const entry = manifest.assets['/assets/app.css'];
    const [brName = '', gzName = ''] = copyNames(entry);
    const br = readFileSync(join(built, brName));
    const gz = readFileSync(join(built, gzName));
    assert.equal(brotliDecompressSync(br).toString(), css);
    assert.equal(gunzipSync(gz).toString(), css);
    assert.deepEqual(entry, {
      hash,
      size: 4000,
      immutable: false,
      owner: 'app',
      br: { hash: hashOf(br), size: br.byteLength },
      gzip: { hash: hashOf(gz), size: gz.byteLength },
    });
    // Too small, and of a type that does not compress: no copy.
    for (const path of ['/assets/tiny.js', '/photo.png']) {
      assert.deepEqual(Object.keys(manifest.assets[path] ?? {}), [
        'hash',
        'size',
        'immutable',
        'owner',
      ]);
    }
    assert.deepEqual(readdirSync(built).sort(), [brName, gzName, MANIFEST_FILE].sort());
    const written = JSON.parse(readFileSync(join(built, MANIFEST_FILE), 'utf8')) as AssetManifest;
    assert.deepEqual(written, { version: 1, assets: { ...manifest.assets } });
    assert.ok(!JSON.stringify(written).includes(workspace), 'no location is recorded');
  });

  it('compresses from the lower to the upper size bound, inclusive', async () => {
    const { layout } = project({
      'below.txt': text(COMPRESS_MIN_BYTES - 1),
      'lower.txt': text(COMPRESS_MIN_BYTES),
      'above.txt': text(COMPRESS_MAX_BYTES + 1),
    });
    const { assets } = await buildAssets(layout);
    assert.equal(assets['/below.txt']?.br, undefined);
    assert.ok((assets['/lower.txt']?.br?.size ?? 0) > 0);
    assert.equal(assets['/above.txt']?.gzip, undefined);
    assert.equal(assets['/above.txt']?.size, COMPRESS_MAX_BYTES + 1);
  });

  it('keeps no copy that is not smaller than its file', async () => {
    const { built, layout } = project({ 'noise.txt': noise(4000) });
    const { assets } = await buildAssets(layout);
    assert.equal(assets['/noise.txt']?.br, undefined);
    assert.equal(assets['/noise.txt']?.gzip, undefined);
    assert.deepEqual(readdirSync(built), [MANIFEST_FILE]);
  });

  it('writes one copy for files with the same content', async () => {
    const { built, layout } = project({ 'a.txt': text(2000), 'b/c.txt': text(2000) });
    const { assets } = await buildAssets(layout);
    assert.deepEqual(assets['/a.txt'], assets['/b/c.txt']);
    assert.equal(readdirSync(built).length, 3);
  });

  it('writes byte-identical output on every build, wherever the project lies', async () => {
    const files = {
      'b.css': text(5000),
      'a/z.js': text(3000, 'const x = 1; '),
      'a.txt': 'plain',
      'café page.html': text(1500, '<p>hi</p>'),
    };
    const one = project(files);
    const two = project(files);
    const contents = (built: string): Record<string, string> =>
      Object.fromEntries(
        readdirSync(built)
          .sort()
          .map((name) => [name, readFileSync(join(built, name)).toString('base64')]),
      );
    await buildAssets(one.layout);
    const first = contents(one.built);
    await buildAssets(one.layout);
    assert.deepEqual(contents(one.built), first);
    await buildAssets(two.layout);
    assert.deepEqual(contents(two.built), first);
  });

  it('keeps the copies of the manifest it replaces, and removes older ones', async () => {
    const { built, layout, write } = project({ 'app.css': text(2000) });
    const copiesOf = async (): Promise<readonly string[]> =>
      copyNames((await buildAssets(layout)).assets['/app.css']);
    const first = await copiesOf();
    writeFileSync(join(built, `${first[0]}.0123456789abcdef.tmp`), 'a write cut short');

    write('app.css', text(2000, 'a { color: red } '));
    const second = await copiesOf();
    assert.deepEqual(readdirSync(built).sort(), [...first, ...second, MANIFEST_FILE].sort());

    write('app.css', text(2000, 'p { margin: 0 } '));
    const third = await copiesOf();
    assert.deepEqual(readdirSync(built).sort(), [...second, ...third, MANIFEST_FILE].sort());

    // A manifest that is not one names nothing to keep, and is replaced.
    writeFileSync(join(built, MANIFEST_FILE), 'not a manifest');
    assert.deepEqual(await copiesOf(), third);
    assert.deepEqual(readdirSync(built).sort(), [...third, MANIFEST_FILE].sort());
  });

  it("leaves a project's own compiled assets/ modules alone", async () => {
    const { built, layout } = project({ 'app.css': text(2000) });
    mkdirSync(join(built, 'nested'), { recursive: true });
    // What tsc emits for assets/logo.ts and an imported assets/manifest.json.
    const own = { 'logo.js': 'export {};', 'manifest.json': '{"name":"The app"}' };
    for (const [name, contents] of Object.entries(own)) writeFileSync(join(built, name), contents);
    assert.equal(await openBuiltAssets(layout), undefined, 'no file of theirs is a manifest');

    const { assets } = await buildAssets(layout);
    for (const [name, contents] of Object.entries(own)) {
      assert.equal(readFileSync(join(built, name), 'utf8'), contents);
    }
    assert.deepEqual(
      readdirSync(built).sort(),
      [...copyNames(assets['/app.css']), ...Object.keys(own), MANIFEST_FILE, 'nested'].sort(),
    );
    // The compiler writing its JSON again after the build changes nothing.
    writeFileSync(join(built, 'manifest.json'), '{"name":"The app"}');
    assert.equal((await opened(layout)).source, 'manifest');
  });

  it('names its output by an extension the compiler never emits', async () => {
    const { built, layout } = project({ 'app.css': text(2000) });
    await buildAssets(layout);
    for (const name of readdirSync(built)) {
      assert.match(name, /\.(?:br|gz|manifest)$/);
    }
  });

  it('never replaces a copy an earlier manifest names by other bytes', async () => {
    const { built, layout } = project({ 'app.css': text(2000) });
    await buildAssets(layout);
    // The build of a release whose encoder wrote other bytes for the same file.
    const manifest = JSON.parse(readFileSync(join(built, MANIFEST_FILE), 'utf8')) as {
      assets: Record<string, Record<string, unknown>>;
    };
    const other = gzipSync(text(2000), { level: 1 });
    const otherName = `${hashOf(other)}.gz`;
    writeFileSync(join(built, otherName), other);
    (manifest.assets['/app.css'] ?? {})['gzip'] = { hash: hashOf(other), size: other.byteLength };
    const earlier = JSON.stringify(manifest);
    writeFileSync(join(built, MANIFEST_FILE), earlier);

    const { assets } = await buildAssets(layout);
    assert.notEqual(copyNames(assets['/app.css'])[1], otherName, 'the encoders differ');
    assert.ok(readFileSync(join(built, otherName)).equals(other));
    // As a build cut short before its manifest leaves it.
    writeFileSync(join(built, MANIFEST_FILE), earlier);
    assert.equal((await opened(layout)).get('/app.css')?.encodings.gzip?.size, other.byteLength);
  });

  it('leaves a copy with the right bytes in place, and writes a damaged one again', async () => {
    const { built, layout } = project({ 'app.css': text(2000) });
    const [br = '', gz = ''] = copyNames((await buildAssets(layout)).assets['/app.css']);
    const inode = (name: string): bigint => statSync(join(built, name), { bigint: true }).ino;
    const kept = inode(br);
    const size = statSync(join(built, gz)).size;
    writeFileSync(join(built, gz), Buffer.alloc(size));
    await buildAssets(layout);
    assert.equal(inode(br), kept);
    assert.equal(gunzipSync(readFileSync(join(built, gz))).toString(), text(2000));
  });

  it('marks the fingerprinted paths immutable and refuses one that names no asset', async () => {
    const { built, layout } = project({ 'assets/app-1a2b.js': 'let a;', 'robots.txt': 'x' });
    const { assets } = await buildAssets({ ...layout, fingerprinted: ['/assets/app-1a2b.js'] });
    assert.equal(assets['/assets/app-1a2b.js']?.immutable, true);
    assert.equal(assets['/robots.txt']?.immutable, false);
    const before = readFileSync(join(built, MANIFEST_FILE), 'utf8');
    await assert.rejects(
      buildAssets({ ...layout, fingerprinted: ['/app-1a2b.js', '/assets/app-1a2b.js'] }),
      (error: unknown) => {
        assert.ok(AssetErrors.is(error));
        assert.equal(error.code, 'asset.unknown_fingerprint');
        assert.deepEqual(error.context, { count: 1, path: 'app-1a2b.js' });
        return true;
      },
    );
    assert.equal(readFileSync(join(built, MANIFEST_FILE), 'utf8'), before);
  });

  it('builds several roots under their prefixes and owners', async () => {
    const { dir, layout } = project({ 'app.css': 'body{}' });
    mkdirSync(join(dir, 'plugin'));
    writeFileSync(join(dir, 'plugin', 'widget.js'), 'let w;');
    const roots = [...layout.roots, { dir: join(dir, 'plugin'), prefix: '/_w', owner: 'widgets' }];
    const manifest = await buildAssets({ ...layout, roots });
    assert.equal(manifest.assets['/_w/widget.js']?.owner, 'widgets');
    const index = await opened({ ...layout, roots });
    assert.equal(index.get('/_w/widget.js')?.owner, 'widgets');
    // The same files from an app without the plugin differ from the build.
    await assertMismatch(openBuiltAssets(layout), { missing: 1, path: '_w/widget.js' });
    // And so does the same path from another owner.
    await assertMismatch(
      openBuiltAssets({
        ...layout,
        roots: roots.map((root) => ('owner' in root ? { ...root, owner: 'other' } : root)),
      }),
      { unlisted: 1, missing: 1, path: '_w/widget.js' },
    );
  });

  it('builds an empty manifest for a project with no asset root', async () => {
    const { dir, layout } = project();
    rmSync(join(dir, 'public'), { recursive: true });
    assert.deepEqual(await buildAssets(layout), { version: 1, assets: {} });
    assert.deepEqual([...(await opened(layout)).paths()], []);
  });

  it('refuses options that are not a build', async () => {
    const { layout } = project();
    for (const options of [
      null,
      undefined,
      {},
      { ...layout, outDir: '' },
      { ...layout, roots: 'public' },
      { ...layout, fingerprinted: '/a.js' },
      { ...layout, fingerprinted: [1] },
    ]) {
      await assert.rejects(buildAssets(options as never), isAssetError('invalid_build'));
    }
    await assert.rejects(openBuiltAssets(null as never), isAssetError('invalid_build'));
  });

  it('refuses a build directory that overlaps an asset root', async () => {
    const { dir, layout } = project({ 'app.css': 'body{}' });
    for (const outDir of [join(dir, 'public'), join(dir, 'public', 'built'), dir]) {
      await assert.rejects(buildAssets({ ...layout, outDir }), isAssetError('build_location'));
    }
    assert.deepEqual(readdirSync(join(dir, 'public')), ['app.css'], 'nothing was created');
  });

  it(
    'refuses a build directory a symbolic link leads into a root',
    { skip: posixOnly },
    async () => {
      const { dir, layout } = project({ 'sub/app.css': 'body{}' });
      symlinkSync(join(dir, 'public', 'sub'), join(dir, 'dist'));
      await assert.rejects(buildAssets(layout), isAssetError('build_location'));
      rmSync(join(dir, 'dist'));
      mkdirSync(join(dir, 'elsewhere'));
      mkdirSync(join(dir, 'dist'));
      symlinkSync(join(dir, 'elsewhere'), join(dir, 'dist', 'assets'));
      await assert.rejects(buildAssets(layout), isAssetError('build_location'));
    },
  );

  it('fails with the cause when its output cannot be written', async () => {
    const { dir, layout } = project({ 'app.css': 'body{}' });
    writeFileSync(join(dir, 'dist'), 'a file where the directory goes');
    await assert.rejects(buildAssets(layout), (error: unknown) => {
      assert.ok(AssetErrors.is(error));
      assert.equal(error.code, 'asset.build_write_failed');
      assert.ok(error.cause instanceof Error);
      assert.ok(!error.message.includes(dir));
      return true;
    });
  });

  it('fails on a file it may not read', { skip: permissionsHold }, async () => {
    const { dir, layout } = project({ 'app.css': 'body{}', 'secret.txt': 'x' });
    chmodSync(join(dir, 'public', 'secret.txt'), 0o000);
    await assert.rejects(buildAssets(layout), isAssetError('build_unreadable'));
    chmodSync(join(dir, 'public', 'secret.txt'), 0o644);
    const closed = join(dir, 'public', 'closed');
    mkdirSync(closed, { mode: 0o000 });
    try {
      await assert.rejects(buildAssets(layout), isAssetError('build_unreadable'));
    } finally {
      // The workspace's removal has to list it.
      chmodSync(closed, 0o755);
    }
  });
});

describe('openBuiltAssets', () => {
  const large = text(INLINE_MAX_BYTES + 1);
  const files = { 'app.css': text(2000), 'large.js': large, 'dir/index.html': '<p>hi</p>' };

  it('answers undefined without a manifest', async () => {
    const { layout } = project(files);
    assert.equal(await openBuiltAssets(layout), undefined);
  });

  it('opens the recorded entries, small files inline', async () => {
    const { built, dir, layout } = project(files);
    const { assets } = await buildAssets({ ...layout, fingerprinted: ['/large.js'] });
    const index = await opened(layout);
    assert.equal(index.source, 'manifest');
    assert.deepEqual([...index.paths()], ['/app.css', '/dir/index.html', '/large.js']);
    const css = index.get('/app.css');
    const hash = hashOf(text(2000));
    const [br = ''] = copyNames(assets['/app.css']);
    assert.equal(css?.hash, hash);
    assert.equal(Buffer.from(css?.inline ?? []).toString(), text(2000));
    assert.equal(css?.encodings.br?.file, join(built, br));
    assert.equal(css?.file, join(dir, 'public', 'app.css'));
    const js = index.get('/large.js');
    assert.equal(js?.inline, undefined);
    assert.equal(js?.immutable, true);
    assert.equal(index.url('/large.js'), '/large.js');
    assert.equal(index.url('/app.css'), `/app.css?v=${hash}`);
  });

  it('opens a build copied elsewhere', async () => {
    const { dir, layout } = project(files);
    await buildAssets(layout);
    const moved = join(workspace, 'moved');
    cpSync(dir, moved, { recursive: true });
    const index = await opened(assetLayout({ rootDir: moved, publicDir: join(moved, 'public') }));
    assert.equal(index.get('/app.css')?.file, join(moved, 'public', 'app.css'));
  });

  it('refuses a file whose size changed, inline or streamed', async () => {
    for (const name of ['app.css', 'large.js']) {
      const { dir, layout } = project(files);
      await buildAssets(layout);
      appendFileSync(join(dir, 'public', name), ' ');
      await assertMismatch(openBuiltAssets(layout), { changed: 1, path: name });
    }
  });

  it('refuses an inline file whose bytes changed under the same size', async () => {
    const { layout, write } = project(files);
    await buildAssets(layout);
    write('app.css', text(2000, 'body { color: white } '));
    await assertMismatch(openBuiltAssets(layout), { changed: 1, path: 'app.css' });
  });

  it('refuses a file the manifest does not list', async () => {
    const { layout, write } = project(files);
    await buildAssets(layout);
    write('upload.txt', 'written at run time');
    await assertMismatch(openBuiltAssets(layout), { unlisted: 1, path: 'upload.txt' });
  });

  it('refuses a listed file that is gone, and counts every difference', async () => {
    const { dir, layout, write } = project(files);
    await buildAssets(layout);
    rmSync(join(dir, 'public', 'dir'), { recursive: true });
    write('zz.txt', 'new');
    appendFileSync(join(dir, 'public', 'large.js'), ' ');
    await assertMismatch(openBuiltAssets(layout), {
      changed: 1,
      missing: 1,
      unlisted: 1,
      path: 'dir/index.html',
    });
  });

  it('refuses a precompressed copy that is gone or has another size', async () => {
    const { built, layout } = project(files);
    const [br = ''] = copyNames((await buildAssets(layout)).assets['/app.css']);
    const copy = join(built, br);
    appendFileSync(copy, ' ');
    await assertMismatch(openBuiltAssets(layout), { changed: 1, path: 'app.css' });
    rmSync(copy);
    await assertMismatch(openBuiltAssets(layout), { changed: 1, path: 'app.css' });
  });

  it('ignores the hidden files a build leaves out', async () => {
    const { layout, write } = project(files);
    await buildAssets(layout);
    write('.vite/manifest.json', '{}');
    assert.equal((await opened(layout)).get('/.vite/manifest.json'), undefined);
  });

  it('refuses a manifest that is not one', async () => {
    const entry = { hash: 'A'.repeat(16), size: 1, immutable: false, owner: 'app' };
    for (const contents of [
      'not json',
      'null',
      '[]',
      '{}',
      JSON.stringify({ version: 2, assets: {} }),
      JSON.stringify({ version: 1, assets: [] }),
      JSON.stringify({ version: 1, assets: { '/../x': entry } }),
      JSON.stringify({ version: 1, assets: { '/x': null } }),
      JSON.stringify({ version: 1, assets: { '/x': { ...entry, hash: '../../etc/passwd' } } }),
      JSON.stringify({ version: 1, assets: { '/x': { ...entry, size: -1 } } }),
      JSON.stringify({ version: 1, assets: { '/x': { ...entry, size: 1.5 } } }),
      JSON.stringify({ version: 1, assets: { '/x': { ...entry, immutable: 'yes' } } }),
      JSON.stringify({ version: 1, assets: { '/x': { ...entry, owner: 1 } } }),
      JSON.stringify({ version: 1, assets: { '/x': { ...entry, br: 1 } } }),
      JSON.stringify({ version: 1, assets: { '/x': { ...entry, br: { hash: '../x', size: 1 } } } }),
      JSON.stringify({ version: 1, assets: { '/x': { ...entry, gzip: { hash: entry.hash } } } }),
    ]) {
      const { built, layout } = project();
      mkdirSync(built, { recursive: true });
      writeFileSync(join(built, MANIFEST_FILE), contents);
      await assert.rejects(openBuiltAssets(layout), isAssetError('invalid_manifest'), contents);
    }
  });
});

describe('a built app', () => {
  it('serves the precompressed copy under its own validator', async () => {
    const css = text(4000);
    const { dir, layout } = project({ 'assets/app.css': css, 'assets/x-1.js': text(2000) });
    const { index, manifest } = await buildAppAssets(
      { rootDir: dir, publicDir: join(dir, 'public') },
      ['/assets/x-1.js'],
    );
    const app = await createApp({ manifest: EMPTY, assets: index });
    const request = async (path: string, headers: Record<string, string>): Promise<Response> =>
      app.fetch(new Request(`http://localhost${path}`, { headers }));

    const hash = hashOf(css);
    const br = await request(index.url('/assets/app.css'), {
      'accept-encoding': 'gzip, deflate, br',
    });
    assert.equal(br.headers.get('etag'), `"${hash}.br"`);
    assert.equal(br.headers.get('content-encoding'), 'br');
    assert.equal(br.headers.get('vary'), 'Accept-Encoding');
    assert.equal(br.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(brotliDecompressSync(Buffer.from(await br.arrayBuffer())).toString(), css);
    const gz = await request('/assets/app.css', { 'accept-encoding': 'gzip' });
    assert.equal(gz.headers.get('etag'), `"${hash}.gz"`);
    assert.equal(gunzipSync(Buffer.from(await gz.arrayBuffer())).toString(), css);
    const notModified = await request('/assets/app.css', {
      'accept-encoding': 'br',
      'if-none-match': `"${hash}.br"`,
    });
    assert.equal(notModified.status, 304);
    // A fingerprinted output is immutable at its bare URL.
    const hashed = await request('/assets/x-1.js', { 'accept-encoding': 'br' });
    assert.equal(hashed.headers.get('cache-control'), 'public, max-age=31536000, immutable');

    // Nothing in the build directory has a URL.
    const [copy = ''] = copyNames(manifest.assets['/assets/app.css']);
    for (const path of [
      `/${MANIFEST_FILE}`,
      `/assets/${MANIFEST_FILE}`,
      `/dist/assets/${MANIFEST_FILE}`,
      `/${copy}`,
      `/assets/${copy}`,
      `/dist/assets/${copy}`,
      `/assets/..%2f..%2fdist%2fassets%2f${MANIFEST_FILE}`,
      `/%2e%2e/dist/assets/${MANIFEST_FILE}`,
    ]) {
      const response = await request(path, { accept: 'application/json' });
      assert.equal(response.status, 404, path);
    }
    assert.ok([...index.paths()].every((path) => !path.includes('manifest')));
    assert.equal(layout.outDir, join(dir, 'dist', 'assets'));
  });

  it('serves what it started from through builds in place', async () => {
    const small = text(4000);
    const large = text(INLINE_MAX_BYTES + 1, 'const x = 1; ');
    const { layout, write } = project({ 'app.css': small, 'large.js': large });
    await buildAssets(layout);
    const reports: unknown[] = [];
    const app = await createApp({
      manifest: EMPTY,
      assets: await opened(layout),
      onError: (error) => {
        reports.push(error);
      },
    });
    const request = async (path: string, accepted: string): Promise<Response> =>
      app.fetch(
        new Request(`http://localhost${path}`, { headers: { 'accept-encoding': accepted } }),
      );

    // The first build in place keeps the copies of the manifest it replaces.
    write('app.css', text(4000, 'a { color: red } '));
    write('large.js', text(INLINE_MAX_BYTES + 2, 'const y = 2; '));
    await buildAssets(layout);
    for (const [path, contents] of [
      ['/app.css', small],
      ['/large.js', large],
    ] as const) {
      const br = await request(path, 'br');
      assert.equal(br.headers.get('etag'), `"${hashOf(contents)}.br"`);
      assert.equal(brotliDecompressSync(Buffer.from(await br.arrayBuffer())).toString(), contents);
      const gz = await request(path, 'gzip');
      assert.equal(gunzipSync(Buffer.from(await gz.arrayBuffer())).toString(), contents);
    }
    assert.deepEqual(reports, []);

    // The second removes them: a file held in memory is still answered from it.
    write('app.css', text(4000, 'p { margin: 0 } '));
    await buildAssets(layout);
    for (const [accepted, decode] of [
      ['br', brotliDecompressSync],
      ['gzip, deflate, br', brotliDecompressSync],
      ['gzip', gunzipSync],
      ['identity', (bytes: Buffer) => bytes],
    ] as const) {
      const response = await request(`/app.css?v=${hashOf(small)}`, accepted);
      assert.equal(response.status, 200, accepted);
      const body = Buffer.from(await response.arrayBuffer());
      const encoded = response.headers.has('content-encoding');
      assert.equal((encoded ? decode(body) : body).toString(), small, accepted);
    }
    assert.equal(reports.length, 1);
    assert.ok(AssetErrors.is(reports[0], 'copy_unavailable'));
  });

  it('is opened from the manifest in production alone', async () => {
    const { dir } = project({ 'app.css': text(2000) });
    const config = { rootDir: dir, publicDir: join(dir, 'public') };
    assert.equal((await openAppAssets(config, 'production')).source, 'snapshot', 'not built yet');
    await buildAppAssets(config);
    assert.equal((await openAppAssets(config, 'production')).source, 'manifest');
    assert.equal((await openAppAssets(config, 'test')).source, 'snapshot');
    const dev = await openAppAssets(config, 'development');
    assert.equal(dev.source, 'watch');
    dev.close();
    // A file the build did not see stops a production start and nothing else.
    writeFileSync(join(dir, 'public', 'late.txt'), 'late');
    await assertMismatch(openAppAssets(config, 'production'), { unlisted: 1, path: 'late.txt' });
    assert.equal((await openAppAssets(config, 'test')).get('/late.txt')?.size, 4);
  });
});
