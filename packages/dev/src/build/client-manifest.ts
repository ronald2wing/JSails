/**
 * The client manifest, `dist/client.json`: what a page must load of the client
 * bundle, per entry, and the URLs whose names hold their content hash.
 *
 * It is read by the runtime (`clientAssets`) and by the asset pass, neither of
 * which knows the bundler's own manifest format. Every path is a decoded URL
 * path below the bundle's base. A build with no client entry writes one with no
 * entries, so a stale manifest of an earlier build never outlives it.
 */

import type { Rolldown } from 'vite';

/**
 * What a page loads of one client entry.
 *
 * @internal
 */
export interface ClientManifestEntry {
  readonly scripts: readonly string[];
  readonly styles: readonly string[];
  readonly preloads: readonly string[];
}

/**
 * The document in `dist/client.json`.
 *
 * @internal
 */
export interface ClientManifest {
  readonly version: 1;
  /** The entry a page loads when it names none. */
  readonly default?: string;
  readonly entries: Readonly<Record<string, ClientManifestEntry>>;
  readonly fingerprinted: readonly string[];
}

/**
 * Where the client manifest is written, below the project root.
 *
 * @internal
 */
export const CLIENT_MANIFEST_FILE = 'dist/client.json';

/** The chunks `chunk` imports statically, transitively, in load order. */
function staticImports(
  bundle: Rolldown.OutputBundle,
  chunk: Rolldown.OutputChunk,
  seen = new Set<string>([chunk.fileName]),
): readonly string[] {
  const found: string[] = [];
  for (const name of chunk.imports) {
    const imported = bundle[name];
    if (imported?.type !== 'chunk' || seen.has(name)) continue;
    seen.add(name);
    found.push(...staticImports(bundle, imported, seen), name);
  }
  return found;
}

/** Whether `chunk` runs anything: a module of it rendered code, or it imports a chunk that may. */
function rendersCode(chunk: Rolldown.OutputChunk): boolean {
  return (
    chunk.imports.length > 0 ||
    chunk.dynamicImports.length > 0 ||
    Object.values(chunk.modules).some((module) => module.renderedLength > 0)
  );
}

/**
 * The client manifest of `bundle`, whose entries are `entries` (source id by
 * chunk name), served below `base`.
 *
 * @internal
 */
export function clientManifestOf(
  bundle: Rolldown.OutputBundle,
  entries: Readonly<Record<string, string>>,
  base: string,
): ClientManifest {
  const url = (file: string): string => `${base}${file}`;
  const outputs = Object.values(bundle);
  // One stylesheet for the whole bundle (`cssCodeSplit: false`): a lazy chunk's
  // rules are never late.
  const styles = outputs
    .filter((output) => output.type === 'asset' && output.fileName.endsWith('.css'))
    .map((output) => url(output.fileName))
    .sort();
  const described: Record<string, ClientManifestEntry> = {};
  for (const [name, source] of Object.entries(entries)) {
    const chunk = outputs.find(
      (output): output is Rolldown.OutputChunk =>
        output.type === 'chunk' && output.isEntry && output.name === name,
    );
    if (chunk === undefined) continue;
    described[source] = {
      // An entry that only gathers the stylesheet (a site with `.jsails` styles
      // and no browser code) has nothing a page must run.
      scripts: rendersCode(chunk) ? [url(chunk.fileName)] : [],
      styles,
      preloads: staticImports(bundle, chunk).map(url),
    };
  }
  const [first] = Object.keys(described);
  return {
    version: 1,
    ...(first === undefined ? {} : { default: first }),
    entries: described,
    fingerprinted: outputs.map((output) => url(output.fileName)).sort(),
  };
}

/** The manifest of a project without a client entry. */
export const EMPTY_CLIENT_MANIFEST: ClientManifest = Object.freeze({
  version: 1,
  entries: Object.freeze({}),
  fingerprinted: Object.freeze([]),
});
