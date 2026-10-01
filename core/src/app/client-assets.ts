/**
 * The client bundle of an application as its pages link it: `dist/client.json`,
 * the manifest the build leaves beside the server modules, read once per
 * application (and again when it changes in development, where a client edit
 * rebuilds the bundle under a running server).
 */

import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { ClientAssets, ClientAssetsResolver } from '../contracts/http.js';
import { isErrno } from '../errors/inspect.js';
import { defineErrors, type ErrorRegistry } from '../errors/registry.js';
import { isRecord } from '../json/shape.js';
import type { PluginMode } from '../plugins/contract/instance.js';

/** The client manifest, below the application root. */
export const CLIENT_MANIFEST_PATH = 'dist/client.json';

const CLIENT_ASSET_ERRORS = {
  invalid_manifest: {
    kind: 'internal',
    message: 'the client manifest dist/client.json is not one this version reads',
    suggestion: 'Build the app again (npm run build)',
  },
  unknown_entry: {
    kind: 'invalid',
    message: 'the client bundle has no such entry',
    suggestion: 'Name a client entry of the build (the client option of jsails() in vite.config)',
  },
} as const;

/** The client bundle's codes, `client_assets.*`. */
export const ClientAssetErrors: ErrorRegistry<'client_assets', typeof CLIENT_ASSET_ERRORS> =
  defineErrors('client_assets', CLIENT_ASSET_ERRORS);

/** What the build recorded of the client bundle. */
export interface ClientManifest {
  readonly defaultEntry: string | undefined;
  readonly entries: ReadonlyMap<string, ClientAssets>;
  /** The URL paths whose names hold their content hash. */
  readonly fingerprinted: readonly string[];
}

const NO_ASSETS: ClientAssets = Object.freeze({
  scripts: Object.freeze([]),
  styles: Object.freeze([]),
  preloads: Object.freeze([]),
});

const NO_CLIENT: ClientManifest = Object.freeze({
  defaultEntry: undefined,
  entries: new Map(),
  fingerprinted: Object.freeze([]),
});

function paths(value: unknown): readonly string[] {
  if (!Array.isArray(value) || !value.every((path) => typeof path === 'string')) {
    throw new ClientAssetErrors.Error('invalid_manifest');
  }
  return Object.freeze([...value]);
}

function parseManifest(text: string): ClientManifest {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    throw new ClientAssetErrors.Error('invalid_manifest');
  }
  if (!isRecord(document) || document['version'] !== 1 || !isRecord(document['entries'])) {
    throw new ClientAssetErrors.Error('invalid_manifest');
  }
  const entries = new Map<string, ClientAssets>();
  for (const [source, entry] of Object.entries(document['entries'])) {
    if (!isRecord(entry)) throw new ClientAssetErrors.Error('invalid_manifest');
    entries.set(
      source,
      Object.freeze({
        scripts: paths(entry['scripts']),
        styles: paths(entry['styles']),
        preloads: paths(entry['preloads']),
      }),
    );
  }
  const defaultEntry = document['default'];
  if (defaultEntry !== undefined && typeof defaultEntry !== 'string') {
    throw new ClientAssetErrors.Error('invalid_manifest');
  }
  return Object.freeze({
    defaultEntry,
    entries,
    fingerprinted: paths(document['fingerprinted']),
  });
}

function manifestFile(rootDir: string): string {
  return join(rootDir, ...CLIENT_MANIFEST_PATH.split('/'));
}

/**
 * The client manifest of the app under `rootDir`; an app that was not built,
 * or has no client, has none.
 *
 * @throws `client_assets.invalid_manifest`.
 */
export function readClientManifest(rootDir: string): ClientManifest {
  let text: string;
  try {
    text = readFileSync(manifestFile(rootDir), 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return NO_CLIENT;
    throw error;
  }
  return parseManifest(text);
}

/** What changes when the manifest is written again. */
function stampOf(rootDir: string): string {
  const stat = statSync(manifestFile(rootDir), { throwIfNoEntry: false });
  return stat === undefined ? '' : `${stat.mtimeMs}:${stat.size}`;
}

/**
 * The resolver every request context of the app carries. A name the bundle
 * does not have is `client_assets.unknown_entry`, unless the app has no client
 * bundle at all: then every entry is empty, as before its first build.
 */
export function openClientAssets(rootDir: string, mode: PluginMode): ClientAssetsResolver {
  let manifest = readClientManifest(rootDir);
  // Only development rebuilds under a running app; production reads the file once.
  let stamp = mode === 'development' ? stampOf(rootDir) : '';
  const current = (): ClientManifest => {
    if (mode !== 'development') return manifest;
    const now = stampOf(rootDir);
    if (now !== stamp) {
      manifest = readClientManifest(rootDir);
      stamp = now;
    }
    return manifest;
  };
  return (entry) => {
    const { entries, defaultEntry } = current();
    if (entries.size === 0) return NO_ASSETS;
    const assets = entries.get(entry ?? defaultEntry ?? '');
    if (assets === undefined) throw new ClientAssetErrors.Error('unknown_entry');
    return assets;
  };
}
