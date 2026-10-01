/**
 * The build manifest module, `virtual:jsails/manifest`: the one place the
 * runtime learns which project modules exist.
 *
 * The server environment's entry is built to `dist/manifest.js`, beside the
 * modules it imports, and core's `builtProjectLoader` imports that. Every
 * project module the runtime may load is one literal `import()` thunk in
 * `modules`, keyed by its project-relative source id; the lists (`pages`,
 * `api`, `jobs`, `commands`, `components`) and `hooks` point into it by id.
 * The module imports nothing until a thunk runs, so listing a command or a
 * route costs one small file. Output is deterministic: the same snapshot emits
 * the same bytes.
 */

import type { ProjectSnapshot } from '../project-index/project-index.js';
import { projectSpecifier, quote } from './specifiers.js';

/**
 * The id the model registry module is imported by.
 *
 * @internal
 */
export const MODELS_MODULE = 'virtual:jsails/models';

/**
 * Render the manifest module for `snapshot`.
 *
 * @internal
 */
export function emitAppManifest(snapshot: ProjectSnapshot): string {
  const components = snapshot.components.filter((component) => component.importable);
  const ids = new Set<string>([
    ...snapshot.pages.map((entry) => entry.file),
    ...snapshot.api.map((entry) => entry.file),
    ...snapshot.jobs.map((entry) => entry.file),
    ...snapshot.commands.map((entry) => entry.file),
    ...components.map((entry) => entry.file),
    ...Object.values(snapshot.hooks),
    ...snapshot.appModules,
  ]);
  const modules = [...ids]
    .sort()
    .map((id) => `    ${quote(id)}: () => import(${quote(projectSpecifier(id))}),`);
  const routeList = (entries: readonly { path: string; file: string }[]): string =>
    entries.length === 0
      ? '[]'
      : `[\n${entries.map((entry) => `    { path: ${quote(entry.path)}, file: ${quote(entry.file)} },`).join('\n')}\n  ]`;
  const namedList = (entries: readonly { name: string; file: string }[]): string =>
    entries.length === 0
      ? '[]'
      : `[\n${entries.map((entry) => `    { name: ${quote(entry.name)}, file: ${quote(entry.file)} },`).join('\n')}\n  ]`;
  const componentList =
    components.length === 0
      ? '[]'
      : `[\n${components
          .map(
            (entry) =>
              `    { id: ${quote(entry.id)}, file: ${quote(entry.file)}, exportName: ${quote(entry.exportName)} },`,
          )
          .join('\n')}\n  ]`;
  const hooks = Object.entries(snapshot.hooks)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, file]) => `${name}: ${quote(file)}`);
  const lines = [
    'export default {',
    '  version: 1,',
    modules.length === 0 ? '  modules: {},' : `  modules: {\n${modules.join('\n')}\n  },`,
    `  pages: ${routeList(snapshot.pages)},`,
    `  api: ${routeList(snapshot.api)},`,
    `  jobs: ${namedList(snapshot.jobs)},`,
    `  commands: ${namedList(snapshot.commands)},`,
    `  components: ${componentList},`,
    ...(snapshot.models.length === 0 ? [] : [`  models: () => import(${quote(MODELS_MODULE)}),`]),
    hooks.length === 0 ? '  hooks: {},' : `  hooks: { ${hooks.join(', ')} },`,
    '};',
    '',
  ];
  return lines.join('\n');
}
