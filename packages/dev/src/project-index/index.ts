/**
 * The project index: per-file facts (content hash, parsed autoload exports,
 * extracted model) cached by path, and a snapshot derived purely from them and
 * the path set (`classifyPath` decides what each path is), so an index kept
 * current with `update` equals a fresh scan of the same tree. Every conflict
 * is a diagnostic naming each file involved.
 */

export {
  createProjectIndex,
  type IndexChange,
  type IndexDiagnostic,
  type IndexedAutoloadModule,
  type IndexedComponentFile,
  type IndexedIsland,
  type IndexedNamedFile,
  type IndexedRouteFile,
  type IndexedSfcFile,
  type ProjectIndex,
  type ProjectSnapshot,
} from './project-index.js';
