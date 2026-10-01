/**
 * Generates `docs/CODEMAP.md`, the annotated source map, from the file tree.
 *
 * Every file line is annotated with the first sentence of that module's
 * leading `/** … *\/` header, every directory with the header of its
 * `index.ts` barrel or, for a directory without a barrel, with the summary
 * table below. The `jsails` subpath table comes from `core/package.json`
 * `exports`, and the package list from each workspace manifest. The map
 * therefore never names a file that does not exist, and `--check` fails when
 * the committed map is stale or a directory has no summary.
 *
 * Usage: node scripts/build-codemap.mjs            (rewrite docs/CODEMAP.md)
 *        node scripts/build-codemap.mjs --check    (exit 1 when stale)
 */
import nativeFs, { existsSync, readFileSync, writeFileSync } from 'node:fs';
import nativePath, { join } from 'node:path';

import { repoPath, repoRoot, workspaceDirs } from './workspaces.mjs';

/** The map, as the repo-relative `/` path messages print on every platform. */
const OUTPUT = 'docs/CODEMAP.md';
const SUMMARY_LIMIT = 110;
/** Width of a wrapped file listing (a template preset's files), tree prefix excluded. */
const LISTING_WIDTH = 88;

/**
 * Summaries for source directories that have no `index.ts` barrel, keyed by
 * their repo-relative `/`-separated path. A directory listed here that
 * disappears is reported; a barrel-less directory missing from here fails
 * `--check`.
 */
const DIRECTORY_SUMMARIES = {
  'packages/dev/src/sfc':
    'the `.jsails` compiler: block scanner, HTML template parser and AST, whitespace rule, positioned `sfc.*` diagnostics, segment and column source-map primitives, the kind table, the scope pass and name resolver, and the lowering of pages, layouts, error and not-found pages, views and live components to shadow TSX (`lower.ts`), a component as one file or a folder (`layout.ts`), compilation to JavaScript with a composed source map (`compile.ts`), the `.jsails/sfc` sidecars (`shadow.ts`), the `tsc` diagnostic remapper (`remap.ts`), and what it reads of the framework through the build toolkit (`framework.ts`)',
  'core/src/cli/commands':
    'one module per built-in CLI command; `plugins/` holds the plugin subcommands',
  'core/src/cli/commands/plugins':
    'the `jsails plugins` subcommands: list, check, resolve, install, state changes, snapshots',
  'core/src/client/decoding':
    'browser-safe decoding of server snapshots and island props (size limits)',
  'core/src/compiler':
    'auto-import scan, injection and declarations, model extraction, and the `.jsails` lowering (no barrel, no public subpath)',
  'core/src/contracts':
    'type contracts shared across subpaths (no public subpath): http, render, component, awaitable',
  'core/src/database/legacy':
    'the bridge that runs the entities of packages not on `@jsails/database` yet on its connection: the entity set, its data source and query runner, and their schema state',
  'core/src/entry': 'root-only public surfaces (no subpath): the `*-surface.ts` re-export clusters',
  'core/src/environment':
    'environment resolution: the JSAILS_ENV name and derived NODE_ENV, the layered sources (process, secrets file, .env files, sealed credentials), credentials format v2 and its key ring, the env accessor, and the typed environment readers',
  'core/src/errors': 'the `JsailsError` base, error inspection, and value-free serialization',
  'core/src/json':
    'JSON shape guards and deep freeze (no public subpath; re-exported by `jsails/plugin-sdk`)',
  'core/src/jsx': 'render subpaths (no barrel; each file is its own subpath)',
  'core/src/kernel/activation':
    'the activation mode sealed onto a loaded app (set by the loader, read by the plugin resolver) and the opaque schema authority the resolver mints in managed mode',
  'core/src/migrations':
    'declarative, desired-state schema reconciliation (surfaced via `entry/migrations-surface.ts`)',
  'core/src/plugins/capability':
    'the capability gate of a plugin a plugin source supplied: grants, the gated setup context and its rule table, gated services and routes, the data and settings surfaces, and what its declarations need',
  'core/src/plugins/contract':
    'the plugin contract behind `jsails/kernel`: `definePlugin` and option parsing, plugin instances and lazy modules, option and env schema helpers, the env reader, module references, contribution loading, lifecycle units, liveness, and the host that runs a plugin inside `runExtensions`',
  'core/src/server':
    'the Hono HTTP pipeline (no public subpath; surfaced via `entry/http-surface.ts`)',
  'core/src/url': 'URL predicates and normalizers shared by routing, security, and the plugin SDK',
  'core/src/valkey':
    'The role-aware Valkey connection provider (valkeyToken), URL and app-prefix validation, and value-free backend errors',
  'core/src/wire':
    'the browser-safe server-component wire protocol (no public subpath; its types surface through `jsails/server-components`): the version 2 update request and replies with their one parser per direction, and the shared JSON scanner and canonical serialization',
  'packages/jamal/src/testing':
    'test-only models of the production side for the deploy scenarios: FakeHost (a RemoteRunner that answers decoded RemoteOps, with crash injection), its file system and Docker engine (containers, images, volumes, kamal-proxy routes), and a registry with a local build/push model',
  'packages/dev/src/build':
    'the one Vite build: the `jsails()` plugin and its two environments, the per-module transform (build contributions, then bare-name imports), the single-instance rewrite, the client manifest, output pruning, and the child process `jsails build` runs it in',
  'packages/dev/src/commands':
    "the `jsails sync`, `jsails typecheck`, `jsails lint` and `jsails convert` steps the CLI hands to the project's `@jsails/dev`",
  'packages/dev/src/lint':
    "`jsails lint`'s parts: the project's ESLint loaded through structural types, its messages on shadows remapped to `.jsails` positions (or set apart when wholly in generated code), and its fixes turned into source edits only where they edit Verbatim text",
  'packages/admin/src/routes':
    'the admin HTTP routes: pages, actions, relations, and the resource CRUD/list handlers',
  'packages/admin/src/routes/resources': 'resource list, form, and CRUD route handlers',
  'packages/blog/src/search':
    'the blog search contract and its drivers (database, Orama, Meilisearch, Typesense, OpenSearch, HTTP)',
  'packages/config/src/commands':
    'the `config:export` and `config:import` command modules the package lists in `jsails.commands`, and what they share',
  'packages/database/src/engine/server':
    'the MariaDB and PostgreSQL engine: pooled connections through TypeORM and value-safe MariaDB parameters',
  'packages/database/src/engine/sqlite':
    'the SQLite engine on node:sqlite: the driver adapter and the writer/reader handles',
  'packages/database/src/legacy':
    "the data layer's side of the legacy entity bridge: an engine as the host of `legacyEntities()`",
  'packages/database/src/record/effects':
    "the write pipeline's declared effects: the per-model effect plan, the write session they share, counter caches and touch in row and set form, dependents in their three forms, and autosave",
  'packages/diagnostics/src/watchers':
    'the request, query, and exception watchers and their registry',
  'packages/editor/src/field':
    'the rich-text form field markup contract shared by the server renderer and the island',
  'packages/editor/src/prosemirror':
    'the ProseMirror engine: model-mirroring schema, codec, editing invariants, list commands, headless mount',
  'packages/editor/src/prosemirror/node-views':
    'node views of the blocks that carry values: attribute-bound controls for atoms and textblocks',
  'packages/editor/src/prosemirror/ui':
    'the editing UI: commands, toolbar, insert menu, dialog, task checkboxes, media picker, and the full editor mount',
  'packages/jamal/src/production':
    'single-host production deploys: plan, execute, release, proxy, history, transport, accessories',
  'packages/jobs/src/commands':
    'the CLI commands the package declares in its `jsails.commands`: the worker, the failed jobs and the schedules',
  'packages/theme/src/themes': 'the built-in theme packages',
  'core/templates':
    '`jsails create` presets; `createStarterFiles` copies files from a fixed allowlist',
  'core/templates/starter': 'the default static-site preset',
  'core/templates/starter-cli': 'the `--cli` preset (no web surface)',
  'core/templates/starter-web': 'the server-rendered presets: `--admin`, `--blog`, `--saas`',
};

const REPOSITORY_SECTION = `## Repository

\`\`\`text
jsails/
├── core/                    # the \`jsails\` package (tree below)
├── packages/<name>/         # one \`@jsails/<name>\` package each (list below)
├── website/                 # the docs site, itself a JSails app (not a workspace)
├── scripts/                 # repo tooling: workspace and test runners, gates/, expected-failures/, verifiers
├── docs/                    # this map and design records (docs/design/)
├── editors/vscode/          # the private VS Code extension for .jsails (not a workspace)
├── tsconfig.base.json       # every compiler option and the src/test → dist layout, shared by every workspace
├── eslint.config.mjs        # type-checked lint for every workspace's src/ and test/, the docs site, and the tooling
├── eslint/                  # lint rule fragments, one concern per file (contract: scripts/eslint-fragments.mjs)
├── coverage-floors.json     # per-workspace coverage floors enforced by npm run check
└── AGENTS.md                # contributor guide (core/AGENTS.md is the app-author guide)
\`\`\`

Every workspace compiles \`src/\` and \`test/\` into its own \`dist/\`.
`;

const QUICK_REFERENCE = `## Quick reference

- **Language/runtime:** TypeScript, ESM only, Node \`>=26.0.0\`
- **Data:** TypeORM Active Record over MariaDB (default), Postgres, MySQL, or SQLite (\`sqljs\`); declarative schema via \`jsails db:push\`/\`db:diff\`
- **HTTP/render:** Hono + Preact SSR; filesystem-routed pages and API routes; static export
- **Interactivity:** Turbo soft navigation, hydrated Preact islands, signed server components
- **Deploy:** Jamal (local Docker Compose, Kamal-based production planning and execution)
- **Commands:** see the root \`AGENTS.md\` ("Commands" and "Verification discipline")
`;

/**
 * The repository a map is built from: its root and workspace directories (as
 * `path` spells them), the path rules and file functions to read it with, the
 * directory summaries, and the problems found so far. Everything below reads
 * the tree through it, so a test can build the map as another platform would.
 *
 * @typedef {{
 *   root: string,
 *   workspaces: readonly string[],
 *   path: typeof nativePath,
 *   fs: Pick<typeof nativeFs, 'existsSync' | 'readFileSync' | 'readdirSync'>,
 *   summaries: Readonly<Record<string, string>>,
 *   problems: string[],
 * }} Repository
 */

/** The repo-relative `/` id of a file or directory, on every platform. */
function idOf(repo, path) {
  return repoPath(path, repo.root, repo.path);
}

/** The first sentence of a module's leading block comment, or `undefined`. */
function headerSummary(repo, file) {
  const source = repo.fs.readFileSync(file, 'utf8');
  const match = /^(?:#![^\n]*\n)?\s*\/\*\*([\s\S]*?)\*\//.exec(source);
  if (match === null) return undefined;
  const text = match[1]
    .split('\n')
    .map((line) => line.replace(/^\s*\*\s?/, ''))
    .join(' ')
    .replace(/\{@link\s+([^}|]+)(?:\|[^}]*)?\}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length === 0) return undefined;
  const sentence = /^(.*?[.!?])(?:\s|$)/.exec(text)?.[1] ?? text;
  const trimmed = sentence.replace(/[.!?]$/, '');
  return trimmed.length > SUMMARY_LIMIT ? `${trimmed.slice(0, SUMMARY_LIMIT - 1)}…` : trimmed;
}

function directorySummary(repo, dir) {
  const barrel = repo.path.join(dir, 'index.ts');
  if (repo.fs.existsSync(barrel)) {
    const summary = headerSummary(repo, barrel);
    if (summary !== undefined) return summary;
  }
  const key = idOf(repo, dir);
  const summary = repo.summaries[key];
  if (summary === undefined) {
    repo.problems.push(`${key}/: no index.ts header and no entry in DIRECTORY_SUMMARIES`);
    return '';
  }
  return summary;
}

/** Parses `<dir>/package.json`, as `readManifest` does for this platform's paths. */
function manifestOf(repo, dir) {
  return JSON.parse(repo.fs.readFileSync(repo.path.join(dir, 'package.json'), 'utf8'));
}

function isSourceFile(name) {
  return /\.(?:ts|tsx|mjs)$/.test(name) && !name.endsWith('.d.ts');
}

/** Builds the nested node list for a source directory. */
function sourceTree(repo, dir) {
  const entries = repo.fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || isSourceFile(entry.name))
    .sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
  return entries.map((entry) => {
    const path = repo.path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return {
        name: `${entry.name}/`,
        summary: directorySummary(repo, path),
        children: sourceTree(repo, path),
      };
    }
    const summary = headerSummary(repo, path);
    if (summary === undefined) repo.problems.push(`${idOf(repo, path)}: no module header`);
    return { name: entry.name, summary: summary ?? '', children: [] };
  });
}

/**
 * Packs `names` into lines no wider than `width`, two spaces apart. A listing
 * (a preset's files) is one node whose continuation lines wrap beneath it
 * rather than one node per name, which would make the map as long as the tree.
 */
function wrapNames(names, width) {
  const lines = [];
  for (const name of [...names].sort()) {
    const current = lines.at(-1);
    if (current !== undefined && `${current}  ${name}`.length <= width) {
      lines[lines.length - 1] = `${current}  ${name}`;
    } else {
      lines.push(name);
    }
  }
  return lines;
}

/** A template preset as two listings: its directories and its top-level files. */
function templateTree(repo, dir) {
  const entries = repo.fs.readdirSync(dir, { withFileTypes: true });
  const dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => `${entry.name}/`);
  const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  return [dirs, files].map((names) => {
    const [name = '', ...continuation] = wrapNames(names, LISTING_WIDTH);
    return { name, continuation, summary: '', children: [] };
  });
}

/**
 * Renders nodes as a box-drawing tree with aligned `#` annotations. The
 * annotation column is set by the annotated lines only, so an unannotated
 * listing never pushes every other annotation out to its own width.
 */
function renderTree(root, nodes) {
  const lines = [];
  const walk = (list, prefix) => {
    list.forEach((node, index) => {
      const last = index === list.length - 1;
      lines.push({ text: `${prefix}${last ? '└── ' : '├── '}${node.name}`, summary: node.summary });
      const childPrefix = `${prefix}${last ? '    ' : '│   '}`;
      for (const line of node.continuation ?? []) {
        lines.push({ text: `${childPrefix}${line}`, summary: '' });
      }
      walk(node.children, childPrefix);
    });
  };
  walk(nodes, '');
  const annotated = lines.filter((line) => line.summary !== '');
  const width = Math.max(0, ...annotated.map((line) => line.text.length)) + 2;
  return [
    root,
    ...lines.map((line) =>
      line.summary === '' ? line.text : `${line.text.padEnd(width)}# ${line.summary}`,
    ),
  ].join('\n');
}

function coreSection(repo) {
  const { join } = repo.path;
  const core = join(repo.root, 'core');
  const nodes = [
    {
      name: 'src/',
      summary: directorySummary(repo, join(core, 'src')),
      children: sourceTree(repo, join(core, 'src')),
    },
    {
      name: 'templates/',
      summary: directorySummary(repo, join(core, 'templates')),
      children: ['starter', 'starter-cli', 'starter-web'].map((name) => ({
        name: `${name}/`,
        summary: directorySummary(repo, join(core, 'templates', name)),
        children: templateTree(repo, join(core, 'templates', name)),
      })),
    },
    {
      name: 'test/',
      summary: 'node:test suites mirroring src/ (fixtures/ holds shared harness code)',
      children: [],
    },
    {
      name: 'package.json',
      summary: 'dependencies and the `exports` map (table below)',
      children: [],
    },
    { name: 'AGENTS.md', summary: 'app-author guide, copied into generated apps', children: [] },
    { name: 'README.md', summary: 'npm package page', children: [] },
  ];
  return `## Core (\`core/\`)

A directory that is a package subpath carries an \`index.ts\` barrel; private
clusters are imported by deep path. The \`#\` annotations are the first sentence
of each module's header comment.

\`\`\`text
${renderTree('core/', nodes)}
\`\`\`
`;
}

function subpathSection(repo) {
  const { join } = repo.path;
  const manifest = manifestOf(repo, join(repo.root, 'core'));
  const rows = Object.entries(manifest.exports).map(([subpath, target]) => {
    const file = typeof target === 'string' ? target : target.default;
    const match = /^\.\/dist\/src\/(.+)\.js$/.exec(file);
    if (match === null)
      return `| \`${subpath}\` | \`${file.replace(/^\.\//, '')}\` | Package metadata |`;
    const stem = match[1];
    const source = stem.endsWith('/index')
      ? `src/${stem.slice(0, -'/index'.length)}/`
      : `src/${stem}.ts`;
    const sourceFile = join(repo.root, 'core', source.endsWith('/') ? `${source}index.ts` : source);
    const summary = headerSummary(repo, sourceFile) ?? '';
    if (summary === '')
      repo.problems.push(`${idOf(repo, sourceFile)}: no module header (subpath ${subpath})`);
    return `| \`${subpath}\` | \`${source}\` | ${summary} |`;
  });
  return `## \`jsails\` export subpaths

Each row is a \`core/package.json\` \`exports\` entry; the note is the first
sentence of the barrel's header.

| Subpath | Source | Notes |
| --- | --- | --- |
${rows.join('\n')}
`;
}

function packagesSection(repo) {
  const { basename, dirname, join } = repo.path;
  const packages = repo.workspaces
    .filter((dir) => basename(dirname(dir)) === 'packages')
    .map((dir) => ({ dir, manifest: manifestOf(repo, dir) }))
    .sort((a, b) => (a.manifest.name < b.manifest.name ? -1 : 1));
  const listing = packages.map(({ dir, manifest }) => {
    const kind = manifest.jsails === undefined ? 'library' : 'plugin';
    const subpaths = Object.keys(manifest.exports ?? {}).filter(
      (key) => key !== '.' && key !== './package.json',
    );
    const suffix = subpaths.length > 0 ? ` Subpaths: ${subpaths.join(', ')}.` : '';
    return {
      name: `${basename(dir)}/`,
      summary: `${manifest.name} (${kind}) — ${manifest.description}${suffix}`,
      children: [],
    };
  });
  const trees = packages
    .map(({ dir, manifest }) => {
      const src = join(dir, 'src');
      return `### \`${manifest.name}\`

\`\`\`text
${renderTree(`${idOf(repo, src)}/`, sourceTree(repo, src))}
\`\`\`
`;
    })
    .join('\n');
  return `## Packages (\`packages/\`)

Each \`packages/<name>/\` has \`src/\`, \`test/\`, a \`README.md\`, and a
\`package.json\`. A plugin describes itself in the \`jsails\` field of its
\`package.json\`; a library has no plugin factory and no \`jsails\` field.

\`\`\`text
${renderTree('packages/', listing)}
\`\`\`

${trees}`;
}

function render(repo) {
  return `# JSails Codemap

An annotated map of the repository source, generated by
\`scripts/build-codemap.mjs\` (\`npm run codemap\`) from the file tree and each
module's header comment, so every path below exists. Read
[architecture](https://jsails.org/docs/architecture) for the behavior and seams
behind these directories.

${REPOSITORY_SECTION}
${coreSection(repo)}
${packagesSection(repo)}
${subpathSection(repo)}
${QUICK_REFERENCE}`;
}

/**
 * Builds the map of the repository at `root`: `{ output, problems }`, where a
 * problem is a module without a header, a directory without a summary, or a
 * summary without its directory. `pathApi` and `fs` default to this platform's.
 */
export function buildCodemap({
  root = repoRoot,
  workspaces = workspaceDirs(root),
  pathApi = nativePath,
  fs = nativeFs,
  summaries = DIRECTORY_SUMMARIES,
} = {}) {
  /** @type {Repository} */
  const repo = { root, workspaces, path: pathApi, fs, summaries, problems: [] };
  const output = render(repo);
  for (const key of Object.keys(summaries)) {
    if (!fs.existsSync(pathApi.join(root, key)))
      repo.problems.push(`${key}/: listed in DIRECTORY_SUMMARIES but missing`);
  }
  return { output, problems: repo.problems };
}

function main() {
  const { output, problems } = buildCodemap();
  if (problems.length > 0) {
    console.error(`build-codemap: ${problems.length} problem(s):`);
    for (const problem of problems) console.error(`  - ${problem}`);
  }

  const file = join(repoRoot, OUTPUT);
  if (process.argv.includes('--check')) {
    const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (current !== output) {
      console.error(`build-codemap: ${OUTPUT} is stale; run \`npm run codemap\`.`);
      return 1;
    }
    if (problems.length > 0) return 1;
    console.log(`build-codemap: ${OUTPUT} is current.`);
    return 0;
  }
  writeFileSync(file, output);
  console.log(`build-codemap: wrote ${OUTPUT}.`);
  return problems.length > 0 ? 1 : 0;
}

if (import.meta.main) process.exitCode = main();
