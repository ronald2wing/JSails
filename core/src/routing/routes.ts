/**
 * The route law: how the files of `pages/` and `api/` map to route patterns.
 *
 * Mapping is lexical and pure. The build's project index lists the files of
 * both directories once, {@link analyzeRoutes} maps them and reports every
 * problem (a malformed segment names its file, a duplicate names both), and
 * the runtime builds the same manifest from the build manifest's entries with
 * {@link buildRouteManifest}. Nothing here reads a directory or imports a
 * module: each entry carries the loader the build manifest gave it. Ordering
 * is deterministic (static segments before parameter segments) and an
 * ambiguous parameterized route space is rejected instead of silently
 * resolved to one arbitrary winner.
 *
 * Trailing catch-all segments (`[...name]`) are accepted and map to Hono's
 * `*name` syntax so multi-segment URLs (e.g. `/docs/api/auth`) are served by
 * a single page and the full tail is available as one decoded param.
 * Output-path mapping is lexical only; callers remain responsible for symlink
 * containment.
 *
 * Three basenames under `pages/` are conventions, never routes: `layout`
 * (wraps every page below it), `error` (the nearest-ancestor error boundary),
 * and `not-found` (the page rendered for an unmatched URL under its directory,
 * listed in {@link RouteManifest.notFound}). Nor is a server module
 * (`x.server.ts`) under either directory, or a member of a `.jsails`
 * component folder seen beside its template (`routing/component-parts.ts`).
 */

import { extname, join, resolve } from 'node:path';

import { assertPathInside } from '../support/path-containment.server.js';
import { isSfcComponentPart, sfcFolderMember } from './component-parts.js';

import { compareStrings } from '../support/compare-strings.js';
import { JsailsError } from '../errors/jsails-error.js';

/** Stable codes carried by a {@link RouteManifestError}. */
export type RouteManifestErrorCode =
  'duplicate_route' | 'invalid_segment' | 'invalid_params' | 'unsafe_route';

/** Raised when route discovery, substitution, or output mapping fails. */
export class RouteManifestError extends JsailsError {
  /** The project-relative source ids the problem involves; empty when none applies. */
  readonly files: readonly string[];

  constructor(
    readonly code: RouteManifestErrorCode,
    message: string,
    options?: { readonly cause?: unknown; readonly files?: readonly string[] },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.files = Object.freeze([...(options?.files ?? [])]);
  }
}

/** A single page or API route. */
export interface RouteManifestEntry extends RouteModuleRef {
  readonly kind: 'page' | 'api';
  readonly route: string;
  readonly dynamic: boolean;
  readonly catchAll: boolean;
  /** True when the catch-all is optional (`[[...slug]]`) and may match the base path. */
  readonly optionalCatchAll?: boolean;
  readonly params: readonly string[];
  /**
   * Layout modules from the root pages directory down to the page's own
   * directory, outermost first. API entries always carry an empty array.
   * Optional for callers that construct entries directly; always set by
   * {@link buildRouteManifest}.
   */
  readonly layouts?: readonly RouteModuleRef[];
  /**
   * The nearest-ancestor `error` boundary module (the page's own directory
   * first, then outward to the pages root). Absent means no boundary — a
   * thrown page/layout/load error becomes the sanitized 500.
   */
  readonly errorBoundary?: RouteModuleRef;
}

/**
 * A `not-found` page module under `pages/` and the URL scope it answers for. The scope is
 * the pattern of the module's directory (route groups contribute no segment),
 * so `pages/docs/not-found.js` answers unmatched URLs under `/docs` and the
 * root module answers everything else.
 */
export interface NotFoundManifestEntry extends RouteModuleRef {
  /** Directory pattern, e.g. `/`, `/docs`, or `/teams/:team`. */
  readonly scope: string;
  /** Layout modules from the pages root down to the module's directory. */
  readonly layouts: readonly RouteModuleRef[];
  /** Nearest-ancestor error boundary of the module's directory. */
  readonly errorBoundary?: RouteModuleRef;
}

/** The full route set plus a route-string lookup. */
export interface RouteManifest {
  readonly entries: readonly RouteManifestEntry[];
  readonly byRoute: ReadonlyMap<string, RouteManifestEntry>;
  /**
   * The `not-found` pages, most specific scope first: deeper scopes
   * before shallower ones, and a static segment before a parameter at the
   * same depth. Absent or empty means the app has none.
   */
  readonly notFound?: readonly NotFoundManifestEntry[];
}

/**
 * One project module a route entry points at: its source id and its loader.
 *
 * @public
 */
export interface RouteModuleRef {
  /** The project-relative posix source id, e.g. `pages/blog/[slug].tsx`. */
  readonly file: string;
  /** Import the compiled module. The build manifest supplies it. */
  readonly load: () => Promise<unknown>;
}

/**
 * One file of a route directory, as the build manifest lists it.
 *
 * @public
 */
export interface RouteSource {
  /** The posix path below its directory (`pages/` or `api/`), e.g. `blog/[slug].tsx`. */
  readonly path: string;
  readonly module: RouteModuleRef;
}

/**
 * The files of the two route directories.
 *
 * @public
 */
export interface RouteSources {
  readonly pages?: readonly RouteSource[];
  readonly api?: readonly RouteSource[];
}

/**
 * One problem {@link analyzeRoutes} found, naming every file involved.
 *
 * @public
 */
export interface RouteProblem {
  readonly code: RouteManifestErrorCode;
  readonly message: string;
  /** The source ids involved: one, or both sides of a duplicate. */
  readonly files: readonly string[];
}

/**
 * The route manifest of a file set and every problem in it.
 *
 * @public
 */
export interface RouteAnalysis {
  /** The routes that mapped cleanly; a problem's routes are left out. */
  readonly manifest: RouteManifest;
  readonly problems: readonly RouteProblem[];
}

type RoutePart =
  | { readonly type: 'static'; readonly value: string }
  | { readonly type: 'param'; readonly name: string }
  | { readonly type: 'catchAll'; readonly name: string; readonly optional: boolean };

interface BuiltRoute {
  readonly entry: RouteManifestEntry;
  /**
   * The duplicate keys of every URL shape the route answers: its pattern,
   * and for an optional catch-all also its base path.
   */
  readonly dupKeys: readonly string[];
  readonly sortKey: string;
}

/** The URL prefix every API route is mounted under. */
const API_PREFIX = 'api';

const PARAM_PATTERN = /^\[([A-Za-z0-9_]+)\]$/;
const CATCH_ALL_PATTERN = /^\[\.\.\.([A-Za-z0-9_]*)\]$/;
const OPTIONAL_CATCH_ALL_PATTERN = /^\[\[\.\.\.([A-Za-z0-9_]*)\]\]$/;
const MALFORMED_PERCENT = /%(?![0-9A-Fa-f]{2})/;
/**
 * Static segments must round-trip through a URL path: Unicode letters, digits,
 * and combining marks survive percent-encoding/decoding, as do `_` and `-`.
 * Anything else (`%`, `#`, `?`, `\`, whitespace, dots, punctuation) is either
 * unreachable once the manifest is parsed as a URL or unsafe on disk.
 */
const SAFE_STATIC_SEGMENT = /^[\p{L}\p{N}\p{M}_-]+$/u;

/**
 * A directory whose name matches this pattern is a route group. It contributes
 * no URL segment but does contribute a layout scope. Groups are pages-only;
 * in `api/` the parens are not in {@link SAFE_STATIC_SEGMENT} and the segment
 * fails the existing literal check.
 */
const GROUP_PATTERN = /^\([A-Za-z0-9_-]+\)$/;

/** The end of a server module's base name (`x.server.ts`): server code, never a route. */
const SERVER_MODULE_SUFFIX = '.server';

/** The base name of a layout module (extension stripped for matching). */
const LAYOUT_BASENAME = 'layout';
/** The base name of a per-route error boundary module. */
const ERROR_BASENAME = 'error';
/** The base name of a not-found page module (pages only). */
const NOT_FOUND_BASENAME = 'not-found';

/**
 * Map the files of `pages/` and `api/` to the route manifest, collecting
 * every problem instead of stopping at the first: a malformed segment names
 * its file, a duplicate names both. The build reports them all; the runtime
 * uses {@link buildRouteManifest}, which refuses any. Pure: nothing is read
 * or imported.
 *
 * @public
 */
export function analyzeRoutes(sources: RouteSources): RouteAnalysis {
  const specs: ReadonlyArray<{
    kind: 'page' | 'api';
    sources: readonly RouteSource[];
    prefix: readonly string[];
  }> = [
    { kind: 'page', sources: sources.pages ?? [], prefix: [] },
    { kind: 'api', sources: sources.api ?? [], prefix: [API_PREFIX] },
  ];

  const problems: RouteProblem[] = [];
  const discovered: BuiltRoute[] = [];
  const routesByDupKey = new Map<string, BuiltRoute>();
  const notFound: BuiltNotFound[] = [];

  for (const spec of specs) {
    const collected = collectRouteFiles(spec.sources, spec.kind === 'page', problems);
    for (const [dirKey, module] of collected.notFoundByDir) {
      const built = attempt(problems, [module.file], () =>
        buildNotFound(dirKey, module, collected),
      );
      if (built !== undefined) notFound.push(built);
    }
    for (const source of collected.files) {
      const built = attempt(problems, [source.module.file], () =>
        buildRoute({
          kind: spec.kind,
          prefix: spec.prefix,
          source,
          layoutsByDir: collected.layoutsByDir,
          errorsByDir: collected.errorsByDir,
        }),
      );
      if (built === undefined) continue;
      const clash = built.dupKeys
        .map((dupKey) => routesByDupKey.get(dupKey))
        .find((existing) => existing !== undefined);
      if (clash !== undefined) {
        problems.push({
          code: 'duplicate_route',
          message: `duplicate route "${built.entry.route}" from "${built.entry.file}" conflicts with "${clash.entry.route}" from "${clash.entry.file}"`,
          files: [clash.entry.file, built.entry.file],
        });
        continue;
      }
      for (const dupKey of built.dupKeys) routesByDupKey.set(dupKey, built);
      discovered.push(built);
    }
  }

  discovered.sort(
    (a, b) => compareStrings(a.sortKey, b.sortKey) || compareStrings(a.entry.route, b.entry.route),
  );

  const entries = discovered.map((item) => item.entry);
  const byRoute = new Map(entries.map((entry) => [entry.route, entry] as const));
  return {
    manifest: { entries, byRoute, notFound: orderNotFound(notFound, problems) },
    problems,
  };
}

/**
 * Map the files of `pages/` and `api/` to the route manifest the server and
 * the static export consume.
 *
 * @throws {@link RouteManifestError} for the first problem {@link analyzeRoutes} finds.
 *
 * @public
 */
export function buildRouteManifest(sources: RouteSources): RouteManifest {
  const { manifest, problems } = analyzeRoutes(sources);
  const first = problems[0];
  if (first !== undefined) {
    throw new RouteManifestError(first.code, first.message, { files: first.files });
  }
  return manifest;
}

/** Run `build`, recording a thrown {@link RouteManifestError} as a problem of `files`. */
function attempt<T>(
  problems: RouteProblem[],
  files: readonly string[],
  build: () => T,
): T | undefined {
  try {
    return build();
  } catch (error) {
    if (!(error instanceof RouteManifestError)) throw error;
    problems.push({ code: error.code, message: error.message, files });
    return undefined;
  }
}

/** The route files of one directory and its per-directory convention modules. */
interface CollectedFiles {
  /** Page or API route files, excluding the convention modules. */
  files: RouteSource[];
  /** Directory key (posix, `''` for the root) -> layout module. */
  layoutsByDir: Map<string, RouteModuleRef>;
  /** Directory key -> error-boundary module. */
  errorsByDir: Map<string, RouteModuleRef>;
  /** Directory key -> not-found page module (pages only). */
  notFoundByDir: Map<string, RouteModuleRef>;
}

/**
 * Sort one directory's files into routes and per-directory convention
 * modules. `not-found` is a convention only in `pages/`; under `api/` it
 * stays a route. A server module (`x.server.ts`) is server code a route
 * imports and never a route; a member of a `.jsails` component folder (its
 * `x.ts`) is the component's, never a route of its own, and the folder's
 * template (`x/x.jsails`) is the route `x.jsails` would be.
 */
function collectRouteFiles(
  sources: readonly RouteSource[],
  collectNotFound: boolean,
  problems: RouteProblem[],
): CollectedFiles {
  const files: RouteSource[] = [];
  const layoutsByDir = new Map<string, RouteModuleRef>();
  const errorsByDir = new Map<string, RouteModuleRef>();
  const notFoundByDir = new Map<string, RouteModuleRef>();
  const sorted = [...sources].sort((a, b) => compareStrings(a.path, b.path));
  const names = new Set(sorted.map((source) => source.path));

  for (const listed of sorted) {
    if (isSfcComponentPart(listed.path, (path) => names.has(path))) continue;
    const member = sfcFolderMember(listed.path);
    const source =
      member?.role === 'template' ? { path: member.component, module: listed.module } : listed;
    const slash = source.path.lastIndexOf('/');
    const dirKey = slash === -1 ? '' : source.path.slice(0, slash);
    const fileName = source.path.slice(slash + 1);
    const nameWithoutExt = fileName.slice(0, fileName.length - extname(fileName).length);
    if (nameWithoutExt.endsWith(SERVER_MODULE_SUFFIX)) continue;

    const conventional =
      nameWithoutExt === LAYOUT_BASENAME
        ? layoutsByDir
        : nameWithoutExt === ERROR_BASENAME
          ? errorsByDir
          : collectNotFound && nameWithoutExt === NOT_FOUND_BASENAME
            ? notFoundByDir
            : undefined;
    if (conventional === undefined) {
      files.push(source);
      continue;
    }
    const existing = conventional.get(dirKey);
    if (existing !== undefined) {
      problems.push({
        code: 'duplicate_route',
        message: `directory "${dirKey === '' ? '.' : dirKey}" has more than one ${nameWithoutExt} module: "${existing.file}" and "${source.module.file}"`,
        files: [existing.file, source.module.file],
      });
      continue;
    }
    conventional.set(dirKey, source.module);
  }
  return { files, layoutsByDir, errorsByDir, notFoundByDir };
}

/** Map one route file to its route pattern and ordering keys. */
interface BuildRouteOptions {
  readonly kind: 'page' | 'api';
  /** Route segments prepended to every route in this directory (e.g. `['api']`). */
  readonly prefix: readonly string[];
  readonly source: RouteSource;
  readonly layoutsByDir: ReadonlyMap<string, RouteModuleRef>;
  readonly errorsByDir: ReadonlyMap<string, RouteModuleRef>;
}

function buildRoute(options: BuildRouteOptions): BuiltRoute {
  const { kind, prefix, source, layoutsByDir, errorsByDir } = options;
  const relative = source.module.file;
  const rawSegments = source.path.split('/');
  const fileName = rawSegments[rawSegments.length - 1]!;
  const base = fileName.slice(0, fileName.length - extname(fileName).length);
  const segments = [...prefix, ...rawSegments.slice(0, -1), base];

  // Route groups contribute no URL segment for pages; for API the parens
  // fail the SAFE_STATIC_SEGMENT check later in classifySegment.
  const routeSegments = kind === 'page' ? segments.filter((s) => !GROUP_PATTERN.test(s)) : segments;

  const parts: RoutePart[] = [];
  for (let index = 0; index < routeSegments.length; index++) {
    const segment = routeSegments[index]!;
    if (index === routeSegments.length - 1 && segment === 'index') continue;
    parts.push(
      classifySegment(segment, relative, index === routeSegments.length - 1 ? 'last' : 'inner'),
    );
  }

  const catchAll = parts.some((p) => p.type === 'catchAll');
  // Defensive: more than one catch-all is impossible because the final-segment
  // rule rejects a non-last `[...]`, and there is exactly one last segment.
  // Still assert so a future refactor that relaxes the rule cannot silently
  // produce two catch-all parts.
  if (parts.filter((p) => p.type === 'catchAll').length > 1) {
    throw new RouteManifestError(
      'invalid_segment',
      `route "${routeString(parts)}" has multiple catch-all segments (${relative})`,
    );
  }

  const params: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (part.type !== 'param' && part.type !== 'catchAll') continue;
    const name = part.name;
    if (seen.has(name)) {
      throw new RouteManifestError(
        'invalid_segment',
        `route "${routeString(parts)}" repeats parameter ":${name}" (${relative})`,
      );
    }
    seen.add(name);
    params.push(name);
  }

  // Build the ancestor layout chain: root pages dir first, then each
  // ancestor directory in order down to the page's parent directory.
  // The chain includes groups — they contribute layout scope even though
  // they contribute no URL segment.
  const ancestorLayouts: RouteModuleRef[] = [];
  if (kind === 'page') {
    const rootLayout = layoutsByDir.get('');
    if (rootLayout) ancestorLayouts.push(rootLayout);

    let ancestorKey = '';
    for (const seg of rawSegments.slice(0, -1)) {
      ancestorKey = ancestorKey === '' ? seg : `${ancestorKey}/${seg}`;
      const layoutFile = layoutsByDir.get(ancestorKey);
      if (layoutFile) ancestorLayouts.push(layoutFile);
    }
  }

  // Nearest-ancestor error boundary: the page's own
  // directory first, then walk OUT to the pages root. The closest one wins.
  const ancestorDirs: string[] = [];
  let dirKey = '';
  for (const seg of rawSegments.slice(0, -1)) {
    dirKey = dirKey === '' ? seg : `${dirKey}/${seg}`;
    ancestorDirs.push(dirKey);
  }
  const errorBoundary =
    kind === 'page' ? nearestErrorBoundary(errorsByDir, ancestorDirs) : undefined;

  const entry: RouteManifestEntry = {
    kind,
    route: routeString(parts),
    file: source.module.file,
    load: source.module.load,
    dynamic: params.length > 0,
    catchAll,
    optionalCatchAll: parts.some((part) => part.type === 'catchAll' && part.optional),
    params,
    layouts: ancestorLayouts,
    ...(errorBoundary !== undefined ? { errorBoundary } : {}),
  };

  // Treat catch-all parts like params for duplicate detection: two
  // `[...slug]` files at the same path shadow each other. An optional
  // catch-all also answers its base path, so an `index` (or a file named
  // like the directory) beside it claims the same URL.
  const dupKey = (keyed: readonly RoutePart[]): string =>
    keyed.map((part) => (part.type === 'static' ? `s:${part.value}` : 'p:')).join('\u0000');
  return {
    entry,
    dupKeys: entry.optionalCatchAll ? [dupKey(parts), dupKey(parts.slice(0, -1))] : [dupKey(parts)],
    // Sort catch-all segments LAST — after static and after named params.
    sortKey: parts
      .map((part) => {
        if (part.type === 'static') return `0${part.value}`;
        if (part.type === 'param') return `1${part.name}`;
        return `2${part.name}`;
      })
      .join('\u0000'),
  };
}

/** A discovered not-found page plus its ordering and duplicate keys. */
interface BuiltNotFound {
  readonly entry: NotFoundManifestEntry;
  readonly depth: number;
  readonly dupKey: string;
  readonly sortKey: string;
}

/**
 * Map a not-found module's directory to its scope. Its segments are validated
 * like a route's inner segments, so a catch-all directory is rejected.
 */
function buildNotFound(
  dirKey: string,
  module: RouteModuleRef,
  collected: CollectedFiles,
): BuiltNotFound {
  const dirSegments = dirKey === '' ? [] : dirKey.split('/');
  const relative = module.file;
  const parts = dirSegments
    .filter((segment) => !GROUP_PATTERN.test(segment))
    .map((segment) => classifySegment(segment, relative, 'inner'));

  const layouts: RouteModuleRef[] = [];
  const ancestorDirs: string[] = [];
  const rootLayout = collected.layoutsByDir.get('');
  if (rootLayout !== undefined) layouts.push(rootLayout);
  let key = '';
  for (const segment of dirSegments) {
    key = key === '' ? segment : `${key}/${segment}`;
    ancestorDirs.push(key);
    const layout = collected.layoutsByDir.get(key);
    if (layout !== undefined) layouts.push(layout);
  }
  const errorBoundary = nearestErrorBoundary(collected.errorsByDir, ancestorDirs);

  return {
    entry: {
      scope: routeString(parts),
      file: module.file,
      load: module.load,
      layouts,
      ...(errorBoundary !== undefined ? { errorBoundary } : {}),
    },
    depth: parts.length,
    dupKey: parts.map((part) => (part.type === 'static' ? `s:${part.value}` : 'p:')).join('\u0000'),
    sortKey: parts.map((part) => (part.type === 'static' ? `0${part.value}` : '1')).join('\u0000'),
  };
}

/**
 * Reject two not-found modules answering the same scope (a route group beside
 * its parent, or two parameter names at one position) and order the rest most
 * specific first, so the first matching scope is the nearest one.
 */
function orderNotFound(
  built: readonly BuiltNotFound[],
  problems: RouteProblem[],
): readonly NotFoundManifestEntry[] {
  const byDupKey = new Map<string, NotFoundManifestEntry>();
  const kept: BuiltNotFound[] = [];
  for (const item of built) {
    const existing = byDupKey.get(item.dupKey);
    if (existing !== undefined) {
      problems.push({
        code: 'duplicate_route',
        message: `not-found scope "${item.entry.scope}" from "${item.entry.file}" conflicts with "${existing.scope}" from "${existing.file}"`,
        files: [existing.file, item.entry.file],
      });
      continue;
    }
    byDupKey.set(item.dupKey, item.entry);
    kept.push(item);
  }
  return kept
    .sort((a, b) => b.depth - a.depth || compareStrings(a.sortKey, b.sortKey))
    .map((item) => item.entry);
}

/** Classify a path segment, rejecting malformed and non-final catch-all segments. */
function classifySegment(segment: string, relative: string, position: 'last' | 'inner'): RoutePart {
  const isLast = position === 'last';
  const optionalCatchAll = OPTIONAL_CATCH_ALL_PATTERN.exec(segment);
  if (optionalCatchAll) {
    if (!isLast) {
      throw new RouteManifestError(
        'invalid_segment',
        `catch-all route segments must be the final segment: "${segment}" (${relative})`,
      );
    }
    const name = optionalCatchAll[1]!;
    if (name.length === 0) {
      throw new RouteManifestError(
        'invalid_segment',
        `catch-all segment name must not be empty (${relative})`,
      );
    }
    return { type: 'catchAll', name, optional: true };
  }
  const catchAll = CATCH_ALL_PATTERN.exec(segment);
  if (catchAll) {
    // Catch-all segments must be the final segment; a catch-all followed by
    // any additional segment (including index) is rejected.
    if (!isLast) {
      throw new RouteManifestError(
        'invalid_segment',
        `catch-all route segments must be the final segment: "${segment}" (${relative})`,
      );
    }
    const name = catchAll[1]!;
    // An empty catch-all name (`[...]`) is ambiguous and rejected at discovery
    // time rather than producing a route that can never be substituted.
    if (name.length === 0) {
      throw new RouteManifestError(
        'invalid_segment',
        `catch-all segment name must not be empty (${relative})`,
      );
    }
    return { type: 'catchAll', name, optional: false };
  }
  const param = PARAM_PATTERN.exec(segment);
  if (param) return { type: 'param', name: param[1]! };
  if (segment.includes('[') || segment.includes(']')) {
    throw new RouteManifestError(
      'invalid_segment',
      `malformed route segment "${segment}" (${relative})`,
    );
  }
  if (segment.includes(':')) {
    throw new RouteManifestError(
      'invalid_segment',
      `route segment "${segment}" uses the reserved ":" parameter marker (${relative})`,
    );
  }
  assertSafeStaticSegment(segment, relative);
  return { type: 'static', value: segment };
}

/**
 * Enforce the literal static-segment contract. A filename that contains `#`,
 * `?`, `%`, `\`, NUL, or whitespace produces a route the HTTP layer cannot
 * recover, and a segment outside the URL-safe set cannot map to a disk path.
 */
function assertSafeStaticSegment(segment: string, relative: string): void {
  if (segment.includes('\0')) {
    throw new RouteManifestError(
      'invalid_segment',
      `route segment "${segment}" contains a NUL byte (${relative})`,
    );
  }
  if (segment.includes('\\')) {
    throw new RouteManifestError(
      'invalid_segment',
      `route segment "${segment}" contains a backslash (${relative})`,
    );
  }
  if (segment.includes('%')) {
    throw new RouteManifestError(
      'invalid_segment',
      `route segment "${segment}" contains a percent escape (${relative})`,
    );
  }
  if (segment.includes('?')) {
    throw new RouteManifestError(
      'invalid_segment',
      `route segment "${segment}" contains a query marker (${relative})`,
    );
  }
  if (segment.includes('#')) {
    throw new RouteManifestError(
      'invalid_segment',
      `route segment "${segment}" contains a fragment marker (${relative})`,
    );
  }
  if (/\s/.test(segment)) {
    throw new RouteManifestError(
      'invalid_segment',
      `route segment "${segment}" contains whitespace (${relative})`,
    );
  }
  if (!SAFE_STATIC_SEGMENT.test(segment)) {
    throw new RouteManifestError(
      'invalid_segment',
      `route segment "${segment}" contains characters outside the safe literal set (${relative})`,
    );
  }
}

/**
 * Resolve a route's error-boundary module: the page's own
 * directory first, then each ancestor directory outward to the pages root.
 * Returns the nearest declared module, or `undefined`.
 */
function nearestErrorBoundary(
  byDir: ReadonlyMap<string, RouteModuleRef>,
  ancestorDirs: readonly string[],
): RouteModuleRef | undefined {
  for (let i = ancestorDirs.length - 1; i >= 0; i--) {
    const found = byDir.get(ancestorDirs[i]!);
    if (found !== undefined) return found;
  }
  return byDir.get('');
}

/** Render parsed route parts back into a `/foo/:id` or `/docs/*slug` pattern. */
function routeString(parts: readonly RoutePart[]): string {
  if (parts.length === 0) return '/';
  return (
    '/' +
    parts
      .map((part) => {
        if (part.type === 'param') return `:${part.name}`;
        if (part.type === 'catchAll') return `*${part.name}`;
        return part.value;
      })
      .join('/')
  );
}

/**
 * Translate a JSails manifest route into the Hono runtime path(s) to register.
 *
 * Hono's router does not support the `*slug` tail-wildcard syntax JSails uses in
 * the manifest: a named multi-segment tail is `:slug{.+}`. An **optional**
 * catch-all (`[[...slug]]`) has no single Hono pattern (the tail is
 * zero-or-more segments), so it registers **two** paths — the base (no tail) and
 * `:slug{.+}` (tail present) — both pointing at the same handler.
 *
 * Returns one Hono path (required catch-all, or any non-catch-all route) or two
 * (optional catch-all). The returned paths carry the same param names, so a
 * handler reading `c.req.param('slug')` sees the tail (or `undefined` for the
 * base path of an optional catch-all).
 */
export function routeToHonoPaths(entry: RouteManifestEntry): readonly string[] {
  if (!entry.catchAll) return [entry.route];
  const segments = entry.route.slice(1).split('/');
  const last = segments[segments.length - 1];
  if (last === undefined || !last.startsWith('*')) return [entry.route];
  const paramName = last.slice(1);
  const base = segments.slice(0, -1);
  const required = `/${[...base, `:${paramName}{.+}`].join('/')}`;
  if (entry.optionalCatchAll) {
    const basePath = base.length === 0 ? '/' : `/${base.join('/')}`;
    return [required, basePath];
  }
  return [required];
}

/**
 * The locale-prefixed Hono paths for a route, given the configured locales.
 *
 * Locale-prefixed routing (`i18n.locales`) registers each route under
 * `/{locale}/<route>` for every locale except the default (whose URLs stay
 * bare). The prefix is a literal path segment, so a page/API handler reading
 * `c.req.param()` sees the same params as the bare route; the i18n middleware
 * reads the leading segment and sets the ambient locale.
 *
 * Returns an empty list when `locales` is empty/absent (prefix routing off).
 */
export function localePrefixPaths(
  entry: RouteManifestEntry,
  locales: readonly string[],
  defaultLocale: string | undefined,
): readonly string[] {
  if (locales.length === 0) return [];
  const bare = entry.route === '/' ? '' : entry.route;
  return locales.filter((locale) => locale !== defaultLocale).map((locale) => `/${locale}${bare}`);
}

/**
 * Map a concrete route pattern to its contained `index.html` output path.
 *
 * Route strings are URL-encoded, so each segment is decoded exactly once before
 * it becomes a filesystem name: `/blog/caf%C3%A9` maps to directory `café`, not
 * the literal `caf%C3%A9`. The decoded value is then re-validated because a
 * single decode can reintroduce a separator (`%2F`, `%5C`), a dot segment, a
 * control/query/fragment character, or a remaining percent escape from a
 * double-encoded input. Traversal, dot-prefixed (hidden) segments, NUL, query,
 * and fragment inputs are rejected, as are unresolved `:param` segments and
 * malformed percent escapes.
 * Callers must still guard against symlinks inside `outDir`.
 */
export function routeToOutputPath(outDir: string, route: string): string {
  if (typeof route !== 'string' || !route.startsWith('/')) {
    throw new RouteManifestError(
      'unsafe_route',
      `route must be an absolute path: ${JSON.stringify(route)}`,
    );
  }
  assertSafeRoute(route, 'route');

  const body = route.slice(1);
  const rawSegments = body === '' ? [] : body.split('/');
  const segments: string[] = [];
  for (const raw of rawSegments) {
    if (raw === '') {
      throw new RouteManifestError(
        'unsafe_route',
        `route "${route}" contains an unsafe segment ""`,
      );
    }
    const segment = decodeRouteSegment(raw, route);
    // Any leading dot is refused, not just `.`/`..`: a decoded `.hidden`
    // segment would map to a hidden directory, which the public-asset policy
    // skips and users never expect a page to shadow.
    if (segment.startsWith('.')) {
      throw new RouteManifestError(
        'unsafe_route',
        `route "${route}" contains an unsafe segment "${segment}"`,
      );
    }
    if (segment.includes(':')) {
      throw new RouteManifestError(
        'unsafe_route',
        `route "${route}" contains an unresolved parameter segment "${segment}"`,
      );
    }
    segments.push(segment);
  }

  const base = resolve(outDir);
  const target = resolve(outDir, ...segments, 'index.html');
  assertPathInside(
    base,
    target,
    () =>
      new RouteManifestError(
        'unsafe_route',
        `route "${route}" escapes output directory "${outDir}"`,
      ),
  );
  return join(outDir, ...segments, 'index.html');
}

/**
 * Decode one URL path segment exactly once and reject a decoded value that
 * would escape its segment or smuggle a second encoding layer.
 */
function decodeRouteSegment(raw: string, route: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new RouteManifestError(
      'unsafe_route',
      `route "${route}" contains a malformed percent escape`,
    );
  }
  if (decoded.includes('/') || decoded.includes('\\')) {
    throw new RouteManifestError(
      'unsafe_route',
      `route "${route}" segment "${raw}" decodes to a path separator`,
    );
  }
  if (decoded.includes('\0')) {
    throw new RouteManifestError(
      'unsafe_route',
      `route "${route}" segment "${raw}" decodes to a NUL byte`,
    );
  }
  if (decoded.includes('?')) {
    throw new RouteManifestError(
      'unsafe_route',
      `route "${route}" segment "${raw}" decodes to a query marker`,
    );
  }
  if (decoded.includes('#')) {
    throw new RouteManifestError(
      'unsafe_route',
      `route "${route}" segment "${raw}" decodes to a fragment marker`,
    );
  }
  if (decoded.includes('%')) {
    throw new RouteManifestError(
      'unsafe_route',
      `route "${route}" segment "${raw}" decodes to a remaining percent escape`,
    );
  }
  return decoded;
}

/**
 * Substitute concrete parameter values into a manifest route, returning an
 * encoded route. Every declared parameter must be supplied exactly once;
 * values are percent-encoded and may not resolve to a dot-prefixed (hidden)
 * path segment.
 */
export function substituteRouteParams(
  entry: RouteManifestEntry,
  params: Record<string, string>,
): string {
  if (params === null || typeof params !== 'object') {
    throw new RouteManifestError('invalid_params', 'route parameters must be an object');
  }

  const expected = entry.params;
  for (const name of expected) {
    if (!Object.hasOwn(params, name)) {
      throw new RouteManifestError(
        'invalid_params',
        `missing route parameter ":${name}" for "${entry.route}"`,
      );
    }
  }
  for (const name of Object.keys(params)) {
    if (!expected.includes(name)) {
      throw new RouteManifestError(
        'invalid_params',
        `unexpected route parameter ":${name}" for "${entry.route}"`,
      );
    }
  }

  const encoded = new Map<string, string>();
  for (const name of expected) {
    const raw = params[name];
    if (typeof raw !== 'string') {
      throw new RouteManifestError(
        'invalid_params',
        `route parameter ":${name}" for "${entry.route}" must be a string`,
      );
    }
    // Catch-all parameters store the raw value — the replacement loop below
    // splits on `/` and encodes each piece individually. Non-catch-all params
    // are fully encoded by encodeParamValue.
    if (entry.catchAll && name === expected[expected.length - 1]) {
      // Run essential safety checks (backslash, NUL, query, fragment, malformed
      // percent) without percent-encoding the separator.
      assertSafeRoute(raw, `route parameter ":${name}"`);
      if (raw.includes('%')) {
        throw new RouteManifestError(
          'invalid_params',
          `route parameter ":${name}" for "${entry.route}" contains a percent escape`,
        );
      }
      encoded.set(name, raw);
    } else {
      encoded.set(name, encodeParamValue(name, raw, entry.route));
    }
  }

  const segments = entry.route.slice(1).split('/');
  const replaced = segments.map((segment) => {
    if (segment.startsWith('*')) {
      // Catch-all parameter: the value is a slash-joined path. Split on `/`,
      // percent-encode EACH piece via the existing single-segment encoder
      // (which already rejects `..`, `.hidden`, `%`, backslash, empty), then
      // re-join with literal `/` separators.
      const name = segment.slice(1);
      const raw = encoded.get(name);
      if (raw === undefined) {
        throw new RouteManifestError(
          'invalid_params',
          `unresolved parameter "*${name}" in route "${entry.route}"`,
        );
      }
      // encoded.get returns the raw value that passed encodeParamValue for a
      // single segment. But for catch-all the raw value may contain `/`
      // separators. We must split on `/`, validate and encode EACH piece, then
      // rejoin. An empty string or piece that fails per-segment validation is
      // rejected value-free.
      if (raw === '') {
        throw new RouteManifestError(
          'invalid_params',
          `catch-all parameter "*${name}" for "${entry.route}" must not be empty`,
        );
      }
      const pieces = raw.split('/');
      for (const piece of pieces) {
        // Per-segment validation — reuse the same encoding logic that rejects
        // `..`, `.hidden`, `%`, backslash, empty, etc.
        encodeParamValue(name, piece, entry.route);
      }
      return pieces.map((piece) => encodeParamValue(name, piece, entry.route)).join('/');
    }
    if (!segment.startsWith(':')) return segment;
    const name = segment.slice(1);
    const value = encoded.get(name);
    if (value === undefined) {
      throw new RouteManifestError(
        'invalid_params',
        `unresolved parameter ":${name}" in route "${entry.route}"`,
      );
    }
    return value;
  });
  return '/' + replaced.join('/');
}

/** Percent-encode one parameter value after validating its raw characters. */
function encodeParamValue(name: string, value: unknown, route: string): string {
  if (typeof value !== 'string') {
    throw new RouteManifestError(
      'invalid_params',
      `route parameter ":${name}" for "${route}" must be a string`,
    );
  }
  assertSafeRoute(value, `route parameter ":${name}"`);
  // Values are percent-encoded below; a raw `%` can only be an attempt to
  // inject a pre-encoded (double-encoded) separator or dot segment.
  if (value.includes('%')) {
    throw new RouteManifestError(
      'invalid_params',
      `route parameter ":${name}" for "${route}" contains a percent escape`,
    );
  }

  let result: string;
  try {
    result = encodeURIComponent(value);
  } catch {
    throw new RouteManifestError(
      'invalid_params',
      `route parameter ":${name}" for "${route}" contains an unencodable character`,
    );
  }
  // A leading dot covers ``, `.`, and `..` as well as `.hidden`-style values
  // that would otherwise publish a hidden path segment.
  if (result === '' || result.startsWith('.')) {
    throw new RouteManifestError(
      'invalid_params',
      `route parameter ":${name}" for "${route}" resolves to an unsafe path segment`,
    );
  }
  return result;
}

/** Reject characters that make a route or parameter unsafe to embed. */
function assertSafeRoute(value: string, label: string): void {
  if (value.includes('\0')) {
    throw new RouteManifestError('unsafe_route', `${label} contains a NUL byte`);
  }
  if (value.includes('\\')) {
    throw new RouteManifestError('unsafe_route', `${label} contains a backslash`);
  }
  if (value.includes('?')) {
    throw new RouteManifestError('unsafe_route', `${label} contains a query string`);
  }
  if (value.includes('#')) {
    throw new RouteManifestError('unsafe_route', `${label} contains a fragment`);
  }
  if (MALFORMED_PERCENT.test(value)) {
    throw new RouteManifestError('unsafe_route', `${label} contains a malformed percent escape`);
  }
}
