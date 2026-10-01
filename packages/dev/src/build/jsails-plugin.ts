/**
 * `jsails()`: the Vite plugin that builds a JSails app.
 *
 * It declares two environments over one project index. The server environment
 * compiles every module the runtime may load to `dist/`, one file per source
 * (`preserveModules`), with every package external; its entries are the
 * application manifest (`dist/manifest.js`), the bare names
 * (`dist/symbols.js`) and, for a test build, the test files. The client
 * environment bundles the browser entry into content-hashed files below the
 * app's public directory, which the runtime serves at the site root: the Vite
 * `base` is the URL path of the bundle and names its folder there
 * (`public/assets/`, served at `/assets/`, by default), so the URLs in the
 * client manifest and the files written are one choice. Both environments run
 * one transform pipeline over the app's modules.
 *
 * A `.jsails` component is lowered and compiled as the first stage of both
 * environments (`sfc-stage.ts`): the server graph's components give the
 * app's stylesheet, the `.jsails` islands register themselves, and the
 * default client chunk is a generated entry (`virtual:jsails/client`) that
 * loads the islands, then the app's own entry, then that stylesheet.
 *
 * Construction is inert: the project is read when a build starts, and the
 * compiler when it reaches a component. An index with errors fails the build
 * before either environment runs, so nothing is written from a tree that
 * contradicts itself.
 */

import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { loadBuildToolkit, type BuildToolkit } from 'jsails/build';
import type { Plugin, Rolldown, UserConfig, ViteBuilder } from 'vite';

import { createProjectIndex, type ProjectIndex } from '../project-index/index.js';
import {
  emitAppManifest,
  emitModelsRegistry,
  emitSymbols,
  MODELS_MODULE,
  PROJECT_SCHEME,
} from '../manifest/index.js';
import { BuildErrors } from './build-errors.js';
import {
  CLIENT_MANIFEST_FILE,
  clientManifestOf,
  EMPTY_CLIENT_MANIFEST,
  type ClientManifest,
} from './client-manifest.js';
import { loadContributions, type LoadedContribution } from './contributions.js';
import { orderImports } from './module-order.js';
import type { SfcStage } from './sfc-stage.js';
import { pruneOutput } from './prune.js';
import { reportDiagnostics } from './report-diagnostics.js';
import { sharedSpecifiers } from './single-instance.js';
import { writeProjectMeta } from './sync.js';
import { appModulePath, createInjector } from './transform.js';

/**
 * Options of {@link jsails}.
 *
 * @public
 */
export interface JsailsPluginOptions {
  /**
   * The browser entries, project-relative. The first is the one a page loads
   * by default. Defaults to `client/main.tsx` (or `.ts`, `.jsx`, `.js`) when
   * the project has it; a project without one has no client bundle.
   */
  readonly client?: string | readonly string[];
}

/**
 * The Vite mode of a test build: the server environment alone, with the
 * project's test files among its entries.
 *
 * @internal
 */
export const TEST_MODE = 'test';

/** The name every `jsails()` plugin set holds, so a build can tell it is used. */
export const PLUGIN_NAME = 'jsails';

const SERVER = 'server';
const CLIENT = 'client';
const SERVER_OUT = 'dist';
/** The public directory of an app whose build is handed none. */
const PUBLIC_DIR = 'public';
const CLIENT_BASE = '/assets/';
/** A segment of the bundle's URL path: unreserved characters, so it is its own file name. */
const BASE_SEGMENT = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/;
const MANIFEST_MODULE = 'virtual:jsails/manifest';
const SYMBOLS_MODULE = 'virtual:jsails/symbols';
const SFC_CSS_MODULE = 'virtual:jsails/sfc.css';
const ISLANDS_MODULE = 'virtual:jsails/islands';
const CLIENT_MODULE = 'virtual:jsails/client';
/** The query of a `.jsails` style block's id (`sfcStyleId`). */
const STYLE_QUERY = '?jsails&type=style&';
const DEFAULT_CLIENT_ENTRIES = ['tsx', 'ts', 'jsx', 'js'].map((type) => `client/main.${type}`);
/** The chunk name of the default entry, whatever its file is called. */
const DEFAULT_CHUNK = 'app';

/** The test files a test build compiles; browser journeys are Playwright's. */
const TEST_FILE = /\.test\.(?:ts|tsx|mts|js|jsx|mjs)$/;
const BROWSER_TESTS = 'browser/';

/** What one build of a project knows; read once, shared by both environments. */
interface ProjectBuild {
  readonly toolkit: BuildToolkit;
  readonly index: ProjectIndex;
  readonly contributions: readonly LoadedContribution[];
  readonly shared: (specifier: string) => string | undefined;
  readonly inject: Awaited<ReturnType<typeof createInjector>>;
  readonly insideRoot: (id: string) => string | undefined;
  /** The `.jsails` stage, loaded when the build first reaches a component. */
  readonly sfc: () => Promise<SfcStage>;
}

/** The project's client entries by chunk name, as source ids. */
function clientEntries(
  rootDir: string,
  declared: string | readonly string[] | undefined,
): Readonly<Record<string, string>> {
  if (declared === undefined) {
    const found = DEFAULT_CLIENT_ENTRIES.find((file) => existsSync(join(rootDir, file)));
    return found === undefined ? {} : { [DEFAULT_CHUNK]: found };
  }
  const entries: Record<string, string> = {};
  for (const [position, file] of (typeof declared === 'string' ? [declared] : declared).entries()) {
    if (!existsSync(join(rootDir, ...file.split('/')))) {
      throw new BuildErrors.Error('unknown_entry', { file });
    }
    const base = file.slice(file.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '');
    let name = position === 0 ? DEFAULT_CHUNK : base;
    while (name in entries) name = `${name}-${position}`;
    entries[name] = file;
  }
  return entries;
}

/** The server environment's entries: the generated modules, and a test build's test files. */
function serverEntries(toolkit: BuildToolkit, rootDir: string, test: boolean) {
  const entries: Record<string, string> = { manifest: MANIFEST_MODULE, symbols: SYMBOLS_MODULE };
  if (!test) return entries;
  for (const below of toolkit.walkSortedFiles(join(rootDir, 'test'))) {
    if (!TEST_FILE.test(below) || below.startsWith(BROWSER_TESTS)) continue;
    entries[`test/${below.replace(/\.[^.]+$/, '')}`] = `${PROJECT_SCHEME}test/${below}`;
  }
  return entries;
}

/**
 * A server module's file: its path below the root, a `.jsails` extension
 * dropped, plus `.js`, so a component's module is named by its component path
 * (`ui/card.jsails` is `ui/card.js`). `preserveModules` keeps a non-JS
 * extension in `[name]`, as Rollup does, which would give `ui/card.jsails.js`.
 */
function serverFileName(chunk: Rolldown.PreRenderedChunk): string {
  return `${chunk.name.replace(/\.jsails$/, '')}.js`;
}

async function openProject(rootDir: string): Promise<ProjectBuild> {
  const toolkit = await loadBuildToolkit();
  const index = await createProjectIndex(rootDir);
  const [contributions, shared, inject] = await Promise.all([
    loadContributions(rootDir),
    sharedSpecifiers(rootDir),
    createInjector(index.symbols()),
  ]);
  // The bundler names a module by its real path, unless told to preserve
  // symlinks, so a module may be below either spelling of the root.
  const roots = [toolkit.realPath(rootDir), rootDir];
  const insideRoot = (id: string): string | undefined => {
    for (const root of roots) {
      const inside = toolkit.relativePathInside(root, id);
      if (inside !== undefined && inside !== '') return toolkit.toPosixId(inside);
    }
    return undefined;
  };
  let stage: Promise<SfcStage> | undefined;
  return {
    toolkit,
    index,
    contributions,
    shared,
    inject,
    insideRoot,
    sfc: () =>
      (stage ??= import('./sfc-stage.js').then(({ createSfcStage }) =>
        createSfcStage(rootDir, insideRoot, index.symbols(), index.snapshot().islands),
      )),
  };
}

/** Where the client bundle is written, and the URL path it is served at. */
interface ClientOutput {
  readonly outDir: string;
  readonly base: string;
}

/**
 * The client output of `user`'s config: the folder below its public directory
 * (`publicDir`, which `jsails build` sets to the app's) that its `base` names.
 * A base that is not a path below the site root (an origin, a relative path,
 * the root itself, which would empty the whole public directory) names no
 * such folder.
 *
 * @throws `build.unsupported_base`.
 */
function clientOutput(rootDir: string, user: UserConfig): ClientOutput {
  const base = user.base ?? CLIENT_BASE;
  const segments = base.split('/').slice(1, -1);
  if (
    !base.startsWith('/') ||
    !base.endsWith('/') ||
    segments.length === 0 ||
    !segments.every((segment) => BASE_SEGMENT.test(segment))
  ) {
    throw new BuildErrors.Error('unsupported_base');
  }
  const publicDir = resolve(
    rootDir,
    typeof user.publicDir === 'string' ? user.publicDir : PUBLIC_DIR,
  );
  return { outDir: join(publicDir, ...segments), base };
}

/** The Vite config `jsails()` adds: the two environments and how they are built. */
function environmentsConfig(
  toolkit: BuildToolkit,
  rootDir: string,
  client: ClientOutput,
  entries: Readonly<Record<string, string>>,
  test: boolean,
): UserConfig {
  return {
    appType: 'custom',
    base: client.base,
    // The runtime serves the public directory; no bundle copies it.
    publicDir: false,
    oxc: { jsx: { runtime: 'automatic', importSource: 'preact', development: false } },
    environments: {
      [CLIENT]: {
        resolve: {
          dedupe: ['preact'],
          alias: {
            react: 'preact/compat',
            'react-dom': 'preact/compat',
            'react/jsx-runtime': 'preact/jsx-runtime',
          },
        },
        build: {
          outDir: client.outDir,
          emptyOutDir: true,
          cssCodeSplit: false,
          rolldownOptions: {
            input: {
              ...Object.fromEntries(
                Object.entries(entries).map(([name, file]) => [name, join(rootDir, file)]),
              ),
              // The default chunk loads the islands and the stylesheet with the app's entry.
              [DEFAULT_CHUNK]: CLIENT_MODULE,
            },
            // A lazy chunk never imports the entry: what the two share is a
            // chunk of its own, so a page's preloads name it.
            preserveEntrySignatures: 'strict',
            output: {
              entryFileNames: '[name]-[hash].js',
              chunkFileNames: '[name]-[hash].js',
              assetFileNames: '[name]-[hash][extname]',
            },
          },
        },
      } as NonNullable<UserConfig['environments']>[string],
      [SERVER]: {
        consumer: 'server',
        // Every package stays an import Node resolves, a linked one included:
        // a copy inlined here would be a second instance of it.
        resolve: { external: true, noExternal: [] },
        build: {
          ssr: true,
          outDir: SERVER_OUT,
          emptyOutDir: false,
          copyPublicDir: false,
          target: 'esnext',
          minify: false,
          sourcemap: true,
          rolldownOptions: {
            input: serverEntries(toolkit, rootDir, test),
            // A module's exports are what the runtime may read of it.
            treeshake: false,
            // A module reads its imports; their values are not copied into it.
            optimization: { inlineConst: false },
            output: {
              format: 'esm',
              entryFileNames: serverFileName,
              preserveModules: true,
              preserveModulesRoot: rootDir,
              // A constant read before its module evaluated throws, as in the source.
              topLevelVar: false,
              sanitizeFileName: (name: string) => name.replace(/\0/g, '').replace(/:/g, '-'),
            },
          },
        },
      },
    },
  };
}

/**
 * The plugins that build a JSails app: put them first in `plugins`.
 *
 * @public
 */
export function jsails(options: JsailsPluginOptions = {}): Plugin[] {
  let test = false;
  let rootDir = process.cwd();
  let entries: Readonly<Record<string, string>> = {};
  let opened: Promise<ProjectBuild> | undefined;
  let clientManifest: ClientManifest = EMPTY_CLIENT_MANIFEST;
  /** The chunk file of each server module. */
  let chunkFiles: ReadonlyMap<string, string> | undefined;
  const project = (): Promise<ProjectBuild> => (opened ??= openProject(rootDir));

  const environments: Plugin = {
    name: PLUGIN_NAME,
    enforce: 'pre',
    sharedDuringBuild: true,
    async config(user, { mode }) {
      test = mode === TEST_MODE;
      const toolkit = await loadBuildToolkit();
      rootDir = toolkit.realPath(user.root ?? process.cwd());
      entries = clientEntries(rootDir, options.client);
      return {
        ...environmentsConfig(toolkit, rootDir, clientOutput(rootDir, user), entries, test),
        builder: {
          buildApp: (builder: ViteBuilder) => buildApp(builder),
        },
      };
    },
    async resolveId(id) {
      if (id.startsWith(PROJECT_SCHEME)) {
        // Resolved as an import of the file is, so both are one module.
        const file = join(rootDir, ...id.slice(PROJECT_SCHEME.length).split('/'));
        const { toolkit } = await project();
        return this.resolve(toolkit.toPosixId(file), undefined, { skipSelf: true });
      }
      if (id === MANIFEST_MODULE || id === MODELS_MODULE || id === SYMBOLS_MODULE) {
        return `\0${id}`;
      }
      if (this.environment.config.consumer !== 'server') return undefined;
      const shared = (await project()).shared(id);
      return shared === undefined ? undefined : { id: shared, external: true };
    },
    async load(id) {
      if (!id.startsWith('\0virtual:jsails/')) return undefined;
      const { index } = await project();
      switch (id.slice(1)) {
        case MANIFEST_MODULE:
          return emitAppManifest(index.snapshot());
        case MODELS_MODULE:
          return emitModelsRegistry(index.snapshot().models, rootDir);
        case SYMBOLS_MODULE:
          return emitSymbols(index.symbols());
        default:
          return undefined;
      }
    },
    renderChunk(code, chunk, _options, meta) {
      if (this.environment.name !== SERVER || chunk.moduleIds.length !== 1) return null;
      const [id = ''] = chunk.moduleIds;
      const files = (chunkFiles ??= new Map(
        Object.values(meta.chunks).flatMap((written) =>
          written.moduleIds.map((module) => [module, written.fileName] as const),
        ),
      ));
      const ordered = orderImports(
        { id, code, fileName: chunk.fileName, statements: this.parse(code).body },
        {
          importsOf: (module) => this.getModuleInfo(module)?.importedIds ?? [],
          fileOf: (module) => files.get(module),
        },
      );
      // No line moved but the imports', which map to nothing.
      return ordered === null ? null : { code: ordered, map: null };
    },
    renderStart() {
      if (this.environment.name === SERVER) chunkFiles = undefined;
    },
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        // Before the write, so a file that only changed its case is written last.
        if (this.environment.name === SERVER) {
          pruneOutput(join(rootDir, SERVER_OUT), Object.keys(bundle));
        }
      },
    },
    writeBundle(_options, bundle) {
      if (this.environment.name === CLIENT) {
        const keyed = { ...entries, [DEFAULT_CHUNK]: entries[DEFAULT_CHUNK] ?? CLIENT_MODULE };
        clientManifest = clientManifestOf(bundle, keyed, this.environment.config.base);
      }
    },
  };

  /** Whether the project has a `.jsails` component, so the build loads the compiler. */
  const hasComponents = async (): Promise<boolean> =>
    (await project()).index.snapshot().sfc.length > 0;

  const sfc: Plugin = {
    name: 'jsails:sfc',
    enforce: 'pre',
    sharedDuringBuild: true,
    async resolveId(id, importer) {
      if (id === SFC_CSS_MODULE || id === ISLANDS_MODULE || id === CLIENT_MODULE) return `\0${id}`;
      if (id.includes(STYLE_QUERY)) return id;
      if (!id.endsWith('.jsails') && importer?.endsWith('.jsails') !== true) return undefined;
      if (!(await hasComponents())) return undefined;
      return (await (await project()).sfc()).resolve(id, importer);
    },
    async load(id) {
      if (id === `\0${CLIENT_MODULE}`) return clientModule();
      if (id === `\0${SFC_CSS_MODULE}`) {
        return (await hasComponents()) ? (await (await project()).sfc()).styleSheet() : '';
      }
      if (id === `\0${ISLANDS_MODULE}`) {
        return (await hasComponents())
          ? ((await (await project()).sfc()).islandsModule() ?? '')
          : '';
      }
      if (id.includes(STYLE_QUERY)) return (await (await project()).sfc()).styleBlock(id) ?? null;
      if (!id.endsWith('.jsails') || !(await hasComponents())) return null;
      const { sfc: stageOf, insideRoot } = await project();
      const stage = await stageOf();
      if (!stage.isComponent(id)) return null;
      const logger = this.environment.logger;
      const result = stage.load(id, sideOf(this.environment));
      for (const warning of result.warnings) logger.warn(warning);
      if ('errors' in result) {
        for (const error of result.errors) logger.error(error);
        throw new BuildErrors.Error('sfc_failed', { file: insideRoot(id) ?? id });
      }
      for (const file of result.files) this.addWatchFile(file);
      // The bundler rewrites the map it is handed; the compiler's is frozen.
      const map = structuredClone(result.map);
      return { code: result.code, map, moduleType: 'js' } as Rolldown.LoadResult;
    },
    async buildEnd(error) {
      if (error !== undefined || this.environment.name !== SERVER) return;
      if (!(await hasComponents())) return;
      const { sfc: stageOf, insideRoot, index } = await project();
      const modules = new Map<string, string>();
      for (const id of this.getModuleIds()) {
        const path = id.includes('\0') ? undefined : insideRoot(id);
        if (path !== undefined && !path.split('/').includes('node_modules')) modules.set(id, path);
      }
      const lines = (await stageOf()).liveWithoutStaticForm(
        {
          modules,
          exportsOf: (id) => this.getModuleInfo(id)?.exports ?? [],
        },
        index.snapshot().pages,
      );
      for (const line of lines) this.environment.logger.warn(line);
    },
  };

  /**
   * The default client chunk: the `.jsails` islands, so they are registered
   * before the app's entry starts the client, that entry, and the stylesheet.
   * A project with islands and no entry of its own starts the client here.
   */
  async function clientModule(): Promise<string> {
    const { toolkit } = await project();
    const stage = (await hasComponents()) ? await (await project()).sfc() : undefined;
    const islands = stage?.islandsModule() !== undefined;
    const main = entries[DEFAULT_CHUNK];
    const lines: string[] = [];
    if (islands) lines.push(`import ${JSON.stringify(ISLANDS_MODULE)};`);
    if (main !== undefined) {
      lines.push(`import ${JSON.stringify(toolkit.toPosixId(join(rootDir, ...main.split('/'))))};`);
    }
    if (stage?.hasStyleSheet() === true) lines.push(`import ${JSON.stringify(SFC_CSS_MODULE)};`);
    if (main === undefined && islands) {
      lines.push(
        `import { startClient } from 'jsails/client';`,
        `startClient().catch((error) => { console.error('jsails: client startup failed', error); });`,
      );
    }
    return `${lines.join('\n')}\n`;
  }

  /** Whether the build has a client chunk: an app entry, a `.jsails` island or stylesheet. */
  async function hasClient(): Promise<boolean> {
    if (Object.keys(entries).length > 0) return true;
    if (!(await hasComponents())) return false;
    const stage = await (await project()).sfc();
    return stage.islandsModule() !== undefined || stage.hasStyleSheet();
  }

  async function buildApp(builder: ViteBuilder): Promise<void> {
    const { index, toolkit } = await project();
    const logger = builder.config.logger;
    if (reportDiagnostics(index.snapshot(), (line) => logger.warn(line)) > 0) {
      throw new BuildErrors.Error('index_failed');
    }
    await writeProjectMeta(
      index,
      (await hasComponents()) ? await (await project()).sfc() : undefined,
    );
    const server = builder.environments[SERVER];
    const client = builder.environments[CLIENT];
    if (server !== undefined) await builder.build(server);
    if (test) return;
    clientManifest = EMPTY_CLIENT_MANIFEST;
    if (client !== undefined && (await hasClient())) await builder.build(client);
    const file = join(rootDir, ...CLIENT_MANIFEST_FILE.split('/'));
    await mkdir(dirname(file), { recursive: true });
    toolkit.writeGeneratedFile(file, `${JSON.stringify(clientManifest, null, 2)}\n`);
  }

  const contributions: Plugin = {
    name: 'jsails:contributions',
    enforce: 'pre',
    sharedDuringBuild: true,
    async applyToEnvironment(environment) {
      const { contributions: loaded, insideRoot } = await project();
      return loaded.map((entry) => contributionPlugin(entry, sideOf(environment), insideRoot));
    },
  };

  const injection: Plugin = {
    name: 'jsails:injection',
    enforce: 'pre',
    sharedDuringBuild: true,
    async transform(code, id) {
      const { inject, insideRoot } = await project();
      const path = appModulePath(id, insideRoot);
      if (path === undefined) return null;
      return inject(code, path, sideOf(this.environment)) as Rolldown.TransformResult;
    },
  };

  return [sfc, environments, contributions, injection, ...clientGuards()];
}

/** The side of the symbol table code of `environment` is injected from. */
function sideOf(environment: {
  readonly config: { readonly consumer?: 'server' | 'client' };
}): 'server' | 'client' {
  return environment.config.consumer === 'server' ? 'server' : 'client';
}

function contributionPlugin(
  { package: name, contribution }: LoadedContribution,
  environment: 'server' | 'client',
  insideRoot: (id: string) => string | undefined,
): Plugin {
  return {
    name: `jsails:contribution:${name}`,
    enforce: 'pre',
    async transform(code, id) {
      const path = appModulePath(id, insideRoot);
      if (path === undefined) return null;
      const result = await contribution.transform?.(code, { path, environment });
      return result === undefined
        ? null
        : ({ code: result.code, map: result.map ?? null } as Rolldown.TransformResult);
    },
  };
}

/** The client environment's guards of the client/server seam. */
function clientGuards(): Plugin[] {
  return [
    {
      name: 'jsails:client-seam',
      enforce: 'pre',
      sharedDuringBuild: true,
      async applyToEnvironment(environment) {
        if (environment.config.consumer === 'server') return false;
        const { serverDirectivePlugin, cleanBundlePlugin, isServerOnlyModuleId } =
          await loadBuildToolkit();
        return [
          serverDirectivePlugin(),
          cleanBundlePlugin({ serverOnly: isServerOnlyModuleId }),
        ] as Plugin[];
      },
    },
  ];
}
