/**
 * Where a command that is not built in comes from, found without importing
 * any command module (the reader of the first is in `command-sources.ts`):
 *
 * - **Dependency manifests.** The `jsails.commands` list (`{ name, summary,
 *   module }`) of each direct dependency (`dependencies` and
 *   `devDependencies` of the project's `package.json`), whose `package.json`
 *   is found by walking `node_modules` up from the project root, as Node
 *   does. `module` is the package itself or one of its subpaths; its default
 *   export is a `defineCommand` value. The reader is structural, so listing
 *   commands loads no schema library.
 * - **The application manifest.** `jsails a:b` runs the command the build
 *   named `a:b` (`commands/a/b.ts`: a colon is a directory, since a colon is
 *   no portable file name), loaded by the manifest's own `import()`. The
 *   compiled manifest imports nothing until a loader runs, so listing from it
 *   imports no command. Help lists its commands, a source under `commands/`
 *   it does not name as not built, and each command's summary from
 *   `node_modules/.cache/jsails/commands.json`, a cache the dispatcher writes
 *   when it imports a command anyway (beside the dependencies, not under
 *   `.jsails/`, which holds only what `jsails sync` writes for editors). A cache entry counts only while the built file's SHA-256
 *   digest matches, so an edited command shows no stale summary.
 *
 * A command module that throws at import is still listed
 * ({@link listExternalCommands}); running
 * one starts from {@link locateExternal}, which refuses a name two sources
 * claim rather than guess. Running a built-in starts from `builtinClaimant`
 * of `command-sources.ts`, which names a source that claims its name.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, parse as parsePath } from 'node:path';

import { walkSortedFiles } from '../compiler/sorted-file-walk.js';
import type { ManifestNamedModule, ModuleLoader } from '../kernel/project-loader.js';
import {
  APP_COMMANDS_DIR,
  COMMAND_NAME_PATTERN,
  builtAppCommand,
  isRecord,
  readDependencyCommands,
  readJson,
  type DependencyCommand,
} from './command-sources.js';
import type { GlobalHelpSections, ListedAppCommand } from './help.js';
import { PACKAGE_COMMANDS } from './manifest.js';

// ---------------------------------------------------------------------------
// The app's commands
// ---------------------------------------------------------------------------

/** The directory app command sources live in. */
const APP_SOURCES_DIR = 'commands';
const SOURCES = new Set(['.ts', '.mts']);

/** The command a source under `commands/` (`a/b.ts`) defines (`a:b`). */
function commandNameOf(relative: string): string {
  const { dir, name } = parsePath(relative);
  return dir === '' ? name : `${dir.split('/').join(':')}:${name}`;
}

/** The path under `dist/commands/` the source id of a command compiles to. */
function builtPathOf(file: string): string {
  return file.slice(`${APP_SOURCES_DIR}/`.length).replace(/\.m?tsx?$/, '.js');
}

/** The manifest's commands, each with its loader; an unbuilt app has none. */
async function manifestCommands(
  root: string,
): Promise<readonly (ManifestNamedModule & { readonly load: ModuleLoader })[]> {
  const [{ builtProjectLoader }, { manifestModule }] = await Promise.all([
    import('../kernel/built-project-loader.js'),
    import('../kernel/project-loader.js'),
  ]);
  const manifest = await builtProjectLoader(root).manifest();
  return manifest.commands.map((entry) => ({
    ...entry,
    load: manifestModule(manifest, entry.file).load,
  }));
}

/** The summary cache's file, relative to the project root. */
export const SUMMARY_CACHE = 'node_modules/.cache/jsails/commands.json';

interface CacheEntry {
  readonly sha256: string;
  readonly summary: string;
}

function readCache(root: string): Readonly<Record<string, CacheEntry>> {
  const cache = readJson(join(root, ...SUMMARY_CACHE.split('/')));
  if (!isRecord(cache) || cache['version'] !== 1 || !isRecord(cache['entries'])) return {};
  const entries: Record<string, CacheEntry> = {};
  for (const [file, entry] of Object.entries(cache['entries'])) {
    if (
      isRecord(entry) &&
      typeof entry['sha256'] === 'string' &&
      typeof entry['summary'] === 'string'
    ) {
      entries[file] = { sha256: entry['sha256'], summary: entry['summary'] };
    }
  }
  return entries;
}

/** The digest of a built file, or `undefined` when it cannot be read. */
function digest(file: string): string | undefined {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex');
  } catch {
    // A deployment may hold the manifest and not the file it names; running
    // the command reports that, and help shows no summary.
    return undefined;
  }
}

/**
 * Record app command `relative`'s summary (a path under `dist/commands/`)
 * against the digest of its built file.
 */
export function recordAppCommandSummary(root: string, relative: string, summary: string): void {
  const sha256 = digest(join(root, ...APP_COMMANDS_DIR.split('/'), ...relative.split('/')));
  if (sha256 === undefined) return;
  const entries = { ...readCache(root), [relative]: { sha256, summary } };
  const path = join(root, ...SUMMARY_CACHE.split('/'));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
}

/**
 * The app commands help lists, and what it could not list: a source whose
 * name is no command name, or a manifest that does not load.
 */
export async function listAppCommands(root: string): Promise<{
  readonly commands: readonly ListedAppCommand[];
  readonly problems: readonly string[];
}> {
  const cache = readCache(root);
  const commands: ListedAppCommand[] = [];
  const problems: string[] = [];
  const built = new Set<string>();
  const builtDir = join(root, ...APP_COMMANDS_DIR.split('/'));
  let listed: readonly ManifestNamedModule[] = [];
  try {
    listed = await manifestCommands(root);
  } catch {
    // Help still lists everything else; running a command reports the failure.
    problems.push('dist/manifest.js: the application manifest failed to load');
  }
  for (const { name, file } of listed) {
    if (!COMMAND_NAME_PATTERN.test(name)) {
      problems.push(`${file}: not a command name`);
      continue;
    }
    built.add(name);
    const relative = builtPathOf(file);
    const cached = cache[relative];
    const summary =
      cached !== undefined && cached.sha256 === digest(join(builtDir, ...relative.split('/')))
        ? cached.summary
        : undefined;
    commands.push({ name, summary, unbuilt: false });
  }
  const sources = walkSortedFiles(join(root, APP_SOURCES_DIR), {
    extensions: SOURCES,
    skipDotEntries: true,
    include: (file) => !file.endsWith('.d.ts') && !/\.test\.m?ts$/.test(file),
  });
  for (const relative of sources) {
    const name = commandNameOf(relative);
    if (!COMMAND_NAME_PATTERN.test(name)) {
      problems.push(`${APP_SOURCES_DIR}/${relative}: not a command name`);
    } else if (!built.has(name)) {
      built.add(name);
      commands.push({ name, summary: undefined, unbuilt: true });
    }
  }
  commands.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { commands, problems };
}

// ---------------------------------------------------------------------------
// Both sources together
// ---------------------------------------------------------------------------

/**
 * What the global help lists besides the built-ins (named by `builtins`): a
 * command that takes a name already listed is left out, with a problem line.
 */
export async function listExternalCommands(
  root: string,
  builtins: ReadonlySet<string>,
): Promise<GlobalHelpSections> {
  const dependencies = readDependencyCommands(root);
  const app = await listAppCommands(root);
  const problems = [...dependencies.problems, ...app.problems];
  const owners = new Map<string, string>();
  const ownerOf = (name: string): string | undefined =>
    builtins.has(name) ? 'jsails' : owners.get(name);
  const listedDependencies = dependencies.commands.filter((command) => {
    const owner = ownerOf(command.name);
    if (owner !== undefined) {
      problems.push(`${command.packageName}: command ${command.name} is also declared by ${owner}`);
      return false;
    }
    owners.set(command.name, command.packageName);
    return true;
  });
  const listedApp = app.commands.filter((command) => {
    const owner = ownerOf(command.name);
    if (owner !== undefined) {
      problems.push(`${APP_SOURCES_DIR}: command ${command.name} is also declared by ${owner}`);
      return false;
    }
    return true;
  });
  return { dependencies: listedDependencies, app: listedApp, problems };
}

/** A command that is not built in, located. */
export type ExternalCommand =
  | { readonly kind: 'dependency'; readonly command: DependencyCommand }
  | {
      readonly kind: 'app';
      /** Its source id, `commands/a/b.ts`. */
      readonly file: string;
      /** The path under `dist/commands/` it is built at. */
      readonly relative: string;
      /** The manifest's import of it. */
      readonly load: ModuleLoader;
    };

/** The app's manifest entry for command `name`, if it lists one. */
async function appCommand(name: string, root: string) {
  return (await manifestCommands(root)).find((command) => command.name === name);
}

/**
 * The file by which the app also declares command `name` of a dependency, or
 * `undefined` when it does not. A dependency's command needs nothing of the
 * app's build, so a manifest that does not load cannot stop it: what the app
 * declares is then read from its built files.
 */
async function appClaimOn(name: string, root: string): Promise<string | undefined> {
  try {
    return (await appCommand(name, root))?.file;
  } catch {
    // The app's own commands report the failure; help lists it as a problem.
    return builtAppCommand(name, root);
  }
}

/**
 * Locate command `name` among the dependencies and the app, or `undefined`
 * when neither declares it. Throws `cli.ambiguous_command` for a name two
 * sources declare, `cli.missing_dependency` for a first-party command whose
 * package the project does not install, and the manifest's own failure
 * (`project.*`) for a name no dependency declares.
 */
export async function locateExternal(
  name: string,
  root: string,
): Promise<ExternalCommand | undefined> {
  const matches = readDependencyCommands(root).commands.filter((command) => command.name === name);
  const [first, second] = matches;
  if (first !== undefined) {
    const other = second === undefined ? await appClaimOn(name, root) : second.packageName;
    if (other === undefined) return { kind: 'dependency', command: first };
    const { CliErrors } = await import('./errors.js');
    throw new CliErrors.Error('ambiguous_command', {
      command: name,
      first: first.packageName,
      second: other,
    });
  }
  const app = COMMAND_NAME_PATTERN.test(name) ? await appCommand(name, root) : undefined;
  if (app !== undefined) {
    return { kind: 'app', file: app.file, relative: builtPathOf(app.file), load: app.load };
  }
  const owner = PACKAGE_COMMANDS.get(name);
  if (owner !== undefined) {
    const { CliErrors } = await import('./errors.js');
    throw new CliErrors.Error('missing_dependency', { command: name, package: owner });
  }
  return undefined;
}
