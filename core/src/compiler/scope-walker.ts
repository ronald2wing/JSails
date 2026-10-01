/**
 * Scope-walker: the free identifiers of a parsed module, by lexical scope.
 *
 * Walks an estree-shaped {@link Program} (from {@code parseSync}) with
 * {@code rolldown/utils}'s {@link Visitor} and returns the names used in a
 * value position but not declared in any reachable scope, as a set of names or
 * as positioned references (the `.jsails` scope pass, `sfc/scope.ts`, maps each
 * to its template position). Import injection imports exactly these, so a miss
 * is a `ReferenceError` at run time: which fields hold a reference is one
 * table, which the tests check against the parser's own types and against the
 * TypeScript checker.
 *
 * References and declarations are collected during the walk; resolution runs
 * **after** the walk completes, so a forward reference to a hoisted
 * {@code function}/{@code var} (or a class declared later in the same scope)
 * resolves correctly rather than being misreported as free.
 *
 * Only lexical scope is consulted: a {@code let}/{@code const} used before its
 * declaration in the same block is declared (the temporal dead zone is not the
 * walker's concern), and a name read only in a type is no reference. Pure: no
 * I/O.
 */

import { Visitor, type ESTree } from 'rolldown/utils';

type Program = ESTree.Program;

/**
 * Minimal structural node view. The estree shapes vary per node type, so the
 * walker confirms {@code type} first and reads fields only after.
 */
type Node = { type: string; [key: string]: unknown };

/* ------------------------------------------------------------------ */
/*  Scope model                                                        */
/* ------------------------------------------------------------------ */

interface Scope {
  readonly parent: number | undefined;
  /** Each declared name, with the offsets of the identifiers that declare it. */
  readonly declarations: Map<string, number[]>;
  readonly references: FreeReference[];
}

/**
 * One identifier occurrence in a value position: its name, its offsets in the
 * parsed text, and whether it is a JSX element name (`<Counter />`, or the
 * root of `<Foo.Bar />`) rather than an expression.
 *
 * @internal
 */
export interface FreeReference {
  readonly name: string;
  readonly start: number;
  readonly end: number;
  readonly jsx: boolean;
}

/* ------------------------------------------------------------------ */
/*  Node helpers                                                       */
/* ------------------------------------------------------------------ */

const asNode = (value: unknown): Node | undefined =>
  value !== null && typeof value === 'object' && typeof (value as Node).type === 'string'
    ? (value as Node)
    : undefined;

const nodeName = (node: Node): string | undefined =>
  typeof node.name === 'string' ? node.name : undefined;

const asArray = (value: unknown): Node[] => (Array.isArray(value) ? (value as Node[]) : []);

/* ------------------------------------------------------------------ */
/*  Binding-pattern extraction                                         */
/* ------------------------------------------------------------------ */

/** Call `bind` with every identifier a nested binding pattern declares. */
function extractBindings(pattern: unknown, bind: (id: Node) => void): void {
  const node = asNode(pattern);
  if (node === undefined) {
    return;
  }
  switch (node.type) {
    case 'Identifier':
      bind(node);
      return;
    case 'ObjectPattern':
      for (const prop of asArray(node.properties)) {
        extractBindings(prop, bind);
      }
      return;
    case 'ArrayPattern':
      for (const element of asArray(node.elements)) {
        extractBindings(element, bind);
      }
      return;
    case 'AssignmentPattern':
      extractBindings(node.left, bind);
      return;
    case 'RestElement':
      extractBindings(node.argument, bind);
      return;
    case 'Property':
      // The bound name of a destructuring property is its value.
      extractBindings(node.value, bind);
      return;
    case 'TSParameterProperty':
      extractBindings(node.parameter, bind);
      return;
    default:
      return;
  }
}

/* ------------------------------------------------------------------ */
/*  Value positions                                                    */
/* ------------------------------------------------------------------ */

/**
 * The fields that read (or assign) the identifier they hold, by node type. A
 * field that holds a name, a label, a binding or a type is not one. The patterns
 * hold assignment targets here: an identifier a pattern binds is never looked
 * up (see `bindings` in {@link resolveReferences}).
 */
const REFERENCE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  ArrayExpression: ['elements'],
  ArrayPattern: ['elements'],
  ArrowFunctionExpression: ['body'],
  AssignmentExpression: ['left', 'right'],
  AssignmentPattern: ['left', 'right'],
  AwaitExpression: ['argument'],
  BinaryExpression: ['left', 'right'],
  CallExpression: ['callee', 'arguments'],
  ChainExpression: ['expression'],
  ClassDeclaration: ['superClass'],
  ClassExpression: ['superClass'],
  ConditionalExpression: ['test', 'consequent', 'alternate'],
  Decorator: ['expression'],
  DoWhileStatement: ['test'],
  ExportDefaultDeclaration: ['declaration'],
  ExpressionStatement: ['expression'],
  ForInStatement: ['left', 'right'],
  ForOfStatement: ['left', 'right'],
  ForStatement: ['init', 'test', 'update'],
  IfStatement: ['test'],
  ImportExpression: ['source', 'options'],
  // An element's name is a component reference (`<Counter />` reads `Counter`);
  // a member name (`<Foo.Bar />`) reads `Foo`.
  JSXClosingElement: ['name'],
  JSXExpressionContainer: ['expression'],
  JSXMemberExpression: ['object'],
  JSXOpeningElement: ['name'],
  JSXSpreadAttribute: ['argument'],
  JSXSpreadChild: ['expression'],
  LogicalExpression: ['left', 'right'],
  MemberExpression: ['object'],
  NewExpression: ['callee', 'arguments'],
  ParenthesizedExpression: ['expression'],
  Property: ['value'],
  PropertyDefinition: ['value'],
  AccessorProperty: ['value'],
  RestElement: ['argument'],
  ReturnStatement: ['argument'],
  SequenceExpression: ['expressions'],
  SpreadElement: ['argument'],
  SwitchCase: ['test'],
  SwitchStatement: ['discriminant'],
  TaggedTemplateExpression: ['tag'],
  TemplateLiteral: ['expressions'],
  ThrowStatement: ['argument'],
  // TypeScript's expression wrappers: `x as T`, `x satisfies T`, `x!`, `<T>x`
  // and `f<T>` read `x` (and `f`); the type part is not a value.
  TSAsExpression: ['expression'],
  TSEnumMember: ['initializer'],
  TSExportAssignment: ['expression'],
  TSInstantiationExpression: ['expression'],
  TSNonNullExpression: ['expression'],
  TSSatisfiesExpression: ['expression'],
  TSTypeAssertion: ['expression'],
  UnaryExpression: ['argument'],
  UpdateExpression: ['argument'],
  VariableDeclarator: ['init'],
  WhileStatement: ['test'],
  YieldExpression: ['argument'],
};

/** The field that is an expression only when the node is `computed`. */
const COMPUTED_FIELDS: Readonly<Record<string, string>> = {
  AccessorProperty: 'key',
  MemberExpression: 'property',
  MethodDefinition: 'key',
  Property: 'key',
  PropertyDefinition: 'key',
  TSAbstractAccessorProperty: 'key',
  TSAbstractMethodDefinition: 'key',
  TSAbstractPropertyDefinition: 'key',
};

/** The nodes whose `body` is a function body. */
const FUNCTIONS: ReadonlySet<string> = new Set([
  'ArrowFunctionExpression',
  'FunctionDeclaration',
  'FunctionExpression',
]);

/** Type-level and body-less functions. */
const SIGNATURES: readonly string[] = [
  'TSCallSignatureDeclaration',
  'TSConstructSignatureDeclaration',
  'TSConstructorType',
  'TSEmptyBodyFunctionExpression',
  'TSFunctionType',
  'TSMethodSignature',
];

/** Nodes whose identifiers are no references, or are decided by the node around them. */
const PLAIN_PARENTS: readonly string[] = [
  'ExportNamedDeclaration',
  'ExportSpecifier',
  'JSXAttribute',
  'JSXNamespacedName',
  'LabeledStatement',
  'MetaProperty',
  'TSClassImplements',
];

/** True when `id` sits in a value position under `parent`. */
function isValuePosition(parent: Node, id: Node): boolean {
  const computed = COMPUTED_FIELDS[parent.type];
  if (computed !== undefined && parent.computed === true && parent[computed] === id) return true;
  return (REFERENCE_FIELDS[parent.type] ?? []).some((field) => {
    const value = parent[field];
    return value === id || (Array.isArray(value) && value.includes(id));
  });
}

/* ------------------------------------------------------------------ */
/*  Main entry point                                                   */
/* ------------------------------------------------------------------ */

/**
 * Walk an estree {@link Program} and return the set of unmatched (free)
 * identifier names. A name that resolves in any reachable scope — declared
 * locally, imported, caught, or hoisted — is excluded; only names with no
 * enclosing declaration are returned.
 *
 * The walker is pure: no filesystem, no module resolution, no I/O.
 */
export function collectUnmatchedIdentifiers(program: Program): ReadonlySet<string> {
  return new Set(collectFreeReferences(program).map((reference) => reference.name));
}

/**
 * Walk an estree {@link Program} and return every free reference: each
 * occurrence, in source order, of a name no reachable scope declares. The
 * `.jsails` scope pass reads positions from it (a name's first use).
 *
 * The walker is pure: no filesystem, no module resolution, no I/O.
 */
export function collectFreeReferences(program: Program): readonly FreeReference[] {
  const free: FreeReference[] = [];
  resolveReferences(program, (reference, scope) => {
    if (scope === undefined) free.push(reference);
  });
  return inSourceOrder(free);
}

/** Every reference of a module, by where its name is declared. */
export interface ScopedReferences {
  /** The references to the module's own top-level names and to free ones, in source order. */
  readonly module: readonly FreeReference[];
  /** The names no scope declares. */
  readonly free: ReadonlySet<string>;
  /**
   * The references to names declared in a scope inside the module, by offset:
   * the offsets of the identifiers that declare each.
   */
  readonly local: ReadonlyMap<number, readonly number[]>;
}

/** {@link collectFreeReferences} and the references to every declared name. */
export function collectScopedReferences(program: Program): ScopedReferences {
  const module: FreeReference[] = [];
  const free = new Set<string>();
  const local = new Map<number, readonly number[]>();
  resolveReferences(program, (reference, scope, declarations) => {
    if (scope !== undefined && scope !== MODULE_SCOPE) local.set(reference.start, declarations);
    else module.push(reference);
    if (scope === undefined) free.add(reference.name);
  });
  return Object.freeze({ module: inSourceOrder(module), free, local });
}

/**
 * `references` by offset, each once: a shorthand property (`{ x }`) can reach
 * the walker as one node in both its key and value slots.
 */
function inSourceOrder(references: readonly FreeReference[]): readonly FreeReference[] {
  const sorted = [...references].sort((a, b) => a.start - b.start || a.end - b.end);
  return Object.freeze(
    sorted.filter((reference, index) => sorted[index - 1]?.start !== reference.start),
  );
}

/** The index of the module's own scope. */
const MODULE_SCOPE = 0;

/**
 * Call `visit` with every reference of `program`, the scope that declares its
 * name (`undefined` when none does) and the offsets that scope declares it at.
 *
 * Two-phase: references and declarations are gathered per scope during the
 * walk, then each reference is resolved outward. Deferring resolution is what
 * makes hoisting correct — a function referenced before its declaration still
 * finds the later declaration in its scope.
 */
function resolveReferences(
  program: Program,
  visit: (
    reference: FreeReference,
    scope: number | undefined,
    declarations: readonly number[],
  ) => void,
): void {
  const root = program as unknown as Node;
  // Scopes are retained for the whole walk (never popped off `scopes`), so the
  // resolution after it can walk each scope's `parent` chain; `scopeStack`
  // tracks the active index.
  const scopes: Scope[] = [{ parent: undefined, declarations: new Map(), references: [] }];
  const scopeStack: number[] = [MODULE_SCOPE];
  const parentStack: Node[] = [];
  // Index of the nearest enclosing function scope; `var` declarations hoist to
  // it rather than to the block they appear in.
  const functionScopeStack: number[] = [MODULE_SCOPE];
  // The identifiers that declare a name: a declaration's hook binds its
  // patterns before the walk reaches the identifiers in them.
  const bindings = new Set<Node>();

  const current = (): Scope => scopes[scopeStack[scopeStack.length - 1]!]!;
  const pushScope = (): void => {
    const parent = scopeStack[scopeStack.length - 1]!;
    scopes.push({ parent, declarations: new Map(), references: [] });
    scopeStack.push(scopes.length - 1);
  };
  const popScope = (): void => {
    scopeStack.pop();
  };
  const pushFunctionScope = (): void => {
    pushScope();
    functionScopeStack.push(scopeStack[scopeStack.length - 1]!);
  };
  const popFunctionScope = (): void => {
    functionScopeStack.pop();
    popScope();
  };
  const currentFunctionScope = (): Scope =>
    scopes[functionScopeStack[functionScopeStack.length - 1]!]!;
  const declareName = (scope: Scope, name: string, start: number): void => {
    const known = scope.declarations.get(name);
    if (known === undefined) scope.declarations.set(name, [start]);
    else known.push(start);
  };
  const declare = (pattern: unknown, scope: Scope): void => {
    extractBindings(pattern, (id) => {
      const name = nodeName(id);
      if (name === undefined || typeof id.start !== 'number') return;
      bindings.add(id);
      declareName(scope, name, id.start);
    });
  };

  const hooks: Record<string, (node: Node) => void> = {};
  const on = (kind: string, enter: (node: Node) => void, exit: (node: Node) => void): void => {
    hooks[kind] = (node) => {
      parentStack.push(node);
      enter(node);
    };
    hooks[`${kind}:exit`] = (node) => {
      parentStack.pop();
      exit(node);
    };
  };
  const nothing = (): void => undefined;

  // Every node an identifier can be a direct child of is tracked; the forms
  // below that also open a scope or declare a name replace these hooks.
  for (const kind of [
    ...Object.keys(REFERENCE_FIELDS),
    ...Object.keys(COMPUTED_FIELDS),
    ...PLAIN_PARENTS,
  ]) {
    on(kind, nothing, nothing);
  }
  on('Program', nothing, nothing);

  // A function's parameters and its body are two scopes: a parameter's default
  // does not see what the body declares, `var` included.
  const isFunctionBody = (block: Node): boolean => {
    const parent = parentStack[parentStack.length - 1];
    return parent !== undefined && FUNCTIONS.has(parent.type) && parent.body === block;
  };
  hooks['BlockStatement'] = (node) => {
    if (isFunctionBody(node)) pushFunctionScope();
    else pushScope();
    parentStack.push(node);
  };
  hooks['BlockStatement:exit'] = (node) => {
    parentStack.pop();
    if (isFunctionBody(node)) popFunctionScope();
    else popScope();
  };
  on('StaticBlock', pushFunctionScope, popFunctionScope);
  on('TSModuleBlock', pushFunctionScope, popFunctionScope);

  const pushParameters = (node: Node): void => {
    pushFunctionScope();
    for (const param of asArray(node.params)) declare(param, current());
  };
  // A function declaration's id lands in the ENCLOSING scope, so a hoisted call
  // from a sibling resolves.
  for (const kind of ['FunctionDeclaration', 'TSDeclareFunction']) {
    on(
      kind,
      (node) => {
        declare(node.id, current());
        pushParameters(node);
      },
      popFunctionScope,
    );
  }
  // A named function expression's id binds inside its own scope.
  on(
    'FunctionExpression',
    (node) => {
      pushParameters(node);
      declare(node.id, current());
    },
    popFunctionScope,
  );
  on('ArrowFunctionExpression', pushParameters, popFunctionScope);
  // A signature's parameters name nothing but themselves.
  for (const kind of SIGNATURES) on(kind, pushParameters, popFunctionScope);

  // A loop head declares into the loop's own scope.
  on('ForStatement', pushScope, popScope);
  on('ForInStatement', pushScope, popScope);
  on('ForOfStatement', pushScope, popScope);
  // The cases of a switch are one block, which its discriminant is outside of.
  hooks['SwitchCase'] = (node) => {
    const parent = parentStack[parentStack.length - 1];
    if (asArray(parent?.cases)[0] === node) pushScope();
    parentStack.push(node);
  };
  hooks['SwitchStatement:exit'] = (node) => {
    parentStack.pop();
    if (asArray(node.cases).length > 0) popScope();
  };
  on(
    'CatchClause',
    (node) => {
      pushScope();
      declare(node.param, current());
    },
    popScope,
  );

  hooks['ImportDeclaration'] = (node) => {
    for (const spec of asArray(node.specifiers)) declare(spec.local, current());
  };
  hooks['VariableDeclaration'] = (node) => {
    // `var` is function-scoped: it hoists to the nearest enclosing function
    // scope (or the root), not to the block it appears in. `let`/`const` bind
    // in the current block.
    const target = node.kind === 'var' ? currentFunctionScope() : current();
    for (const declarator of asArray(node.declarations)) declare(declarator.id, target);
  };

  // `namespace N {}` and `import E = N.E` bind a value name.
  const declareId = (node: Node): void => {
    declare(node.id, current());
  };
  on('TSModuleDeclaration', declareId, nothing);
  on('TSImportEqualsDeclaration', declareId, nothing);
  // An enum's initializers see its members by name.
  on(
    'TSEnumDeclaration',
    (node) => {
      declareId(node);
      pushScope();
      for (const member of asArray(asNode(node.body)?.members)) {
        const id = asNode(member.id);
        const name = id === undefined ? undefined : (nodeName(id) ?? id.value);
        if (typeof name === 'string' && typeof id?.start === 'number') {
          declareName(current(), name, id.start);
        }
      }
    },
    popScope,
  );
  on('ClassDeclaration', declareId, nothing);
  // A named class expression's id binds inside the class only.
  on(
    'ClassExpression',
    (node) => {
      pushScope();
      declareId(node);
    },
    popScope,
  );

  // ------------------------------------------------------------------
  // References: record into the current scope; resolve after the walk
  // ------------------------------------------------------------------
  const record = (node: Node, jsx: boolean): void => {
    const name = nodeName(node);
    if (name !== undefined && typeof node.start === 'number' && typeof node.end === 'number') {
      current().references.push({ name, start: node.start, end: node.end, jsx });
    }
  };

  hooks['Identifier'] = (node) => {
    const parent = parentStack[parentStack.length - 1];
    if (parent === undefined || bindings.has(node)) {
      return;
    }
    // `export { x }` reads the local binding `x`; `export { x } from './y.js'`
    // re-exports from another module and does NOT reference a local binding, so
    // the grandparent's `source` decides.
    if (parent.type === 'ExportSpecifier') {
      const declaration = parentStack[parentStack.length - 2];
      if (parent.local === node && asNode(declaration?.source) === undefined) record(node, false);
      return;
    }
    if (isValuePosition(parent, node)) record(node, false);
  };

  // JSX element names parse as `JSXIdentifier`, not `Identifier`. A lowercase
  // element name (`<div>`) is a host element, not a binding; the root of a
  // member name (`<icons.Check />`) is a binding in either case.
  hooks['JSXIdentifier'] = (node) => {
    const parent = parentStack[parentStack.length - 1];
    if (parent === undefined || !isValuePosition(parent, node)) {
      return;
    }
    const name = nodeName(node) ?? '';
    const component =
      parent.type === 'JSXMemberExpression' ? name !== 'this' : !/^[a-z]|-/.test(name);
    if (component) record(node, true);
  };

  new Visitor(hooks).visit(root as unknown as ESTree.Program);

  for (const [index, { references }] of scopes.entries()) {
    for (const reference of references) {
      let scope: number | undefined = index;
      while (scope !== undefined && !scopes[scope]?.declarations.has(reference.name)) {
        scope = scopes[scope]?.parent;
      }
      const declarations =
        scope === undefined ? [] : scopes[scope]?.declarations.get(reference.name);
      visit(Object.freeze(reference), scope, declarations ?? []);
    }
  }
}
