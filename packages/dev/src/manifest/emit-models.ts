/**
 * The model registry module, `virtual:jsails/models`.
 *
 * Pure data: one `defineAppModel(Class, inferred)` call per model the build
 * inferred, importing each class from its source module, and `models`, the
 * list of every model the application declares. No lowering logic lives in
 * generated code. A relation to a class the index did not find is left to the
 * model's options, the only case in which the index lets one through.
 */

import { relative, resolve } from 'node:path';

import {
  loadBuildToolkit,
  type ExtractedColumn,
  type ExtractedModel,
  type ExtractedRelation,
} from 'jsails/build';

import { projectSpecifier, quote } from './specifiers.js';

/**
 * Render the registry of `models`, whose files lie below `rootDir`.
 *
 * @internal
 */
export async function emitModelsRegistry(
  models: readonly ExtractedModel[],
  rootDir: string,
): Promise<string> {
  // An app without models need not depend on the data layer.
  if (models.length === 0) return 'export const models = [];\n';
  const { DEFAULT_STRING_LENGTH, toPosixId } = await loadBuildToolkit();
  const imports = new Map<string, string>();
  for (const model of models) {
    const from = quote(
      projectSpecifier(toPosixId(relative(rootDir, resolve(rootDir, model.file)))),
    );
    const { className, exportName } = model;
    const name =
      exportName === 'default'
        ? className
        : exportName === className
          ? `{ ${className} }`
          : `{ ${exportName} as ${className} }`;
    imports.set(className, `import ${name} from ${from};`);
  }
  const inferred = models.filter((model) => !model.defined);
  const usesColumn = inferred.some((model) =>
    model.fields.some((field) => field.field === 'column'),
  );
  const names = [
    ...(usesColumn ? ['column'] : []),
    ...(inferred.length > 0 ? ['defineAppModel'] : []),
  ];
  const runtime =
    names.length === 0 ? '' : `import { ${names.join(', ')} } from '@jsails/database/model';\n`;
  const classes = [...imports]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, line]) => line)
    .join('\n');
  const calls = inferred
    .map((model) => `${emitModelCall(model, imports, DEFAULT_STRING_LENGTH)}\n\n`)
    .join('');
  const list = models.map((model) => `  ${model.className},\n`).join('');
  return `${runtime}${classes}\n\n${calls}export const models = [\n${list}];\n`;
}

/** Emit one inferred column: `column.string(255, { nullable: true })`. */
function emitColumn(field: ExtractedColumn, stringLength: number): string {
  const options = [
    ...(field.nullable ? ['nullable: true'] : []),
    ...(field.enum === undefined ? [] : [`enum: [${field.enum.map(quote).join(', ')}]`]),
  ];
  const args = [
    ...(field.kind === 'string' ? [String(stringLength)] : []),
    ...(field.kind === 'binary' && options.length > 0 ? ['undefined'] : []),
    ...(options.length === 0 ? [] : [`{ ${options.join(', ')} }`]),
  ];
  return `    ${field.name}: column.${field.kind}(${args.join(', ')}),\n`;
}

/** Emit one inferred relation; its target is a thunk, so import cycles resolve. */
function emitRelation(field: ExtractedRelation): string {
  const parts = [`kind: ${quote(field.kind)}`, `target: () => ${field.target}`];
  if (field.nullable) parts.push('nullable: true');
  if (field.inverse !== undefined) parts.push(`inverse: ${quote(field.inverse)}`);
  return `    ${field.name}: { ${parts.join(', ')} },\n`;
}

/** Emit one `defineAppModel(Class, { ... })` call. */
function emitModelCall(
  model: ExtractedModel,
  known: ReadonlyMap<string, string>,
  stringLength: number,
): string {
  const columns: string[] = [];
  const relations: string[] = [];
  for (const field of model.fields) {
    if (field.field === 'column') columns.push(emitColumn(field, stringLength));
    else if (known.has(field.target)) relations.push(emitRelation(field));
  }
  const block = (name: string, lines: readonly string[]): string =>
    lines.length === 0 ? `  ${name}: {},\n` : `  ${name}: {\n${lines.join('')}  },\n`;
  return (
    `defineAppModel(${model.className}, {\n` +
    `  table: ${quote(model.tableName)},\n` +
    block('columns', columns) +
    block('relations', relations) +
    (model.nullable.length === 0
      ? ''
      : `  nullable: [${model.nullable.map(quote).join(', ')}],\n`) +
    '});'
  );
}
