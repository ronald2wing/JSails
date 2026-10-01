/**
 * The asset build pass: hash every file of the asset roots once, write a
 * brotli and a gzip copy of each compressible one, and record it all in the
 * manifest a production server opens (`manifest.ts`).
 *
 * `jsails build` runs it after the client bundler, and `jsails assets:build`
 * alone. It walks the roots as the index does, so it sees exactly the files a
 * server would serve. A copy is written for a file of a type the response
 * finalizer compresses too, from 1 KiB to 8 MiB, at the highest level of each
 * format, and kept only when it is smaller than the file.
 *
 * Output: a copy is named by its own bytes, so no build replaces a copy by
 * other bytes (a Node release whose encoder writes others names them anew),
 * and the manifest is written after the copies, through a temporary sibling,
 * so a build cut short changes nothing an earlier manifest describes. Copies
 * are removed last, and those the replaced manifest names are kept until the
 * next build: a server that runs through a build in place, or opens the old
 * manifest during it, still finds them. Any other file in the directory is
 * left alone (a project's own compiled `assets/` modules land in
 * `dist/assets/` too). Two builds of the same files write the same manifest.
 */

import { createHash, randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

import { createLimiter } from '../support/concurrency.js';
import { isPathInside } from '../support/path-containment.server.js';
import { AssetErrors, pathSlot } from './asset-errors.js';
import { warnLeftOut } from './asset-index.js';
import {
  hashOf,
  readForIndex,
  resolveRoots,
  walkRoots,
  type ResolvedAssetRoot,
} from './asset-walk.js';
import { isCompressibleAsset } from './content-type.js';
import {
  COPY_CODINGS,
  copyFileName,
  isAssetLayout,
  MANIFEST_FILE,
  MANIFEST_VERSION,
  readManifest,
  type AssetLayout,
  type AssetManifest,
  type AssetManifestCopy,
  type AssetManifestEntry,
} from './manifest.js';

/** The smallest file worth a compressed copy. */
export const COMPRESS_MIN_BYTES = 1024;

/** The largest file compressed: the highest brotli level takes seconds per megabyte. */
export const COMPRESS_MAX_BYTES: number = 8 * 1024 * 1024;

/** Files read and compressed at once: the thread pool's default size. */
const CONCURRENCY = 4;

/** A copy this pass wrote, and a temporary sibling one of its writes left behind. */
const OWN_FILE =
  /^(?:[A-Za-z0-9_-]{16}\.(?:br|gz)|(?:assets\.manifest|[A-Za-z0-9_-]{16}\.(?:br|gz))\.[0-9a-f]{16}\.tmp)$/;

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/**
 * Options for {@link buildAssets}.
 *
 * @public
 */
export interface BuildAssetsOptions extends AssetLayout {
  /**
   * The asset paths (decoded URL paths, such as `/assets/app-1a2b3c.js`)
   * whose names hold their content hash: the bundler's own list. Their
   * entries are immutable, so they are cached for a year at their bare URL.
   */
  readonly fingerprinted?: readonly string[];
}

/** One content's kept copies. */
type Copies = Pick<AssetManifestEntry, 'br' | 'gzip'>;

/**
 * Build the manifest and the precompressed copies of `options.roots` into
 * `options.outDir`.
 *
 * @throws `asset.invalid_build`, `asset.build_location`,
 *   `asset.build_unreadable`, `asset.build_write_failed`,
 *   `asset.unknown_fingerprint`, and what walking the roots throws
 *   (`asset.invalid_root`, `asset.invalid_prefix`, `asset.duplicate_asset`,
 *   `asset.read_failed`).
 * @public
 */
export async function buildAssets(options: BuildAssetsOptions): Promise<AssetManifest> {
  const fingerprinted = fingerprintedPaths(options);
  const roots = resolveRoots(options.roots);
  const outDir = resolve(options.outDir);
  const walk = walkRoots(roots);
  if (walk.unreadable > 0) {
    throw new AssetErrors.Error('build_unreadable', { count: walk.unreadable });
  }
  const paths = new Set(walk.files.map((walked) => walked.path));
  const unknown = [...fingerprinted].filter((path) => !paths.has(path)).sort();
  if (unknown[0] !== undefined) {
    throw new AssetErrors.Error('unknown_fingerprint', {
      count: unknown.length,
      path: pathSlot(unknown[0]),
    });
  }
  await prepareDirectory(outDir, roots);

  const limit = createLimiter(CONCURRENCY);
  // By content: files with the same bytes share their copies.
  const copies = new Map<string, Promise<Copies>>();
  let unreadable = 0;
  const built = await allSettledOrThrow(
    walk.files.map((walked) =>
      limit(async (): Promise<readonly [string, AssetManifestEntry] | undefined> => {
        const compressible = isCompressibleAsset(walked.path);
        const read = await readForIndex(
          walked.file,
          walked.path,
          compressible ? COMPRESS_MAX_BYTES : 0,
        );
        // Gone since the walk: not part of the build.
        if (read === 'gone') return undefined;
        if (read === 'unreadable') {
          unreadable += 1;
          return undefined;
        }
        let kept: Copies = {};
        if (compressible && read.bytes !== undefined && read.size >= COMPRESS_MIN_BYTES) {
          let writing = copies.get(read.hash);
          if (writing === undefined) {
            writing = writeCopies(outDir, read.bytes);
            copies.set(read.hash, writing);
          }
          kept = await writing;
        }
        const entry: AssetManifestEntry = Object.freeze({
          hash: read.hash,
          size: read.size,
          immutable: fingerprinted.has(walked.path),
          owner: walked.owner,
          ...kept,
        });
        return [walked.path, entry];
      }),
    ),
  );
  if (unreadable > 0) throw new AssetErrors.Error('build_unreadable', { count: unreadable });

  const entries = built.filter((pair) => pair !== undefined);
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const manifest: AssetManifest = Object.freeze({
    version: MANIFEST_VERSION,
    assets: Object.freeze(Object.fromEntries(entries)),
  });
  const replaced = await replacedManifest(outDir);
  await place(outDir, MANIFEST_FILE, `${JSON.stringify(manifest, null, 2)}\n`);
  await prune(outDir, replaced === undefined ? [manifest] : [manifest, replaced]);
  warnLeftOut(walk);
  return manifest;
}

/** The validated `fingerprinted` set of `options`. */
function fingerprintedPaths(options: BuildAssetsOptions): ReadonlySet<string> {
  if (!isAssetLayout(options)) throw new AssetErrors.Error('invalid_build');
  const listed: unknown = options.fingerprinted ?? [];
  if (!Array.isArray(listed) || !listed.every((path) => typeof path === 'string')) {
    throw new AssetErrors.Error('invalid_build');
  }
  return new Set(listed);
}

/**
 * Create `outDir` and make sure it is a real directory that neither holds a
 * root nor lies in one, its symbolic links resolved.
 */
async function prepareDirectory(
  outDir: string,
  roots: readonly ResolvedAssetRoot[],
): Promise<void> {
  const overlaps = (directory: string, rootOf: (dir: string) => string): boolean =>
    roots.some(({ dir }) => {
      const root = rootOf(dir);
      return isPathInside(root, directory) || isPathInside(directory, root);
    });
  if (overlaps(outDir, (dir) => dir)) throw new AssetErrors.Error('build_location');
  const located = await writing(async () => {
    await mkdir(outDir, { recursive: true });
    return (await lstat(outDir)).isDirectory() && !overlaps(realpathSync(outDir), realpathSync);
  });
  if (!located) throw new AssetErrors.Error('build_location');
}

/** Write the compressed copies of `bytes` that are smaller than it. */
async function writeCopies(outDir: string, bytes: Uint8Array<ArrayBuffer>): Promise<Copies> {
  const [br, gz] = await Promise.all([
    brotliAsync(bytes, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
        [constants.BROTLI_PARAM_SIZE_HINT]: bytes.byteLength,
      },
    }),
    gzipAsync(bytes, { level: constants.Z_BEST_COMPRESSION }),
  ]);
  const kept: { br?: AssetManifestCopy; gzip?: AssetManifestCopy } = {};
  for (const [coding, encoded] of [
    ['br', br],
    ['gzip', gz],
  ] as const) {
    if (encoded.byteLength >= bytes.byteLength) continue;
    const copy = Object.freeze({
      hash: hashOf(createHash('sha256').update(encoded)),
      size: encoded.byteLength,
    });
    const name = copyFileName(copy, coding);
    // The same bytes are left in place: Windows cannot replace a file a server has open.
    if (!(await holds(join(outDir, name), encoded))) await place(outDir, name, encoded);
    kept[coding] = copy;
  }
  return kept;
}

/** Whether the file at `path` is a regular one with exactly these bytes. */
async function holds(path: string, bytes: Buffer): Promise<boolean> {
  try {
    const stat = await lstat(path);
    return stat.isFile() && stat.size === bytes.byteLength && bytes.equals(await readFile(path));
  } catch {
    return false; // absent or unreadable: the copy is written, and a failure there reported
  }
}

/** The manifest in `outDir` this build replaces, or `undefined` when none can be read. */
async function replacedManifest(outDir: string): Promise<AssetManifest | undefined> {
  try {
    return await readManifest(outDir);
  } catch (error) {
    // Not a manifest: it names no copy to keep, and this build's takes its place.
    if (AssetErrors.is(error, 'invalid_manifest')) return undefined;
    throw error;
  }
}

/** Write `contents` to `name` in `outDir` through a temporary sibling. */
async function place(outDir: string, name: string, contents: string | Uint8Array): Promise<void> {
  const target = join(outDir, name);
  const staged = `${target}.${randomBytes(8).toString('hex')}.tmp`;
  await writing(async () => {
    try {
      await writeFile(staged, contents);
      await rename(staged, target);
    } catch (error) {
      await rm(staged, { force: true });
      throw error;
    }
  });
}

/** Remove what earlier builds wrote and none of `manifests` names. */
async function prune(outDir: string, manifests: readonly AssetManifest[]): Promise<void> {
  const kept = new Set<string>();
  for (const entry of manifests.flatMap(({ assets }) => Object.values(assets))) {
    for (const coding of COPY_CODINGS) {
      const copy = entry[coding];
      if (copy !== undefined) kept.add(copyFileName(copy, coding));
    }
  }
  await writing(async () => {
    for (const dirent of await readdir(outDir, { withFileTypes: true })) {
      if (!dirent.isFile() || kept.has(dirent.name) || !OWN_FILE.test(dirent.name)) continue;
      await rm(join(outDir, dirent.name), { force: true });
    }
  });
}

/** Run a filesystem write, its failure as the value-free `asset.build_write_failed`. */
async function writing<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    throw new AssetErrors.Error('build_write_failed', {}, { cause: error });
  }
}

/** Every result, or the first failure once all have settled, so no write outlives the call. */
async function allSettledOrThrow<T>(tasks: readonly Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(tasks);
  return settled.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}
