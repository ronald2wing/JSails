/**
 * Model extraction: the ModelSpec an app model's class declares.
 *
 * A model is an exported class extending `ApplicationRecord` whose `declare`
 * fields state the shape of its records:
 *
 * ```ts
 * export class Post extends ApplicationRecord {
 *   static readonly model = { columns: { body: column.text() } } satisfies ModelOptions<Post>;
 *   declare title: string;
 *   declare body: string | null;
 *   declare author: Relation<Author>;      // belongsTo
 *   declare comments: Relation<Comment[]>; // hasMany, through Comment.post
 * }
 * ```
 *
 * Types are erased at runtime, so the build reads them from source and the
 * generated registry passes the result to `defineAppModel`
 * (`@jsails/database/model`), which merges the class's `static model` options
 * over it. The options are code (they hold thunks, hooks and data contracts),
 * so extraction reads only which fields they name, never their values.
 *
 * Inference: `string` is `string(255)`, `number` `integer`, `bigint` `bigint`,
 * `boolean` `boolean`, `Date` `timestamp`, `Uint8Array` `binary`, a union of
 * string literals a `string(255)` with that `enum`; `T | null` is nullable.
 * `Relation<T>` is a `belongsTo`, nullable for `Relation<T | null>`, and
 * `Relation<T[]>` a `hasMany` whose inverse is the model's name (`post`).
 * `id: number` is the generated key, which every spec has anyway. Anything
 * else is an `unresolved_model` diagnostic unless the options name the field,
 * and then all the type still says is whether it takes `null`. A
 * self-referential `hasMany` the options do not name is
 * `ambiguous_relation`, since its type says nothing about which relation it
 * inverts. Nothing is guessed.
 *
 * A class the same module passes to `defineModel` itself, and an exported
 * `defineTable(...)` or `defineModel(...)` constant, is registered as it is.
 *
 * Pure: no module is imported and no file is read.
 */

import { basename } from 'node:path';

import { classNameFromFile, MODEL_DECLARATIONS, snakeCase } from './conventions.js';
import type { CompilerErrorCode } from './errors.js';
import { asNode, asNodeArray, nodeName, parseModule, type EstreeNode } from './estree.js';

/** The length of a `string` column whose options state none. */
export const DEFAULT_STRING_LENGTH = 255;

/** A column kind inference can produce. */
export type InferredKind = 'string' | 'integer' | 'bigint' | 'boolean' | 'timestamp' | 'binary';

/**
 * A field read as a column.
 *
 * @internal
 */
export interface ExtractedColumn {
  readonly field: 'column';
  readonly name: string;
  readonly kind: InferredKind;
  readonly nullable: boolean;
  /** The values of a string-literal union. */
  readonly enum?: readonly string[];
  readonly start: number;
  readonly end: number;
}

/**
 * A field read as a relation.
 *
 * @internal
 */
export interface ExtractedRelation {
  readonly field: 'relation';
  readonly name: string;
  readonly kind: 'belongsTo' | 'hasMany';
  /** The target class, as written. */
  readonly target: string;
  readonly nullable: boolean;
  /** The inverse of a `hasMany`; absent for a self-reference, whose options state it. */
  readonly inverse?: string;
  /** Whether the class's options name this relation, and so may replace it. */
  readonly overridden: boolean;
  readonly start: number;
  readonly end: number;
}

/** One derived field of a model. */
export type ExtractedField = ExtractedColumn | ExtractedRelation;

/**
 * A derived model.
 *
 * @internal
 */
export interface ExtractedModel {
  /** The class or constant name, e.g. `Post`; the registry sorts by it. */
  readonly className: string;
  /** The name the module exports it under (`default` for a default export). */
  readonly exportName: string;
  /** The source module, as passed to {@link extractModels}. */
  readonly file: string;
  /**
   * The table: the options' or spec's `table` when it is a string literal,
   * else the class name in snake_case.
   */
  readonly tableName: string;
  /**
   * Whether the module defines the model itself (`defineModel`,
   * `defineTable`); the registry then only lists it.
   */
  readonly defined: boolean;
  /** The inferred fields, in declaration order; none when `defined`. */
  readonly fields: readonly ExtractedField[];
  /**
   * The fields whose columns the options declare, no column being inferred
   * from their type, that take `null`.
   */
  readonly nullable: readonly string[];
}

/**
 * Records a diagnostic. The caller owns the rendering; the arguments pin it
 * to the exact field rather than the whole file.
 */
export interface ModelReporter {
  (code: CompilerErrorCode, message: string, subject: string, start: number, end: number): void;
}

/**
 * Extract every model a module declares, in source order. A module that does
 * not parse reports `unparseable` and has none; `fileName` selects the parser
 * language and names an anonymous default-exported class.
 */
export function extractModels(
  source: string,
  fileName: string,
  report: ModelReporter,
): readonly ExtractedModel[] {
  let program: EstreeNode;
  try {
    program = parseModule(source, fileName, { fallbackExtension: '.ts' });
  } catch {
    report('unparseable', 'model source could not be parsed', basename(fileName), 0, 0);
    return [];
  }
  const statements = asNodeArray(program.body);
  const exported = exportedNames(statements);
  const definitions = definedClasses(statements);
  const models: ExtractedModel[] = [];

  for (const statement of statements) {
    const isDefault = statement.type === 'ExportDefaultDeclaration';
    const declaration =
      isDefault || statement.type === 'ExportNamedDeclaration'
        ? asNode(statement.declaration)
        : statement;
    if (declaration === undefined) continue;
    if (declaration.type === 'VariableDeclaration') {
      models.push(...definedConstants(declaration, exported, fileName));
      continue;
    }
    if (declaration.type !== 'ClassDeclaration' || declaration.abstract === true) continue;
    const isRecord = nodeName(asNode(declaration.superClass)) === MODEL_DECLARATIONS.base;
    const localName = nodeName(asNode(declaration.id));
    const call = localName === undefined ? undefined : definitions.get(localName);
    if (!isRecord && call === undefined) continue;

    const className = localName ?? classNameFromFile(fileName);
    const exportName = isDefault ? 'default' : exported.get(className);
    if (exportName === undefined) {
      report(
        'unresolved_model',
        `model '${className}' is not exported`,
        className,
        declaration.start,
        declaration.end,
      );
      continue;
    }
    const base = { className, exportName, file: fileName };
    if (call !== undefined) {
      const table = literalTable(asNode(asNodeArray(call.arguments)[1]));
      models.push(
        Object.freeze({
          ...base,
          tableName: table ?? snakeCase(className),
          defined: true,
          fields: Object.freeze([]),
          nullable: Object.freeze([]),
        }),
      );
      continue;
    }
    models.push(
      Object.freeze({ ...base, defined: false, ...readClass(declaration, className, report) }),
    );
  }
  return Object.freeze(models);
}

/* ------------------------------------------------------------------ */
/*  Module scan                                                        */
/* ------------------------------------------------------------------ */

/** Each exported local name and the name it is exported under. */
function exportedNames(statements: readonly EstreeNode[]): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const statement of statements) {
    if (statement.type === 'ExportDefaultDeclaration') {
      const local = nodeName(asNode(statement.declaration));
      if (local !== undefined) names.set(local, 'default');
      continue;
    }
    if (statement.type !== 'ExportNamedDeclaration' || asNode(statement.source) !== undefined) {
      continue;
    }
    for (const specifier of asNodeArray(statement.specifiers)) {
      const local = nodeName(asNode(specifier.local));
      const name = nodeName(asNode(specifier.exported));
      if (local !== undefined && name !== undefined) names.set(local, name);
    }
    const declaration = asNode(statement.declaration);
    const own = nodeName(asNode(declaration?.id));
    if (own !== undefined) names.set(own, own);
    for (const declarator of asNodeArray(declaration?.declarations)) {
      const name = nodeName(asNode(declarator.id));
      if (name !== undefined) names.set(name, name);
    }
  }
  return names;
}

/** The `defineModel(...)`/`defineTable(...)` call an expression is, if it is one. */
function definitionCall(
  node: EstreeNode | undefined,
): { readonly name: string; readonly call: EstreeNode } | undefined {
  const call = unwrap(node);
  if (call?.type !== 'CallExpression') return undefined;
  const name = nodeName(asNode(call.callee));
  return name === MODEL_DECLARATIONS.model || name === MODEL_DECLARATIONS.table
    ? { name, call }
    : undefined;
}

/** The classes the module's own top-level `defineModel(Class, …)` statements define. */
function definedClasses(statements: readonly EstreeNode[]): ReadonlyMap<string, EstreeNode> {
  const calls = new Map<string, EstreeNode>();
  for (const statement of statements) {
    if (statement.type !== 'ExpressionStatement') continue;
    const definition = definitionCall(asNode(statement.expression));
    if (definition?.name !== MODEL_DECLARATIONS.model) continue;
    const target = nodeName(asNode(asNodeArray(definition.call.arguments)[0]));
    if (target !== undefined) calls.set(target, definition.call);
  }
  return calls;
}

/** The exported constants of a declaration initialized with a definition call. */
function definedConstants(
  declaration: EstreeNode,
  exported: ReadonlyMap<string, string>,
  file: string,
): ExtractedModel[] {
  const models: ExtractedModel[] = [];
  for (const declarator of asNodeArray(declaration.declarations)) {
    const className = nodeName(asNode(declarator.id));
    const definition = definitionCall(asNode(declarator.init));
    const exportName = className === undefined ? undefined : exported.get(className);
    if (className === undefined || definition === undefined || exportName === undefined) continue;
    const spec = asNodeArray(definition.call.arguments)[
      definition.name === MODEL_DECLARATIONS.table ? 0 : 1
    ];
    models.push(
      Object.freeze({
        className,
        exportName,
        file,
        tableName: literalTable(asNode(spec)) ?? snakeCase(className),
        defined: true,
        fields: Object.freeze([]),
        nullable: Object.freeze([]),
      }),
    );
  }
  return models;
}

/* ------------------------------------------------------------------ */
/*  The options                                                        */
/* ------------------------------------------------------------------ */

/** The expression under `satisfies`, `as`, `!` and parentheses. */
function unwrap(node: EstreeNode | undefined): EstreeNode | undefined {
  let current = node;
  while (
    current !== undefined &&
    (current.type === 'TSSatisfiesExpression' ||
      current.type === 'TSAsExpression' ||
      current.type === 'TSNonNullExpression' ||
      current.type === 'ParenthesizedExpression')
  ) {
    current = asNode(current.expression);
  }
  return current;
}

/** A set of keys, or `open` when the source does not spell them all out. */
interface KeySet {
  readonly keys: ReadonlySet<string>;
  readonly open: boolean;
}

const NO_KEYS: KeySet = Object.freeze({ keys: new Set<string>(), open: false });
const ANY_KEY: KeySet = Object.freeze({ keys: new Set<string>(), open: true });

function propertyKey(property: EstreeNode): string | undefined {
  if (property.computed === true) return undefined;
  const key = asNode(property.key);
  return nodeName(key) ?? (typeof key?.value === 'string' ? key.value : undefined);
}

/** The value of `name` in an object literal, or `undefined`. */
function objectValue(object: EstreeNode | undefined, name: string): EstreeNode | undefined {
  for (const property of asNodeArray(object?.properties)) {
    if (property.type === 'Property' && propertyKey(property) === name) {
      return asNode(property.value);
    }
  }
  return undefined;
}

function keysOf(node: EstreeNode | undefined): KeySet {
  const object = unwrap(node);
  if (object === undefined) return NO_KEYS;
  if (object.type !== 'ObjectExpression') return ANY_KEY;
  const keys = new Set<string>();
  let open = false;
  for (const property of asNodeArray(object.properties)) {
    const key = property.type === 'Property' ? propertyKey(property) : undefined;
    if (key === undefined) open = true;
    else keys.add(key);
  }
  return { keys, open };
}

/** The `table` string literal of an object literal, when it has one. */
function literalTable(node: EstreeNode | undefined): string | undefined {
  const value = unwrap(objectValue(unwrap(node), 'table'))?.value;
  return typeof value === 'string' ? value : undefined;
}

/** What a class's `static model` names, as far as its source says. */
interface NamedOptions {
  readonly table: string | undefined;
  readonly columns: KeySet;
  readonly relations: KeySet;
  readonly attachments: KeySet;
}

const NO_OPTIONS: NamedOptions = Object.freeze({
  table: undefined,
  columns: NO_KEYS,
  relations: NO_KEYS,
  attachments: NO_KEYS,
});

function readOptions(value: EstreeNode | undefined): NamedOptions {
  const object = unwrap(value);
  if (object === undefined) return NO_OPTIONS;
  // Options built elsewhere, or spread in: any field may be one they name.
  if (keysOf(object).open) {
    return {
      table: literalTable(object),
      columns: ANY_KEY,
      relations: ANY_KEY,
      attachments: ANY_KEY,
    };
  }
  return {
    table: literalTable(object),
    columns: keysOf(objectValue(object, 'columns')),
    relations: keysOf(objectValue(object, 'relations')),
    attachments: keysOf(objectValue(object, 'attachments')),
  };
}

/* ------------------------------------------------------------------ */
/*  The class                                                          */
/* ------------------------------------------------------------------ */

function isProperty(member: EstreeNode): boolean {
  return member.type === 'PropertyDefinition' || member.type === 'AccessorProperty';
}

function readClass(
  classNode: EstreeNode,
  className: string,
  report: ModelReporter,
): Pick<ExtractedModel, 'tableName' | 'fields' | 'nullable'> {
  const members = asNodeArray(asNode(classNode.body)?.body).filter(isProperty);
  const model = members.find(
    (member) => member.static === true && nodeName(asNode(member.key)) === 'model',
  );
  const options = readOptions(asNode(model?.value));
  const fields: ExtractedField[] = [];
  const nullable: string[] = [];
  for (const member of members) {
    if (member.static === true || asNode(member.key)?.type === 'PrivateIdentifier') continue;
    const field = readField(member, className, options, report);
    if (typeof field === 'string') nullable.push(field);
    else if (field !== undefined) fields.push(field);
  }
  return {
    tableName: options.table ?? snakeCase(className),
    fields: Object.freeze(fields),
    nullable: Object.freeze(nullable),
  };
}

/** A property name a spec accepts (`PROPERTY_NAME` in `@jsails/database`). */
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9]*$/;

/** The field a member declares, or the name of a nullable one whose column is the options'. */
function readField(
  member: EstreeNode,
  className: string,
  options: NamedOptions,
  report: ModelReporter,
): ExtractedField | string | undefined {
  const name = propertyKey(member);
  const refuse = (code: CompilerErrorCode, message: string): undefined => {
    report(code, message, name ?? className, member.start, member.end);
    return undefined;
  };
  if (name === undefined || !FIELD_NAME.test(name)) {
    return refuse('invalid_name', `model '${className}' has a field that is not a plain name`);
  }
  if (asNodeArray(member.decorators).length > 0) {
    return refuse(
      'unresolved_model',
      `field '${name}' has a decorator; state its options in 'static readonly model'`,
    );
  }
  if (member.declare !== true) {
    return refuse('unresolved_model', `field '${name}' of a model must be a 'declare' field`);
  }
  if (options.attachments.keys.has(name)) return undefined;

  const type = readType(asNode(asNode(member.typeAnnotation)?.typeAnnotation));
  const named = (set: KeySet): boolean => set.open || set.keys.has(name);
  const at = { name, start: member.start, end: member.end };
  if (type.kind === 'column') {
    if (name === 'id') {
      // The generated key, unless the options declare the column.
      if (options.columns.keys.has(name) || type.column === 'integer') return undefined;
    } else {
      return Object.freeze({
        field: 'column',
        ...at,
        kind: type.column,
        nullable: type.nullable,
        ...(type.enum === undefined ? {} : { enum: type.enum }),
      });
    }
  }
  if (type.kind === 'model' && !options.columns.keys.has(name)) {
    const overridden = named(options.relations);
    if (!type.many) {
      return Object.freeze({
        field: 'relation',
        ...at,
        kind: 'belongsTo',
        target: type.target,
        nullable: type.nullable,
        overridden,
      });
    }
    const self = type.target === className;
    if (self && !overridden) {
      return refuse(
        'ambiguous_relation',
        `field '${name}' is a self-referential hasMany; state its inverse in 'static readonly model'`,
      );
    }
    return Object.freeze({
      field: 'relation',
      ...at,
      kind: 'hasMany',
      target: type.target,
      nullable: false,
      ...(self ? {} : { inverse: lowerFirst(className) }),
      overridden,
    });
  }
  if (named(options.columns) || named(options.relations) || options.attachments.open) {
    return named(options.columns) && type.nullable ? name : undefined;
  }
  return refuse(
    'unresolved_model',
    `field '${name}' has a type no column is inferred from; declare it under 'columns' or 'relations' in 'static readonly model'`,
  );
}

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

type ReadType =
  | {
      readonly kind: 'column';
      readonly column: InferredKind;
      readonly nullable: boolean;
      readonly enum?: readonly string[];
    }
  | {
      readonly kind: 'model';
      readonly target: string;
      readonly many: boolean;
      readonly nullable: boolean;
    }
  | { readonly kind: 'unknown'; readonly nullable: boolean };

const UNKNOWN: ReadType = Object.freeze({ kind: 'unknown', nullable: false });
const UNKNOWN_OR_NULL: ReadType = Object.freeze({ kind: 'unknown', nullable: true });

const KEYWORDS: Readonly<Record<string, InferredKind>> = Object.freeze({
  TSStringKeyword: 'string',
  TSNumberKeyword: 'integer',
  TSBigIntKeyword: 'bigint',
  TSBooleanKeyword: 'boolean',
});

const VALUE_TYPES: ReadonlyMap<string, InferredKind> = new Map([
  ['Date', 'timestamp'],
  ['Uint8Array', 'binary'],
]);

function readType(type: EstreeNode | undefined): ReadType {
  if (type === undefined) return UNKNOWN;
  if (type.type === 'TSParenthesizedType') return readType(asNode(type.typeAnnotation));
  if (type.type === 'TSUnionType') return readUnion(asNodeArray(type.types));
  const related = typeArgument(type, ['Relation']);
  if (related !== undefined) return readRelation(related);
  const keyword = KEYWORDS[type.type];
  if (keyword !== undefined) return { kind: 'column', column: keyword, nullable: false };
  const literal = stringLiteral(type);
  if (literal !== undefined) {
    return { kind: 'column', column: 'string', nullable: false, enum: Object.freeze([literal]) };
  }
  const name = simpleTypeName(type);
  const value = name === undefined ? undefined : VALUE_TYPES.get(name);
  return value === undefined ? UNKNOWN : { kind: 'column', column: value, nullable: false };
}

/** What `Relation<...>` holds: a model, a model or `null`, or an array of one. */
function readRelation(type: EstreeNode): ReadType {
  if (type.type === 'TSParenthesizedType') {
    const inner = asNode(type.typeAnnotation);
    return inner === undefined ? UNKNOWN : readRelation(inner);
  }
  const element = arrayElement(type);
  if (element !== undefined) {
    const target = modelName(element);
    return target === undefined ? UNKNOWN : { kind: 'model', target, many: true, nullable: false };
  }
  const members = type.type === 'TSUnionType' ? asNodeArray(type.types) : [type];
  const types = members.filter((member) => member.type !== 'TSNullKeyword');
  const target = types.length === 1 && types[0] !== undefined ? modelName(types[0]) : undefined;
  return target === undefined
    ? UNKNOWN
    : { kind: 'model', target, many: false, nullable: types.length < members.length };
}

/** `T | null`, or a union of string literals, with or without `null`; of another, only its `null`. */
function readUnion(members: readonly EstreeNode[]): ReadType {
  const types = members.filter((member) => member.type !== 'TSNullKeyword');
  const nullable = types.length < members.length;
  const literals = types.map(stringLiteral);
  if (literals.length > 0 && literals.every((literal) => literal !== undefined)) {
    return { kind: 'column', column: 'string', nullable, enum: Object.freeze(literals) };
  }
  const read = types.map(readType);
  const [only] = read;
  if (read.length === 1 && only?.kind === 'column') return { ...only, nullable: true };
  return nullable || read.some((type) => type.nullable) ? UNKNOWN_OR_NULL : UNKNOWN;
}

function stringLiteral(type: EstreeNode): string | undefined {
  if (type.type !== 'TSLiteralType') return undefined;
  const value = asNode(type.literal)?.value;
  return typeof value === 'string' ? value : undefined;
}

/** The element of `T[]`, `readonly T[]`, `Array<T>` and `ReadonlyArray<T>`. */
function arrayElement(type: EstreeNode): EstreeNode | undefined {
  if (type.type === 'TSArrayType') return asNode(type.elementType);
  if (type.type === 'TSTypeOperator' && type.operator === 'readonly') {
    const operand = asNode(type.typeAnnotation);
    return operand === undefined ? undefined : arrayElement(operand);
  }
  return typeArgument(type, ['Array', 'ReadonlyArray']);
}

/** The only type argument of a generic reference to one of `names`. */
function typeArgument(type: EstreeNode, names: readonly string[]): EstreeNode | undefined {
  if (type.type !== 'TSTypeReference') return undefined;
  const name = nodeName(asNode(type.typeName));
  if (name === undefined || !names.includes(name)) return undefined;
  const args = asNodeArray(asNode(type.typeArguments)?.params);
  return args.length === 1 ? args[0] : undefined;
}

/** The name of a plain type reference: neither qualified nor generic. */
function simpleTypeName(type: EstreeNode): string | undefined {
  if (type.type !== 'TSTypeReference' || asNode(type.typeArguments) !== undefined) return undefined;
  const reference = asNode(type.typeName);
  return reference?.type === 'Identifier' ? nodeName(reference) : undefined;
}

/** A capitalized plain type reference: a model class by convention. */
function modelName(type: EstreeNode): string | undefined {
  const name = simpleTypeName(type);
  return name !== undefined && /^[A-Z]/.test(name) && !VALUE_TYPES.has(name) ? name : undefined;
}

/** `BlogPost` to `blogPost`. */
function lowerFirst(value: string): string {
  return value.charAt(0).toLowerCase() + value.slice(1);
}
