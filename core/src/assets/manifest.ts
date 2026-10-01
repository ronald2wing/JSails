/**
 * The asset manifest: what the build pass (`build.ts`) recorded about every
 * file of the asset roots, and the index a production server opens from it.
 *
 * The manifest is JSON in {@link MANIFEST_FILE} of the build directory, beside
 * the precompressed copies it names, each by its own content (`<hash>.br`,
 * `<hash>.gz`). It holds no location and no time: an asset's file is its
 * root's directory plus its path, so a build can be copied anywhere, and the
 * same inputs give the same bytes. The build directory lies outside every
 * asset root (it is `dist/assets/` of an app), so no URL reaches anything in
 * it.
 *
 * {@link openBuiltAssets} takes the manifest as the truth and checks the disk
 * against it before anything is served: the size of every asset and every
 * copy, and the hash of each asset it holds inline (those are read anyway).
 * A difference, a listed file that is gone, or a file the manifest does not
 * list fails the start with the counts (`asset.manifest_mismatch`): in
 * production the asset roots are a snapshot of the build.
 */

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { isErrno } from '../errors/inspect.js';
import { AssetErrors, pathSlot } from './asset-errors.js';
import {
  assetIndexOf,
  INLINE_BUDGET_BYTES,
  INLINE_MAX_BYTES,
  warnLeftOut,
  type AssetEntry,
  type AssetIndex,
  type AssetVariant,
} from './asset-index.js';
import { validateAssetPath } from './asset-path.js';
import {
  lstatForIndex,
  readForIndex,
  resolveRoots,
  walkRoots,
  type AssetRoot,
  type WalkedFile,
} from './asset-walk.js';

/**
 * The manifest's file name in the build directory. The compiler writes a
 * project's own `assets/` modules into the same directory, JSON modules
 * included, so the name ends in an extension it never writes.
 */
export const MANIFEST_FILE = 'assets.manifest';

/** The manifest format this version writes and reads. */
export const MANIFEST_VERSION = 1;

/** The file extension of each precompressed copy. */
const COPY_EXTENSIONS = Object.freeze({ br: '.br', gzip: '.gz' });

/** The codings a manifest entry may have a copy in. */
export const COPY_CODINGS: readonly ['br', 'gzip'] = Object.freeze(['br', 'gzip'] as const);

/** A content hash as a manifest and a copy's file name carry it. */
const HASH = /^[A-Za-z0-9_-]{16}$/;

/**
 * A precompressed copy of an asset, in the build directory.
 *
 * @public
 */
export interface AssetManifestCopy {
  /** The hash of the copy's own bytes, which names its file. */
  readonly hash: string;
  /** Its size in bytes. */
  readonly size: number;
}

/**
 * What the build pass recorded about one asset.
 *
 * @public
 */
export interface AssetManifestEntry {
  /** Its content hash: SHA-256, base64url, 16 characters. */
  readonly hash: string;
  /** Its size in bytes. */
  readonly size: number;
  /** Whether the bundler named it by its content. */
  readonly immutable: boolean;
  /** Who provides it: `app` or a plugin's name. */
  readonly owner: string;
  /** Its brotli copy, when it has one. */
  readonly br?: AssetManifestCopy;
  /** Its gzip copy, when it has one. */
  readonly gzip?: AssetManifestCopy;
}

/**
 * Every asset the build pass found, by URL path (decoded), sorted.
 *
 * @public
 */
export interface AssetManifest {
  readonly version: typeof MANIFEST_VERSION;
  readonly assets: Readonly<Record<string, AssetManifestEntry>>;
}

/**
 * Where an app's assets come from and where their build goes: what the build
 * pass writes and a production server opens.
 *
 * @public
 */
export interface AssetLayout {
  readonly roots: readonly AssetRoot[];
  /** The build directory, outside every root. */
  readonly outDir: string;
}

/** The file name of `copy`, in `coding`, in the build directory. */
export function copyFileName(copy: AssetManifestCopy, coding: 'br' | 'gzip'): string {
  return `${copy.hash}${COPY_EXTENSIONS[coding]}`;
}

/** Whether `layout` has the shape of an {@link AssetLayout}. */
export function isAssetLayout(layout: unknown): layout is AssetLayout {
  if (layout === null || typeof layout !== 'object') return false;
  const { roots, outDir } = layout as Partial<AssetLayout>;
  return Array.isArray(roots) && typeof outDir === 'string' && outDir !== '';
}

/**
 * The index of `layout`'s roots as the build recorded them, or `undefined`
 * when `layout.outDir` holds no manifest.
 *
 * @throws `asset.invalid_build`, `asset.invalid_root`, `asset.invalid_prefix`,
 *   `asset.duplicate_asset`, `asset.read_failed`, `asset.invalid_manifest`,
 *   `asset.manifest_mismatch`.
 * @public
 */
export async function openBuiltAssets(layout: AssetLayout): Promise<AssetIndex | undefined> {
  if (!isAssetLayout(layout)) throw new AssetErrors.Error('invalid_build');
  const outDir = resolve(layout.outDir);
  const manifest = await readManifest(outDir);
  if (manifest === undefined) return undefined;
  const roots = resolveRoots(layout.roots);
  const walk = walkRoots(roots);

  const listed = new Map(Object.entries(manifest.assets));
  const unlisted: string[] = [];
  const changed: string[] = [];
  const missing: string[] = [];
  const entries: AssetEntry[] = [];
  let budget = INLINE_BUDGET_BYTES;
  for (const walked of walk.files) {
    const recorded = listed.get(walked.path);
    if (recorded === undefined || recorded.owner !== walked.owner) {
      unlisted.push(walked.path);
      continue;
    }
    listed.delete(walked.path);
    const found = await verify(walked, recorded, outDir, Math.min(INLINE_MAX_BYTES, budget));
    if (found === 'gone') {
      missing.push(walked.path);
    } else if (found === 'changed') {
      changed.push(walked.path);
    } else {
      if (found.inline !== undefined) budget -= found.size;
      entries.push(found);
    }
  }
  missing.push(...listed.keys());

  const differing = [...changed, ...missing, ...unlisted].sort();
  const first = differing[0];
  if (first !== undefined) {
    throw new AssetErrors.Error('manifest_mismatch', {
      count: differing.length,
      changed: changed.length,
      missing: missing.length,
      unlisted: unlisted.length,
      path: pathSlot(first),
    });
  }
  warnLeftOut(walk);
  return assetIndexOf(entries, { source: 'manifest', roots });
}

/**
 * The entry of the file `walked` found, held inline up to `inlineMax` bytes;
 * `changed` when it or a copy is not what `recorded` states, `gone` when it
 * is no longer a regular file.
 */
async function verify(
  walked: WalkedFile,
  recorded: AssetManifestEntry,
  outDir: string,
  inlineMax: number,
): Promise<AssetEntry | 'changed' | 'gone'> {
  const { path, file, owner } = walked;
  const stat = lstatForIndex(file, path);
  if (stat === 'unreadable') throw new AssetErrors.Error('read_failed', { path: pathSlot(path) });
  if (stat === 'gone' || !stat.isFile()) return 'gone';
  if (stat.size !== BigInt(recorded.size)) return 'changed';
  let inline: Uint8Array<ArrayBuffer> | undefined;
  if (recorded.size <= inlineMax) {
    const read = await readForIndex(file, path, inlineMax);
    if (read === 'gone') return 'gone';
    if (read === 'unreadable') throw new AssetErrors.Error('read_failed', { path: pathSlot(path) });
    if (read.hash !== recorded.hash || read.size !== recorded.size) return 'changed';
    inline = read.bytes;
  }
  const encodings: { br?: AssetVariant; gzip?: AssetVariant } = {};
  for (const coding of COPY_CODINGS) {
    const copy = recorded[coding];
    if (copy === undefined) continue;
    const copyFile = join(outDir, copyFileName(copy, coding));
    const copyStat = lstatForIndex(copyFile, path);
    if (typeof copyStat === 'string' || !copyStat.isFile() || copyStat.size !== BigInt(copy.size)) {
      return 'changed';
    }
    encodings[coding] = Object.freeze({ file: copyFile, size: copy.size });
  }
  return Object.freeze({
    path,
    file,
    hash: recorded.hash,
    size: recorded.size,
    immutable: recorded.immutable,
    ...(inline === undefined ? {} : { inline }),
    encodings: Object.freeze(encodings),
    owner,
  });
}

/**
 * The manifest in `outDir`, or `undefined` when there is none.
 *
 * @throws `asset.invalid_manifest`.
 */
export async function readManifest(outDir: string): Promise<AssetManifest | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(outDir, MANIFEST_FILE), 'utf8'));
  } catch (error) {
    if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')) return undefined;
    throw new AssetErrors.Error('invalid_manifest', {}, { cause: error });
  }
  if (!isManifest(parsed)) throw new AssetErrors.Error('invalid_manifest');
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isManifest(value: unknown): value is AssetManifest {
  if (!isRecord(value) || value['version'] !== MANIFEST_VERSION) return false;
  const assets = value['assets'];
  if (!isRecord(assets)) return false;
  return Object.entries(assets).every(([path, entry]) => validateAssetPath(path) && isEntry(entry));
}

function isEntry(value: unknown): value is AssetManifestEntry {
  if (!isRecord(value)) return false;
  return (
    isContent(value) &&
    typeof value['immutable'] === 'boolean' &&
    typeof value['owner'] === 'string' &&
    COPY_CODINGS.every((coding) => {
      const copy = value[coding];
      return copy === undefined || (isRecord(copy) && isContent(copy));
    })
  );
}

/** Whether `value` states the hash and the size of a file. */
function isContent(value: Record<string, unknown>): boolean {
  return typeof value['hash'] === 'string' && HASH.test(value['hash']) && isSize(value['size']);
}

function isSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
