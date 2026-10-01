/**
 * The `.jsails/index.json` code index, projected from a snapshot: the routes,
 * models, server components and autoload modules introspection reads
 * without importing the app. Its fingerprint is the snapshot's, so core's
 * `readCodeIndex` recomputes the same value over an unchanged tree.
 */

import type { CodeIndex, ExtractedModel } from 'jsails/build';

import type { ProjectSnapshot } from '../project-index/project-index.js';

type IndexedModel = CodeIndex['models'][number];
type IndexedField = IndexedModel['fields'][number];

function indexField(field: ExtractedModel['fields'][number]): IndexedField {
  return {
    field: field.field,
    name: field.name,
    kind: field.kind,
    ...(field.nullable ? { nullable: true } : {}),
    ...(field.field === 'relation' ? { target: field.target } : {}),
  };
}

function indexModel(model: ExtractedModel): IndexedModel {
  return {
    className: model.className,
    tableName: model.tableName,
    fields: model.fields.map(indexField),
  };
}

/**
 * The code index of `snapshot`, at index format `version`.
 *
 * @internal
 */
export function codeIndexOf(snapshot: ProjectSnapshot, version: number): CodeIndex {
  return {
    version,
    fingerprint: snapshot.fingerprint,
    routes: snapshot.routes,
    models: snapshot.models.map(indexModel),
    components: snapshot.components.map((component) => ({
      id: component.id,
      exportName: component.exportName,
      relative: component.file,
    })),
    modules: snapshot.autoload,
  };
}
