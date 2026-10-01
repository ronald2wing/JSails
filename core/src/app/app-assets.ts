/**
 * The assets of an application: which directories they come from and where
 * their build goes, the index an application opens over them, and the build
 * `jsails build` and `jsails assets:build` run.
 *
 * {@link assetLayout} is the one place that states an app's asset roots, so
 * what the build recorded and what a server serves cannot disagree.
 */

import { AssetErrors } from '../assets/asset-errors.js';
import { createAssetIndex, type AssetIndex } from '../assets/asset-index.js';
import type { AssetLayout, AssetManifest } from '../assets/manifest.js';
import type { PluginMode } from '../plugins/contract/instance.js';
import { APP_BUILT_ASSETS_DIR } from './config/defaults.js';
import type { ResolvedAppConfig } from './config/index.js';
import { readClientManifest } from './client-assets.js';
import { builtAssetsDir } from './config/paths.js';

/**
 * The asset roots of the app `config` describes (its `public/`) and the
 * directory their build goes to (`dist/assets/`): what `buildAssets` and
 * `openBuiltAssets` take.
 *
 * @public
 */
export function assetLayout(config: Pick<ResolvedAppConfig, 'publicDir' | 'rootDir'>): AssetLayout {
  return Object.freeze({
    roots: Object.freeze([Object.freeze({ dir: config.publicDir })]),
    outDir: builtAssetsDir(config.rootDir),
  });
}

/**
 * The asset index an application in `mode` serves: one that follows the files
 * in development; in production the built index, when a build left its
 * manifest; a snapshot hashed now otherwise. A test run always takes the
 * snapshot: it may follow a bundler run no asset build has recorded.
 */
export async function openAppAssets(
  config: Pick<ResolvedAppConfig, 'publicDir' | 'rootDir'>,
  mode: PluginMode,
): Promise<AssetIndex> {
  const layout = assetLayout(config);
  if (mode === 'production') {
    const { openBuiltAssets } = await import('../assets/manifest.js');
    const built = await openBuiltAssets(layout);
    if (built !== undefined) return built;
  }
  return createAssetIndex({
    roots: layout.roots,
    mode: mode === 'development' ? 'watch' : 'snapshot',
  });
}

/** What {@link buildAppAssets} produced. */
export interface AppAssetBuild {
  readonly manifest: AssetManifest;
  /** The built index, as a production server opens it. */
  readonly index: AssetIndex;
}

/**
 * Run the asset build of the app `config` describes and open its index.
 * `fingerprinted` lists the bundler's content-hashed outputs (see
 * `buildAssets`); by default, the ones the client build recorded.
 */
export async function buildAppAssets(
  config: Pick<ResolvedAppConfig, 'publicDir' | 'rootDir'>,
  fingerprinted: readonly string[] = readClientManifest(config.rootDir).fingerprinted,
): Promise<AppAssetBuild> {
  const layout = assetLayout(config);
  const [{ buildAssets }, { openBuiltAssets }] = await Promise.all([
    import('../assets/build.js'),
    import('../assets/manifest.js'),
  ]);
  const manifest = await buildAssets({ ...layout, fingerprinted });
  const index = await openBuiltAssets(layout);
  // Only a directory removed in between leaves no manifest to open.
  if (index === undefined) throw new AssetErrors.Error('invalid_manifest');
  return { manifest, index };
}

/** One line on a finished asset build. */
export function describeAssetBuild(manifest: AssetManifest): string {
  const entries = Object.values(manifest.assets);
  const compressed = entries.filter(({ br, gzip }) => br !== undefined || gzip !== undefined);
  return `Indexed ${entries.length} asset(s), ${compressed.length} with precompressed copies (${APP_BUILT_ASSETS_DIR}).`;
}
