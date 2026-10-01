/**
 * The `.jsails` stage of `jsails()` (sfc-plan §3.2–§3.3): what the plugin
 * hands the bundler for a component, loaded only by a build that reaches one,
 * so `jsails()` stays inert until then.
 *
 * A component's module id is its component path (`<root>/pages/about.jsails`,
 * for the folder `pages/about/` too), because that is where its compiled
 * module stands and what its relocated specifiers are relative to; an import
 * of a folder's template names the same module. Loading it lowers its files
 * with the scope pass reading the project's symbol table (an island and a
 * view resolve on the client side, every other kind on the server side), and
 * compiles the shadow for the environment that asked: an island or a view
 * for the browser, anything for the server. One lowering serves both
 * environments, so the browser's first render of an island is the server's.
 *
 * The CSS of every component the server graph compiled is one stylesheet,
 * `virtual:jsails/sfc.css` (`sfcStyleSheet`), which the client entry
 * imports; a component only the browser graph reaches imports its own blocks
 * (`<file>?jsails&type=style&index=N&lang.css`). The `.jsails` islands
 * register themselves through `virtual:jsails/islands`, and the generated
 * client entry `virtual:jsails/client` loads them before the app's own
 * entry. After the server graph is complete, each live tag that a page the
 * static export renders mounts, in the page or a layout above it, is
 * reported at the tag when its component has no static form, since the
 * export would refuse it. The export renders a page with a default export,
 * not marked server-only, whose access is public (`public-route.ts`), and
 * which is literal or lists its paths; of the not-found pages, only the root
 * one, as `404.html`.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import type { SymbolTable } from 'jsails/build';

import { compileSfc, type SfcCompiled } from '../sfc/compile.js';
import type { SfcDiagnostic } from '../sfc/diagnostics.js';
import { sfcFolderMember, sfcKind, toPosixId } from '../sfc/framework.js';
import { sfcFolderPaths, type SfcFolderSources } from '../sfc/layout.js';
import { lineIndex } from '../sfc/line-index.js';
import { lowerSfc, type SfcLowering } from '../sfc/lower.js';
import { symbolTableResolver } from '../sfc/name-resolver.js';
import { parseSfcStyleId, sfcStyleId } from '../sfc/style.js';
import { sfcStyleSheet } from '../sfc/style-sheet.js';
import { declaresPublicRoute } from './public-route.js';

/** The side of the symbol table a component of `kind` resolves its names on. */
const CLIENT_KINDS: ReadonlySet<string> = new Set(['island', 'view']);

/** A relative `.js` specifier and the TypeScript sources it may name. */
const SCRIPT_TWINS: Readonly<Record<string, readonly string[]>> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
};

/** The `pages/` files that are no route of their own. */
const CONVENTION_NAMES: ReadonlySet<string> = new Set(['layout', 'error']);

/** A compiled component: the module, and what the build reports about it. */
export interface SfcModule {
  readonly code: string;
  readonly map: SfcCompiled['map'];
  /** The files it was lowered from, absolute, for the bundler to watch. */
  readonly files: readonly string[];
  /** Its warnings, one line each. */
  readonly warnings: readonly string[];
}

/** A component that did not compile: its errors, one line each. */
export interface SfcFailure {
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

/** The server graph as the stage reads it once it is complete. */
export interface SfcGraph {
  /** The project path of every module the server environment loaded, by its id. */
  readonly modules: ReadonlyMap<string, string>;
  /** The names a module exports. */
  exportsOf(id: string): readonly string[];
}

/** A route file of the index (`ProjectSnapshot.pages`). */
interface PageFile {
  readonly path: string;
  readonly file: string;
}

/** A component read from disk. */
interface ReadComponent {
  readonly source: string | SfcFolderSources;
  /** Each file's text by project path, for positions. */
  readonly texts: ReadonlyMap<string, string>;
}

/** The `.jsails` stage of one build; see the module comment. */
export interface SfcStage {
  /** The module id of the component `id` names from `importer`, or `undefined`. */
  resolve(id: string, importer: string | undefined): string | undefined;
  /** Whether `id` is a component's module id. */
  isComponent(id: string): boolean;
  /** The lowering of each component of `files` (`.jsails` paths, a folder by its template), sorted. */
  lowerAll(files: readonly string[]): readonly SfcLowering[];
  /**
   * Lower `component` with the files `texts` names (by project path) read
   * from it instead of the disk, the rest of the component as the disk holds
   * it; nothing is cached (`jsails lint --fix` tries a fix with it).
   */
  lowerWith(component: string, texts: ReadonlyMap<string, string>): SfcLowering;
  /** Compile the component `id` for `target`. */
  load(id: string, target: 'server' | 'client'): SfcModule | SfcFailure;
  /** The CSS of one style block id, or `undefined` for any other id. */
  styleBlock(id: string): string | undefined;
  /** Whether the server graph compiled a component, so its stylesheet is part of the bundle. */
  hasStyleSheet(): boolean;
  /** `virtual:jsails/sfc.css`. */
  styleSheet(): string;
  /** `virtual:jsails/islands`, or `undefined` when the project has no `.jsails` island. */
  islandsModule(): string | undefined;
  /** The compiler diagnostics of a lowering this stage made, as the build prints them. */
  diagnosticLines(lowering: SfcLowering): readonly string[];
  /**
   * The live tags of the pages the static export renders, and of the layouts
   * above them, whose component has no static form: one warning line each.
   */
  liveWithoutStaticForm(graph: SfcGraph, pages: readonly PageFile[]): readonly string[];
}

/**
 * The stage of the project at `rootDir`: `insideRoot` maps an absolute id to
 * its project path, `symbols` is the index's table and `islands` its
 * `.jsails` islands.
 */
export function createSfcStage(
  rootDir: string,
  insideRoot: (id: string) => string | undefined,
  symbols: SymbolTable,
  islands: readonly { readonly id: string; readonly file: string }[],
): SfcStage {
  const resolvers = {
    server: symbolTableResolver(symbols, 'server'),
    client: symbolTableResolver(symbols, 'client'),
  };
  const exists = (path: string): boolean => existsSync(join(rootDir, ...path.split('/')));
  const idOf = (path: string): string => toPosixId(join(rootDir, ...path.split('/')));
  /** The latest lowering of each component, by project path. */
  const lowerings = new Map<
    string,
    { readonly lowering: SfcLowering; readonly read: ReadComponent }
  >();
  /** The components the server environment compiled. */
  const serverGraph = new Set<string>();

  /** The component a project path names: itself, or the component of a folder's template. */
  function componentOf(path: string): string | undefined {
    const member = sfcFolderMember(path);
    if (member?.role === 'template' && exists(member.template)) return member.component;
    if (exists(path)) return path;
    return exists(sfcFolderPaths(path).template) ? path : undefined;
  }

  function read(component: string, given?: ReadonlyMap<string, string>): ReadComponent {
    const texts = new Map<string, string>();
    const text = (path: string): string | undefined => {
      const file = join(rootDir, ...path.split('/'));
      const value = given?.get(path) ?? (existsSync(file) ? readFileSync(file, 'utf8') : undefined);
      if (value === undefined) return undefined;
      texts.set(path, value);
      return value;
    };
    const single = text(component);
    if (single !== undefined) return { source: single, texts };
    const paths = sfcFolderPaths(component);
    const script = text(paths.script);
    const style = text(paths.style);
    const scopedStyle = text(paths.scopedStyle);
    const source: SfcFolderSources = {
      template: text(paths.template) ?? '',
      ...(script === undefined ? {} : { script }),
      ...(style === undefined ? {} : { style }),
      ...(scopedStyle === undefined ? {} : { scopedStyle }),
    };
    return { source, texts };
  }

  function lowerRead(component: string, files: ReadComponent): SfcLowering {
    const side = CLIENT_KINDS.has(sfcKind(component)) ? 'client' : 'server';
    return lowerSfc(files.source, component, { resolver: resolvers[side] });
  }

  function lower(component: string) {
    const files = read(component);
    const cached = lowerings.get(component);
    if (cached !== undefined && sameTexts(cached.read.texts, files.texts)) return cached;
    const lowering = lowerRead(component, files);
    const entry = { lowering, read: files };
    lowerings.set(component, entry);
    return entry;
  }

  function isComponent(id: string): boolean {
    if (!id.endsWith('.jsails') || id.includes('?')) return false;
    const path = insideRoot(id);
    return path !== undefined && componentOf(path) === path;
  }

  /** A diagnostic as the build prints it: `file:line:column: severity code: message`. */
  function line(diagnostic: SfcDiagnostic, texts: ReadonlyMap<string, string>): string {
    const text = texts.get(diagnostic.file);
    const at = text === undefined ? undefined : lineIndex(text).positionAt(diagnostic.start);
    const where =
      at === undefined ? diagnostic.file : `${diagnostic.file}:${at.line + 1}:${at.column + 1}`;
    return `${where}: ${diagnostic.severity} ${diagnostic.code}: ${diagnostic.message}`;
  }

  return Object.freeze({
    resolve(id: string, importer: string | undefined): string | undefined {
      if (id.includes('?') || id.includes('\0')) return undefined;
      const absolute = absoluteOf(id, importer);
      if (absolute === undefined) return undefined;
      const path = insideRoot(absolute);
      if (path === undefined) return undefined;
      if (path.endsWith('.jsails')) {
        const component = componentOf(path);
        return component === undefined ? undefined : idOf(component);
      }
      // A component's script names its TypeScript neighbours as Node does,
      // by their compiled `.js`; the bundler is handed the source.
      if (importer === undefined || !isComponent(importer) || exists(path)) return undefined;
      const extension = /\.[^./]+$/.exec(path)?.[0] ?? '';
      const twin = (SCRIPT_TWINS[extension] ?? [])
        .map((replacement) => `${path.slice(0, -extension.length)}${replacement}`)
        .find(exists);
      return twin === undefined ? undefined : idOf(twin);
    },

    isComponent,

    lowerAll(files: readonly string[]): readonly SfcLowering[] {
      const components = new Set(files.flatMap((file) => componentOf(file) ?? []));
      return [...components].sort().map((component) => lower(component).lowering);
    },

    lowerWith(component: string, texts: ReadonlyMap<string, string>): SfcLowering {
      return lowerRead(component, read(component, texts));
    },

    load(id: string, target: 'server' | 'client'): SfcModule | SfcFailure {
      const component = insideRoot(id) as string;
      const { lowering, read: files } = lower(component);
      const compiled = compileSfc(lowering, { target, specifiers: 'bundler' });
      const lines = (severity: 'error' | 'warning') =>
        compiled.diagnostics
          .filter((entry) => entry.severity === severity)
          .map((entry) => line(entry, files.texts));
      if (compiled.js === null) return { errors: lines('error'), warnings: lines('warning') };
      if (target === 'server') serverGraph.add(component);
      // A component the server graph did not compile is not in the stylesheet:
      // its blocks come with its module.
      const styles =
        target === 'client' && !serverGraph.has(component)
          ? lowering.styles.map(
              (style) => `import ${JSON.stringify(sfcStyleId(id, style.index))};\n`,
            )
          : [];
      return {
        code: styles.length === 0 ? compiled.js : `${compiled.js}\n${styles.join('')}`,
        map: compiled.map,
        files: [...files.texts.keys()].map(idOf),
        warnings: lines('warning'),
      };
    },

    styleBlock(id: string): string | undefined {
      const parsed = parseSfcStyleId(id);
      if (parsed === undefined) return undefined;
      const component = insideRoot(parsed.file);
      if (component === undefined) return undefined;
      return lower(component).lowering.styles.find((style) => style.index === parsed.index)?.css;
    },

    hasStyleSheet(): boolean {
      return serverGraph.size > 0;
    },

    styleSheet(): string {
      const sources = [...serverGraph].sort().map((file) => {
        const { lowering } = lower(file);
        return { file, scopeId: lowering.scopeId, styles: lowering.styles };
      });
      return sfcStyleSheet(sources).css;
    },

    islandsModule(): string | undefined {
      if (islands.length === 0) return undefined;
      const ordered = [...islands].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const lines = [`import { registerIsland } from 'jsails/client';`];
      ordered.forEach((island, index) => {
        const component = componentOf(island.file) ?? island.file;
        lines.push(`import Island${index} from ${JSON.stringify(idOf(component))};`);
      });
      ordered.forEach((island, index) => {
        lines.push(`registerIsland(${JSON.stringify(island.id)}, Island${index});`);
      });
      return `${lines.join('\n')}\n`;
    },

    diagnosticLines(lowering: SfcLowering): readonly string[] {
      const texts = lowerings.get(lowering.file)?.read.texts ?? new Map<string, string>();
      return lowering.diagnostics.map((diagnostic) => line(diagnostic, texts));
    },

    liveWithoutStaticForm(graph: SfcGraph, pages: readonly PageFile[]): readonly string[] {
      const idByPath = new Map([...graph.modules].map(([id, path]) => [path, id]));
      /** The module a route file is: a component by its component path. */
      const pathOf = (page: PageFile): string =>
        page.file.endsWith('.jsails') ? (componentOf(page.file) ?? page.file) : page.file;
      const layouts = new Map<string, string>();
      for (const page of pages) {
        const path = pathOf(page);
        const { directory, name } = routeParts(page.path);
        if (name === 'layout' && idByPath.has(path)) layouts.set(directory, path);
      }
      /** The route the export writes for `page`, or `undefined` when it never renders it. */
      const exportedRoute = (page: PageFile, path: string, id: string): string | undefined => {
        const { directory, name, dynamic } = routeParts(page.path);
        if (CONVENTION_NAMES.has(name)) return undefined;
        const exports = graph.exportsOf(id);
        if (!exports.includes('default') || exports.includes('serverOnly')) return undefined;
        if (name === 'not-found') return directory === '' ? '404.html' : undefined;
        if (dynamic && !exports.includes('getStaticPaths')) return undefined;
        if (exports.includes('route') && !declaresPublicRoute(...moduleSource(path))) {
          return undefined;
        }
        return routeUrl(page.path);
      };
      /** Each reported tag's warning, by its file and offset. */
      const reported = new Map<string, { file: string; start: number; text: string }>();
      const ordered = [...pages].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      for (const page of ordered) {
        const path = pathOf(page);
        const id = idByPath.get(path);
        if (id === undefined) continue;
        const route = exportedRoute(page, path, id);
        if (route === undefined) continue;
        const { directory } = routeParts(page.path);
        const roots = [path, ...chainOf(directory).flatMap((dir) => layouts.get(dir) ?? [])];
        for (const root of roots) {
          if (!root.endsWith('.jsails')) continue;
          const { lowering, read: files } = lower(root);
          for (const mount of lowering.liveMounts) {
            const key = `${mount.file}:${mount.start}`;
            if (reported.has(key)) continue;
            const live = componentOf(mount.component);
            if (live === undefined || sfcKind(live) !== 'live' || !live.endsWith('.jsails')) {
              continue;
            }
            if (lower(live).lowering.staticForm !== false) continue;
            const warning: SfcDiagnostic = {
              severity: 'warning',
              code: 'sfc.live_without_static_form',
              message:
                `the static route ${route} mounts the live component ${live}, which has no ` +
                "static form; give it a <template static> block or staticRender: 'initial', or the static export refuses it",
              file: mount.file,
              start: mount.start,
              end: mount.end,
            };
            reported.set(key, {
              file: mount.file,
              start: mount.start,
              text: line(warning, files.texts),
            });
          }
        }
      }
      return [...reported.values()]
        .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.start - b.start))
        .map((warning) => warning.text);
    },
  });

  /** A route module's text and the file name its syntax is read by: a component's shadow. */
  function moduleSource(path: string): readonly [string, string] {
    if (path.endsWith('.jsails')) return [lower(path).lowering.tsx, `${path}.tsx`];
    return [readFileSync(join(rootDir, ...path.split('/')), 'utf8'), path];
  }

  function absoluteOf(id: string, importer: string | undefined): string | undefined {
    if (isAbsolute(id)) return id;
    if (!id.startsWith('./') && !id.startsWith('../')) return undefined;
    if (importer === undefined || !isAbsolute(importer) || importer.includes('\0'))
      return undefined;
    return resolve(dirname(importer.split('?')[0] as string), id);
  }
}

/** Whether two reads hold the same files with the same texts. */
function sameTexts(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [path, text] of a) if (b.get(path) !== text) return false;
  return true;
}

/** A route file's directory below `pages/`, its name, and whether a segment is a parameter. */
function routeParts(path: string): {
  readonly directory: string;
  readonly name: string;
  readonly dynamic: boolean;
} {
  const member = sfcFolderMember(`pages/${path}`);
  const routePath = member?.role === 'template' ? member.component.slice('pages/'.length) : path;
  const slash = routePath.lastIndexOf('/');
  const file = routePath.slice(slash + 1);
  return {
    directory: slash === -1 ? '' : routePath.slice(0, slash),
    name: file.replace(/\.[^.]+$/, ''),
    dynamic: routePath.includes('['),
  };
}

/** The URL path a page below `pages/` answers, as the build names it in a message. */
function routeUrl(path: string): string {
  const { directory, name } = routeParts(path);
  const segments = [
    ...(directory === '' ? [] : directory.split('/')),
    ...(name === 'index' ? [] : [name]),
  ];
  return `/${segments.join('/')}`;
}

/** `directory` and every directory above it, the root (`''`) first. */
function chainOf(directory: string): readonly string[] {
  const parts = directory === '' ? [] : directory.split('/');
  return ['', ...parts.map((_, index) => parts.slice(0, index + 1).join('/'))];
}
