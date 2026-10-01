/**
 * What the app's `tsc` compiles, read from `tsconfig.json`: the generated
 * manifest is one of its sources, so an `import()` there of a file `tsc` does
 * not emit fails the app's build inside a generated file.
 *
 * Two facts decide it. A JavaScript source is compiled only under `allowJs`
 * (or `checkJs`, which implies it), and an `app/` module belongs to the server
 * program only when the config's own file set holds it: `app/` is shared by
 * the server and the browser, so the manifest lists what the program already
 * compiles and never pulls a browser module into it. Only these settings are
 * read, through `extends`; a config `tsc` itself refuses is left for `tsc` to
 * report.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import type { BuildToolkit } from 'jsails/build';

/** The config `tsc -p tsconfig.json` compiles the app with. */
const CONFIG_FILE = 'tsconfig.json';

/** What the app's compiler emits. */
export interface AppCompiler {
  /** Whether it compiles JavaScript sources. */
  readonly javascript: boolean;
  /** Whether the config's file set holds the project file at this posix path. */
  readonly includes: (path: string) => boolean;
}

/** The settings of one config, its `extends` applied; patterns are absolute. */
interface CompilerSettings {
  readonly allowJs?: boolean;
  readonly checkJs?: boolean;
  readonly files?: readonly string[];
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
}

/** Directories a wildcard never reaches, whatever the config says. */
const NEVER_INCLUDED = /(?:^|\/)(?:node_modules|bower_components|jspm_packages)(?:\/|$)/;

/** The text of a JSON string literal, to step over it. */
const STRING = String.raw`"(?:\\.|[^"\\])*"`;
const COMMENT = new RegExp(String.raw`(${STRING})|\/\/[^\n\r]*|\/\*[\s\S]*?\*\/`, 'g');
const TRAILING_COMMA = new RegExp(String.raw`(${STRING})|,(?=\s*[}\]])`, 'g');

/** Parse a config: JSON with comments and trailing commas. */
function parseConfig(text: string): Readonly<Record<string, unknown>> {
  const json = text
    .replace(/^\uFEFF/, '')
    .replace(COMMENT, (_, string: string | undefined) => string ?? ' ')
    .replace(TRAILING_COMMA, (_, string: string | undefined) => string ?? '');
  const value: unknown = JSON.parse(json);
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function strings(value: unknown): readonly string[] | undefined {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : undefined;
}

/** The config files `specifier` may name from the config in `directory`, most exact first. */
function extendedConfigs(specifier: string, directory: string): readonly string[] {
  if (specifier.startsWith('.') || isAbsolute(specifier)) {
    const path = resolve(directory, specifier);
    return path.endsWith('.json') ? [path] : [`${path}.json`, path];
  }
  const require = createRequire(join(directory, CONFIG_FILE));
  return [specifier, `${specifier}.json`, `${specifier}/${CONFIG_FILE}`].flatMap((candidate) => {
    try {
      return [require.resolve(candidate)];
    } catch {
      // Not this spelling; `tsc` reports a config no spelling names.
      return [];
    }
  });
}

/** Read the config at `path`; `undefined` when there is none to read. */
function readSettings(
  path: string,
  rootDir: string,
  seen: ReadonlySet<string>,
): CompilerSettings | undefined {
  if (seen.has(path)) return undefined;
  let config: Readonly<Record<string, unknown>>;
  try {
    config = parseConfig(readFileSync(path, 'utf8'));
  } catch {
    // Missing or malformed: `tsc` reports it.
    return undefined;
  }
  const directory = dirname(path);
  let inherited: CompilerSettings = {};
  const parents = typeof config['extends'] === 'string' ? [config['extends']] : config['extends'];
  for (const parent of strings(parents) ?? []) {
    for (const candidate of extendedConfigs(parent, directory)) {
      const settings = readSettings(candidate, rootDir, new Set([...seen, path]));
      if (settings === undefined) continue;
      inherited = { ...inherited, ...settings };
      break;
    }
  }
  const options = (config['compilerOptions'] ?? {}) as Readonly<Record<string, unknown>>;
  const patterns = (key: string): readonly string[] | undefined =>
    strings(config[key])?.map((pattern) =>
      resolve(
        directory,
        pattern.replace('${configDir}', () => rootDir),
      ),
    );
  const own: Record<keyof CompilerSettings, unknown> = {
    allowJs: options['allowJs'],
    checkJs: options['checkJs'],
    files: patterns('files'),
    include: patterns('include'),
    exclude: patterns('exclude'),
  };
  return {
    ...inherited,
    ...(Object.fromEntries(
      Object.entries(own).filter(([, value]) => value !== undefined),
    ) as CompilerSettings),
  };
}

/**
 * A config pattern (a posix path relative to the project) as a regular
 * expression: `*` and `?` within one segment, `**` across segments, and a last
 * segment with neither an extension nor a wildcard is a directory.
 */
function patternExpression(pattern: string): RegExp {
  const segments = pattern === '' ? [] : pattern.split('/');
  if (!/[.*?]/.test(segments.at(-1) ?? '')) segments.push('**', '*');
  const source = segments
    .map((segment, index) => {
      const last = index === segments.length - 1;
      if (segment === '**') return last ? '.*' : '(?:[^/]+/)*';
      const text = segment
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]');
      return last ? text : `${text}/`;
    })
    .join('');
  return new RegExp(`^${source}$`);
}

/**
 * The compiler of the app at `rootDir`. A project with no `tsconfig.json` is
 * compiled by something else, which is taken to compile every source.
 */
export function readAppCompiler(toolkit: BuildToolkit, rootDir: string): AppCompiler {
  const root = resolve(rootDir);
  const path = join(root, CONFIG_FILE);
  const settings = readSettings(path, root, new Set());
  if (settings === undefined) return Object.freeze({ javascript: true, includes: () => true });
  const relativePattern = (pattern: string): string => toolkit.toPosixId(relative(root, pattern));
  const files = new Set((settings.files ?? []).map(relativePattern));
  const include = (settings.include ?? (settings.files === undefined ? [root] : []))
    .map(relativePattern)
    .map(patternExpression);
  // An excluded directory excludes what is below it.
  const exclude = (settings.exclude ?? [])
    .map(relativePattern)
    .flatMap((pattern) => [patternExpression(pattern), patternExpression(`${pattern}/**/*`)]);
  return Object.freeze({
    javascript: (settings.allowJs ?? settings.checkJs) === true,
    includes: (candidate: string) =>
      files.has(candidate) ||
      (!NEVER_INCLUDED.test(candidate) &&
        include.some((expression) => expression.test(candidate)) &&
        !exclude.some((expression) => expression.test(candidate))),
  });
}
