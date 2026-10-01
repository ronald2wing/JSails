/**
 * `.jsails` is the default view format (sfc-plan §6): no new view is written
 * as TSX or `h()` calls.
 *
 * A view source is a `.ts`/`.tsx` file (or its `.template`) under a starter's
 * `pages/`, `ui/`, `components/` or `islands/`, under the docs site's `pages/`
 * or `client/islands/`, or under any package's `src/`, that holds JSX or calls
 * `h` or `createElement` imported from `preact` (one function under two
 * names), found by an oxc parse. Each is either on the permanent list below,
 * one file per entry with the reason it stays code (a renderer driven by data
 * or a schema, a ProseMirror view, a framework island), or listed in
 * `scripts/expected-failures/sfc-default.json` with the package that
 * converts it, which only shrinks. An entry of either that names no view
 * source fails too, so neither list outlives its reason.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadParser } from '../api-report.mjs';
import { readGateLedger, ratchet } from '../expected-failures.mjs';
import { repoPath, workspaceDirs } from '../workspaces.mjs';

export const name = 'sfc-default';
export const description =
  '.jsails is the default view format: views in TSX or h() are allow-listed or may only shrink';
export const needsBuild = false;

/**
 * The views that stay code (sfc-plan §6.6): each builds its markup from data
 * or a schema at run time, which a template cannot express, drives a
 * library's own DOM, or is no view at all.
 */
export const STAYS = Object.freeze([
  Object.freeze({
    path: 'packages/admin/src/forms.ts',
    reason:
      'they dispatch on runtime field descriptors and build attribute objects and child arrays in code; a template would only wrap helper calls',
  }),
  Object.freeze({
    path: 'packages/admin/src/relation-manager.ts',
    reason:
      'they dispatch on runtime field descriptors and build attribute objects and child arrays in code; a template would only wrap helper calls',
  }),
  Object.freeze({
    path: 'packages/admin/src/resource/cell-format.ts',
    reason:
      'they dispatch on runtime field descriptors and build attribute objects and child arrays in code; a template would only wrap helper calls',
  }),
  Object.freeze({
    path: 'packages/admin/src/resource/form-inputs.ts',
    reason:
      'they dispatch on runtime field descriptors and build attribute objects and child arrays in code; a template would only wrap helper calls',
  }),
  Object.freeze({
    path: 'packages/admin/src/resource/grouping.ts',
    reason:
      'they dispatch on runtime field descriptors and build attribute objects and child arrays in code; a template would only wrap helper calls',
  }),
  Object.freeze({
    path: 'packages/admin/src/resource/render-form.ts',
    reason:
      'they dispatch on runtime field descriptors and build attribute objects and child arrays in code; a template would only wrap helper calls',
  }),
  Object.freeze({
    path: 'packages/admin/src/resource/render-list.ts',
    reason:
      'they dispatch on runtime field descriptors and build attribute objects and child arrays in code; a template would only wrap helper calls',
  }),
  Object.freeze({
    path: 'packages/admin/src/resource/render-repeater.ts',
    reason:
      'they dispatch on runtime field descriptors and build attribute objects and child arrays in code; a template would only wrap helper calls',
  }),
  Object.freeze({
    path: 'packages/admin/src/responses.ts',
    reason:
      'they dispatch on runtime field descriptors and build attribute objects and child arrays in code; a template would only wrap helper calls',
  }),
  Object.freeze({
    path: 'packages/admin/src/tabs.ts',
    reason:
      'they dispatch on runtime field descriptors and build attribute objects and child arrays in code; a template would only wrap helper calls',
  }),
  Object.freeze({
    path: 'packages/admin/src/wizard.ts',
    reason:
      'they dispatch on runtime field descriptors and build attribute objects and child arrays in code; a template would only wrap helper calls',
  }),
  Object.freeze({
    path: 'packages/admin/src/routes/actions.ts',
    reason: 'route handlers that answer with the views above, not views',
  }),
  Object.freeze({
    path: 'packages/admin/src/routes/pages.ts',
    reason: 'route handlers that answer with the views above, not views',
  }),
  Object.freeze({
    path: 'packages/editor/src/preact/editor.tsx',
    reason: 'owns its DOM imperatively: the ProseMirror mount',
  }),
  Object.freeze({
    path: 'website/client/islands/search.tsx',
    reason:
      'imperative async: a dynamic Pagefind import, debounced effects and keyboard handling around one element',
  }),
]);

/** The view directories of a starter, and the docs site's. */
const STARTER_VIEW_DIRS = Object.freeze(['pages', 'ui', 'components', 'islands']);
const WEBSITE_VIEW_DIRS = Object.freeze(['pages', 'client/islands']);

/** Directory names no view source lives below. */
const SKIPPED_DIRS = new Set(['node_modules', 'dist', '.jsails']);

/** The parser language of a source path, or `undefined` when it is not TypeScript. */
function languageOf(path) {
  const base = path.endsWith('.template') ? path.slice(0, -'.template'.length) : path;
  if (base.endsWith('.d.ts')) return undefined;
  if (base.endsWith('.tsx')) return 'tsx';
  if (base.endsWith('.ts')) return 'ts';
  return undefined;
}

/** Every TypeScript source below `dir`, as absolute paths. */
function sourcesBelow(dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(join(current, entry.name));
      } else if (entry.isFile() && languageOf(entry.name) !== undefined) {
        files.push(join(current, entry.name));
      }
    }
  };
  walk(dir);
  return files;
}

/** The directories the gate reads: every starter's view directories, the site's, every package's `src/`. */
export function viewRoots(root) {
  const templates = join(root, 'core', 'templates');
  const starters = existsSync(templates)
    ? readdirSync(templates, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .flatMap((entry) => STARTER_VIEW_DIRS.map((dir) => join(templates, entry.name, dir)))
    : [];
  const packages = workspaceDirs(root)
    .filter((dir) => repoPath(dir, root).startsWith('packages/'))
    .map((dir) => join(dir, 'src'));
  return [...starters, ...WEBSITE_VIEW_DIRS.map((dir) => join(root, 'website', dir)), ...packages];
}

/** The local names a module binds `h` or `createElement` of `preact` to. */
function preactFactories(program) {
  const names = new Set();
  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration' || statement.source.value !== 'preact') continue;
    if (statement.importKind === 'type') continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type !== 'ImportSpecifier' || specifier.importKind === 'type') continue;
      const imported =
        specifier.imported.type === 'Identifier'
          ? specifier.imported.name
          : specifier.imported.value;
      if (imported === 'h' || imported === 'createElement') names.add(specifier.local.name);
    }
  }
  return names;
}

/** Whether `node` (an AST subtree) holds JSX or a call of one of `factories`. */
function holdsView(node, factories) {
  if (Array.isArray(node)) return node.some((child) => holdsView(child, factories));
  if (node === null || typeof node !== 'object') return false;
  if (node.type === 'JSXElement' || node.type === 'JSXFragment') return true;
  if (
    node.type === 'CallExpression' &&
    node.callee.type === 'Identifier' &&
    factories.has(node.callee.name)
  ) {
    return true;
  }
  for (const key in node) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    if (holdsView(node[key], factories)) return true;
  }
  return false;
}

/** Whether TypeScript `source` at `path` is a view written in code; `parse` is oxc's `parseSync`. */
export function isCodeView(source, path, parse) {
  const lang = languageOf(path);
  if (lang === undefined) return false;
  const { program, errors } = parse(path, source, { lang, sourceType: 'module' });
  if (errors.length > 0) {
    throw new Error(`${path} does not parse: ${errors[0]?.message ?? 'syntax error'}`);
  }
  return holdsView(program.body, preactFactories(program));
}

/** The repository paths of every view written in code, sorted. */
export async function codeViews(root, parse) {
  const parseSync = parse ?? (await loadParser(root));
  const views = [];
  for (const dir of viewRoots(root)) {
    for (const file of sourcesBelow(dir)) {
      const path = repoPath(file, root);
      if (isCodeView(readFileSync(file, 'utf8'), path, parseSync)) views.push(path);
    }
  }
  return views.sort();
}

/** The gate's failures for the views found, the permanent list, and the ledger's ids. */
export function judge(views, stays, ledger) {
  const failures = stays
    .filter((entry) => !views.includes(entry.path))
    .map((entry) => `${entry.path} is on the permanent list but is no view in code; remove it`);
  const listed = views.filter((path) => !stays.some((entry) => entry.path === path));
  const { unlisted, fixed } = ratchet(ledger, listed);
  failures.push(
    ...unlisted.map(
      (path) =>
        `${path} is a view in TSX or h(); write it as a .jsails component (or list why it stays in STAYS)`,
    ),
    ...fixed.map(
      (path) => `fixed: ${path} is no longer a view in code; remove it from sfc-default.json`,
    ),
  );
  return failures;
}

export async function run({ repoRoot }) {
  return judge(await codeViews(repoRoot), STAYS, readGateLedger(name, { root: repoRoot }));
}
