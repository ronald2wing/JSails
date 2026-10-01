/**
 * The bare names of a project as values: what `jsails console` puts into its
 * REPL's own context, so a name a project module writes bare can be typed at
 * the prompt. Nothing is put on `globalThis`.
 *
 * The build lists them in `dist/symbols.js`, each with an `import()` thunk of
 * its provider that resolves as the app's own modules do and the export it
 * is (`default` for a `.jsails` component). A provider that loads without
 * that export is named as unavailable, never bound as `undefined`.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { isRecord } from '../json/shape.js';
import { importFile } from '../support/project-paths.server.js';

/** Where the build lists the names, below the project root. */
const SYMBOLS_FILE = ['dist', 'symbols.js'] as const;

/** The version of the list this reads; a list of another one offers nothing until rebuilt. */
const SYMBOLS_VERSION = 2;

/** The symbols and the providers that could not be loaded. */
export interface ConsoleSymbols {
  readonly values: Readonly<Record<string, unknown>>;
  /** Value-free: package specifiers and project-relative paths. */
  readonly unavailable: readonly string[];
}

/** One name of the built list. */
interface BuiltSymbol {
  readonly name: string;
  /** The provider's export the name is. */
  readonly export: string;
  readonly from: string;
  readonly load: () => Promise<unknown>;
}

function isBuiltSymbol(value: unknown): value is BuiltSymbol {
  return (
    isRecord(value) &&
    typeof value['name'] === 'string' &&
    typeof value['export'] === 'string' &&
    typeof value['from'] === 'string' &&
    typeof value['load'] === 'function'
  );
}

/** The built list; a project that was never built has no names to offer yet. */
async function builtSymbols(rootDir: string): Promise<readonly BuiltSymbol[]> {
  const file = join(rootDir, ...SYMBOLS_FILE);
  if (!existsSync(file)) return [];
  const module = await importFile<{ readonly default?: unknown }>(file);
  if (!isRecord(module.default) || module.default['version'] !== SYMBOLS_VERSION) return [];
  const list = module.default['symbols'];
  return Array.isArray(list) ? list.filter(isBuiltSymbol) : [];
}

/** Import every provider of the project's bare names once. */
export async function loadConsoleSymbols(rootDir: string): Promise<ConsoleSymbols> {
  const values: Record<string, unknown> = {};
  const unavailable = new Set<string>();
  for (const symbol of await builtSymbols(rootDir)) {
    let provider: Readonly<Record<string, unknown>>;
    try {
      provider = (await symbol.load()) as Readonly<Record<string, unknown>>;
    } catch {
      // Named once per provider: the prompt opens without its names.
      unavailable.add(symbol.from);
      continue;
    }
    if (Object.hasOwn(provider, symbol.export)) {
      values[symbol.name] = provider[symbol.export];
    } else {
      unavailable.add(symbol.from);
    }
  }
  return Object.freeze({
    values: Object.freeze(values),
    unavailable: Object.freeze([...unavailable]),
  });
}
