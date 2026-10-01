/**
 * What evaluating a module reads: the facts the build's cycle check needs.
 *
 * ESM evaluates an import cycle in an order its entry decides, so a binding
 * read while the module evaluates may not exist yet. These facts say, for one
 * module, what it imports and re-exports in evaluation order, which names it
 * reads while it evaluates (an `extends` clause, a decorator, a top-level call
 * or initializer, a static field or block, a computed key), and what each
 * function or class it declares reads when it is called.
 *
 * A read inside a function body is not an evaluation-time read unless the
 * function is called while the module evaluates: by name (of the module, or of
 * a scope inside it that declares the function), or as an immediately invoked
 * expression. A function handed to another function, or called as a property,
 * is not followed: whether and when it runs is not in the syntax.
 *
 * A read that control flow may skip counts as one that happens. A read an
 * `async` function reaches only after an `await` is `deferred`: it runs in a
 * later microtask, so the modules that evaluate synchronously have finished.
 *
 * Pure: it parses text and returns data.
 */

import type { SourcePosition } from './errors.js';
import { asNode, asNodeArray, nodeName, parseModule, type EstreeNode } from './estree.js';
import { collectScopedReferences } from './scope-walker.js';
import { lineStartOffsets, offsetToPoint } from './source-lines.js';
import type { ESTree } from 'rolldown/utils';

/**
 * One name read while something evaluates; `called` when it is the callee.
 *
 * @internal
 */
export interface EvalRead {
  readonly name: string;
  readonly called: boolean;
  /** Whether it happens after an `await` of a function, not in the call itself. */
  readonly deferred: boolean;
  /** Where it is read, 1-based. */
  readonly line: number;
  readonly column: number;
}

/**
 * A local binding of an import: the export `imported` of `specifier`
 * (`*` for the namespace).
 *
 * @internal
 */
export interface ImportBinding {
  readonly specifier: string;
  readonly imported: string;
}

/**
 * What the cycle check reads of one module.
 *
 * @internal
 */
export interface ModuleFacts {
  /** The specifiers the module evaluates first, in source order. */
  readonly dependencies: readonly string[];
  readonly imports: ReadonlyMap<string, ImportBinding>;
  /** Exported name to the local binding it exports. */
  readonly exports: ReadonlyMap<string, string>;
  /** Exported name to the export of another module it re-exports. */
  readonly reexports: ReadonlyMap<string, ImportBinding>;
  /** The specifiers of `export *`. */
  readonly stars: readonly string[];
  /** Names the module reads while it evaluates. */
  readonly reads: readonly EvalRead[];
  /** Whether the module awaits at its top level, so its evaluation is asynchronous. */
  readonly awaits: boolean;
  /** What each module-level function or class reads when called. */
  readonly callables: ReadonlyMap<string, readonly EvalRead[]>;
  /** Module-level bindings initialized before evaluation: function declarations. */
  readonly hoisted: ReadonlySet<string>;
  /** Module-level `var` bindings: `undefined`, never an error, before evaluation. */
  readonly vars: ReadonlySet<string>;
  /** Where each `let`, `const`, class or enum binding is initialized: the end of its declaration. */
  readonly initialized: ReadonlyMap<string, SourcePosition>;
  /** The names the module leaves free. */
  readonly free: ReadonlySet<string>;
}

/** The facts of a module no import and no read is known of. */
export const NO_MODULE_FACTS: ModuleFacts = Object.freeze({
  dependencies: Object.freeze([]),
  imports: new Map<string, ImportBinding>(),
  exports: new Map<string, string>(),
  reexports: new Map<string, ImportBinding>(),
  stars: Object.freeze([]),
  reads: Object.freeze([]),
  awaits: false,
  callables: new Map<string, readonly EvalRead[]>(),
  hoisted: new Set<string>(),
  vars: new Set<string>(),
  initialized: new Map<string, SourcePosition>(),
  free: new Set<string>(),
});

const FUNCTION_TYPES: ReadonlySet<string> = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

function isFunction(node: EstreeNode): boolean {
  return FUNCTION_TYPES.has(node.type);
}

/** Strip the expression wrappers that do not change what is called. */
function unwrap(node: EstreeNode | undefined): EstreeNode | undefined {
  let current = node;
  while (
    current !== undefined &&
    (current.type === 'ParenthesizedExpression' ||
      current.type === 'ChainExpression' ||
      current.type.startsWith('TS'))
  ) {
    const inner = asNode(current.expression);
    if (inner === undefined) return current;
    current = inner;
  }
  return current;
}

function stringValue(node: EstreeNode | undefined): string | undefined {
  return typeof node?.value === 'string' ? node.value : undefined;
}

/** The name of a specifier side: an identifier or a string literal. */
function specifierName(value: unknown): string | undefined {
  const node = asNode(value);
  return nodeName(node) ?? stringValue(node);
}

/** Every child node of `node`, in source order of its fields. */
function children(node: EstreeNode): EstreeNode[] {
  const found: EstreeNode[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent') continue;
    const child = asNode(value);
    if (child !== undefined) found.push(child);
    else if (Array.isArray(value)) {
      for (const item of value) {
        const element = asNode(item);
        if (element !== undefined) found.push(element);
      }
    }
  }
  return found;
}

/** Whether `node` breaks out of, or continues, a statement around it. */
function jumps(node: EstreeNode): boolean {
  if (isFunction(node)) return false;
  return (
    node.type === 'BreakStatement' ||
    node.type === 'ContinueStatement' ||
    children(node).some(jumps)
  );
}

/** The functions and classes a module declares by name, by the offset of the name. */
function declaredFunctions(program: EstreeNode): ReadonlyMap<number, EstreeNode> {
  const found = new Map<number, EstreeNode>();
  const visit = (node: EstreeNode): void => {
    const id = asNode(node.id);
    if (id !== undefined) {
      const value =
        node.type === 'VariableDeclarator' && id.type === 'Identifier'
          ? unwrap(asNode(node.init))
          : node;
      if (value !== undefined && (isFunction(value) || value.type.startsWith('Class'))) {
        found.set(id.start, value);
      }
    }
    children(node).forEach(visit);
  };
  visit(program);
  return found;
}

/** What a {@link ReadCollector} knows of the module it reads. */
interface ModuleScope {
  /** The module-level references, by offset. */
  readonly references: ReadonlyMap<number, string>;
  /** The references to a scope inside the module, by offset, as the offsets that declare them. */
  readonly local: ReadonlyMap<number, readonly number[]>;
  readonly functions: ReadonlyMap<number, EstreeNode>;
  readonly offsets: readonly number[];
}

/** Collects reads as one evaluation of a piece of code performs them. */
class ReadCollector {
  readonly reads: EvalRead[] = [];
  /** Whether the module's top level awaits. */
  awaits = false;
  /** Whether the code being walked is an `async` function's. */
  private async = false;
  /** Whether the code being walked runs only after an `await` of its function, or never. */
  private suspended = false;
  /** The local functions already followed, and whether that was before an `await`. */
  private readonly followed = new Map<EstreeNode, 'deferred' | 'direct'>();

  constructor(private readonly scope: ModuleScope) {}

  /** Walk what `node` evaluates to run, not what it only defines. */
  walk(node: EstreeNode | undefined): void {
    if (node === undefined || isFunction(node)) return;
    switch (node.type) {
      case 'ClassDeclaration':
      case 'ClassExpression':
        this.walkClass(node);
        return;
      case 'CallExpression':
      case 'NewExpression':
        this.walkCall(asNode(node.callee), () => {
          for (const argument of asNodeArray(node.arguments)) this.walk(argument);
        });
        return;
      case 'TaggedTemplateExpression':
        this.walkCall(asNode(node.tag), () => {
          this.walk(asNode(node.quasi));
        });
        return;
      case 'Decorator': {
        const expression = unwrap(asNode(node.expression));
        // A class is no decorator function: naming one only defines it.
        if (expression?.type === 'ClassExpression') this.walk(expression);
        else this.walkCall(expression, () => undefined);
        return;
      }
      case 'TSInterfaceDeclaration':
      case 'TSTypeAliasDeclaration':
        return;
      default:
        break;
    }
    if (this.walkFlow(node)) return;
    this.record(node, false);
    for (const child of children(node)) this.walk(child);
  }

  /** What a call of the function or class `node` runs. */
  walkBody(node: EstreeNode): void {
    if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
      for (const member of asNodeArray(asNode(node.body)?.body)) {
        const value = asNode(member.value);
        if (
          (member.type === 'PropertyDefinition' || member.type === 'AccessorProperty') &&
          member.static !== true
        ) {
          this.walk(value);
        }
        if (member.type === 'MethodDefinition' && member.kind === 'constructor' && value) {
          this.walkBody(value);
        }
      }
      const base = unwrap(asNode(node.superClass));
      if (base !== undefined) this.call(base);
      return;
    }
    const { async, suspended } = this;
    this.async = node.async === true;
    for (const param of asNodeArray(node.params)) this.walk(param);
    // A generator's body runs at its first `next()`, not at the call.
    if (node.generator !== true) this.walk(asNode(node.body));
    this.async = async;
    this.suspended = suspended;
  }

  /**
   * Walk a node that awaits, or that decides what runs after it, in the order
   * it evaluates. Returns whether `node` is one.
   */
  private walkFlow(node: EstreeNode): boolean {
    const child = (field: string): EstreeNode | undefined => asNode(node[field]);
    switch (node.type) {
      case 'AwaitExpression':
        this.walk(child('argument'));
        this.await();
        return true;
      case 'ReturnStatement':
      case 'ThrowStatement':
        this.walk(child('argument'));
        this.leave();
        return true;
      case 'BreakStatement':
      case 'ContinueStatement':
        this.leave();
        return true;
      case 'IfStatement':
      case 'ConditionalExpression':
        this.walk(child('test'));
        this.oneOf([child('consequent')], [child('alternate')]);
        return true;
      case 'LogicalExpression':
        this.walk(child('left'));
        this.oneOf([child('right')], []);
        return true;
      case 'AssignmentExpression':
        if (/^(&&|\|\||\?\?)=$/.test(String(node.operator))) {
          this.walk(child('left'));
          this.oneOf([child('right')], []);
          return true;
        }
        // A pattern reads its defaults once the value it takes apart exists.
        if (!child('left')?.type.endsWith('Pattern')) return false;
        this.walk(child('right'));
        this.walk(child('left'));
        return true;
      case 'VariableDeclaration':
        if (node.kind === 'await using') this.await();
        return false;
      case 'VariableDeclarator':
        this.walk(child('init'));
        this.walk(child('id'));
        return true;
      case 'AssignmentPattern':
        this.oneOf([child('right')], []);
        this.walk(child('left'));
        return true;
      case 'ChainExpression':
        this.oneOf([child('expression')], []);
        return true;
      case 'SwitchStatement':
        this.walk(child('discriminant'));
        for (const branch of asNodeArray(node.cases)) this.oneOf([branch], []);
        return true;
      case 'WhileStatement':
        this.walk(child('test'));
        this.oneOf([child('body')], []);
        return true;
      case 'ForStatement':
        this.walk(child('init'));
        this.walk(child('test'));
        this.oneOf([child('body')], []);
        this.oneOf([child('update')], []);
        return true;
      case 'ForInStatement':
      case 'ForOfStatement':
        this.walk(child('right'));
        if (node.await === true) this.await();
        this.oneOf([child('left'), child('body')], []);
        return true;
      case 'DoWhileStatement':
        this.walkJumpTarget(child('body'));
        this.walk(child('test'));
        return true;
      case 'LabeledStatement':
        this.walkJumpTarget(child('body'));
        return true;
      case 'TryStatement': {
        // Any statement of the block may throw, also its first one.
        const before = this.suspended;
        const handler = child('handler');
        if (handler === undefined) this.walk(child('block'));
        else this.oneOf([child('block')], [handler]);
        const after = this.suspended;
        this.suspended = before;
        this.walk(child('finalizer'));
        this.suspended ||= after;
        return true;
      }
      default:
        return false;
    }
  }

  /** The code after this awaits: in a function it is another microtask's. */
  private await(): void {
    if (this.async) this.suspended = true;
    else this.awaits = true;
  }

  /** The code after this does not run. */
  private leave(): void {
    if (this.async) this.suspended = true;
  }

  /** Walk branches of which one runs: what follows is suspended when it is after each. */
  private oneOf(...branches: readonly (readonly (EstreeNode | undefined)[])[]): void {
    const before = this.suspended;
    let every = true;
    for (const branch of branches) {
      this.suspended = before;
      for (const node of branch) this.walk(node);
      every &&= this.suspended;
    }
    this.suspended = every;
  }

  /** Walk a body whose end a `break` or `continue` in it may reach early. */
  private walkJumpTarget(body: EstreeNode | undefined): void {
    const before = this.suspended;
    this.walk(body);
    if (body !== undefined && jumps(body)) this.suspended = before;
  }

  private walkClass(node: EstreeNode): void {
    for (const decorator of asNodeArray(node.decorators)) this.walk(decorator);
    this.walk(asNode(node.superClass));
    for (const member of asNodeArray(asNode(node.body)?.body)) {
      for (const decorator of asNodeArray(member.decorators)) this.walk(decorator);
      if (member.computed === true) this.walk(asNode(member.key));
      if (member.type === 'StaticBlock') {
        for (const statement of asNodeArray(member.body)) this.walk(statement);
      } else if (
        (member.type === 'PropertyDefinition' || member.type === 'AccessorProperty') &&
        member.static === true
      ) {
        this.walk(asNode(member.value));
      } else if (member.type === 'MethodDefinition') {
        for (const param of asNodeArray(asNode(member.value)?.params)) {
          for (const decorator of asNodeArray(param.decorators)) this.walk(decorator);
        }
      }
    }
  }

  /** Walk a call: what names the callee, then the arguments, then what it runs. */
  private walkCall(calleeNode: EstreeNode | undefined, walkArguments: () => void): void {
    const callee = unwrap(calleeNode);
    if (callee === undefined) return;
    const named = this.readOf(callee, true);
    if (named !== undefined) {
      const at = this.reads.push(named) - 1;
      walkArguments();
      if (this.suspended === named.deferred) return;
      // An argument awaits between naming the callee and calling it.
      this.reads[at] = Object.freeze({ ...named, called: false });
    } else {
      if (callee.type === 'ClassExpression') this.walkClass(callee);
      else this.walk(callee);
      walkArguments();
    }
    this.call(callee);
  }

  /** The call of `callee`: a read of a module-level name, or the body of a function in reach. */
  private call(callee: EstreeNode): void {
    if (isFunction(callee) || callee.type === 'ClassExpression') {
      this.walkBody(callee);
      return;
    }
    if (this.record(callee, true) || callee.type !== 'Identifier') return;
    for (const start of this.scope.local.get(callee.start) ?? []) {
      const body = this.scope.functions.get(start);
      if (body === undefined) continue;
      const known = this.followed.get(body);
      if (known === 'direct' || (known === 'deferred' && this.suspended)) continue;
      this.followed.set(body, this.suspended ? 'deferred' : 'direct');
      this.walkBody(body);
    }
  }

  /** Record `node` when it is a module reference. Returns whether it is one. */
  private record(node: EstreeNode, called: boolean): boolean {
    const read = this.readOf(node, called);
    if (read !== undefined) this.reads.push(read);
    return read !== undefined;
  }

  private readOf(node: EstreeNode, called: boolean): EvalRead | undefined {
    if (node.type !== 'Identifier' && node.type !== 'JSXIdentifier') return undefined;
    const name = this.scope.references.get(node.start);
    if (name === undefined) return undefined;
    const { line, column } = offsetToPoint(this.scope.offsets, node.start);
    return Object.freeze({ name, called, deferred: this.suspended, line, column });
  }
}

/** Bind every identifier of a declaration pattern. */
function patternNames(node: EstreeNode | undefined, into: Set<string>): void {
  if (node === undefined) return;
  if (node.type === 'Identifier') {
    const name = nodeName(node);
    if (name !== undefined) into.add(name);
    return;
  }
  if (node.type === 'Property') patternNames(asNode(node.value), into);
  else if (node.type === 'AssignmentPattern') patternNames(asNode(node.left), into);
  else if (node.type === 'RestElement') patternNames(asNode(node.argument), into);
  for (const item of [...asNodeArray(node.properties), ...asNodeArray(node.elements)]) {
    patternNames(item, into);
  }
}

/**
 * Read the facts of one module.
 *
 * `elidesUnused` says the module is TypeScript, whose compiler drops an import
 * none of whose names is read as a value.
 *
 * @throws `CompilerError` (`unparseable`) naming the file only.
 */
export function readModuleFacts(source: string, fileName: string): ModuleFacts {
  const program = parseModule(source, fileName);
  const elidesUnused = /\.(ts|tsx|mts)$/.test(fileName);
  const { module, local, free } = collectScopedReferences(program as unknown as ESTree.Program);
  const references = new Map(module.map((reference) => [reference.start, reference.name]));
  const offsets = lineStartOffsets(source);
  const used = new Set(references.values());
  const scope: ModuleScope = {
    references,
    local,
    functions: declaredFunctions(program),
    offsets,
  };

  const dependencies: string[] = [];
  const imports = new Map<string, ImportBinding>();
  const exports = new Map<string, string>();
  const reexports = new Map<string, ImportBinding>();
  const stars: string[] = [];
  const callables = new Map<string, readonly EvalRead[]>();
  const hoisted = new Set<string>();
  const vars = new Set<string>();
  const initialized = new Map<string, SourcePosition>();
  const initializedBy = (name: string, node: EstreeNode): void => {
    initialized.set(name, offsetToPoint(offsets, node.end));
  };
  const bodyOf = (node: EstreeNode): readonly EvalRead[] => {
    const collector = new ReadCollector(scope);
    collector.walkBody(node);
    return Object.freeze(collector.reads);
  };

  /** The names `declarator` binds; a function or class it names can be called by it. */
  const bind = (declarator: EstreeNode): ReadonlySet<string> => {
    const id = asNode(declarator.id);
    const bound = new Set<string>();
    patternNames(id, bound);
    const init = unwrap(asNode(declarator.init));
    const name = nodeName(id);
    if (init !== undefined && name !== undefined) {
      if (isFunction(init) || init.type === 'ClassExpression') callables.set(name, bodyOf(init));
    }
    return bound;
  };
  /** Declare the `var`s of `node`, which hoist to the module from any block. */
  const declareVars = (node: EstreeNode): void => {
    if (isFunction(node) || node.type === 'StaticBlock' || node.type === 'TSModuleBlock') return;
    if (node.type === 'VariableDeclaration' && node.kind === 'var' && node.declare !== true) {
      for (const declarator of asNodeArray(node.declarations)) {
        for (const name of bind(declarator)) vars.add(name);
      }
    }
    children(node).forEach(declareVars);
  };
  const declare = (statement: EstreeNode): readonly string[] => {
    if (statement.declare === true) return [];
    const name = nodeName(asNode(statement.id));
    switch (statement.type) {
      case 'FunctionDeclaration':
        if (name === undefined) return [];
        hoisted.add(name);
        callables.set(name, bodyOf(statement));
        return [name];
      case 'ClassDeclaration':
        if (name === undefined) return [];
        initializedBy(name, statement);
        callables.set(name, bodyOf(statement));
        return [name];
      case 'TSEnumDeclaration':
      case 'TSModuleDeclaration':
        if (name === undefined) return [];
        initializedBy(name, statement);
        return [name];
      case 'VariableDeclaration': {
        const names = new Set<string>();
        for (const declarator of asNodeArray(statement.declarations)) {
          for (const name of bind(declarator)) {
            names.add(name);
            if (statement.kind !== 'var') initializedBy(name, declarator);
          }
        }
        return [...names];
      }
      default:
        return [];
    }
  };

  declareVars(program);
  for (const statement of asNodeArray(program.body)) {
    const from = stringValue(asNode(statement.source));
    if (statement.type === 'ImportDeclaration' && from !== undefined) {
      if (statement.importKind === 'type') continue;
      const specifiers = asNodeArray(statement.specifiers).filter(
        (specifier) => specifier.importKind !== 'type',
      );
      let read = asNodeArray(statement.specifiers).length === 0;
      for (const specifier of specifiers) {
        const local = nodeName(asNode(specifier.local));
        if (local === undefined) continue;
        const imported =
          specifier.type === 'ImportDefaultSpecifier'
            ? 'default'
            : specifier.type === 'ImportNamespaceSpecifier'
              ? '*'
              : (specifierName(specifier.imported) ?? local);
        imports.set(local, Object.freeze({ specifier: from, imported }));
        if (!elidesUnused || used.has(local)) read = true;
      }
      if (read) dependencies.push(from);
      continue;
    }
    if (statement.type === 'ExportAllDeclaration' && from !== undefined) {
      if (statement.exportKind === 'type') continue;
      dependencies.push(from);
      const name = specifierName(statement.exported);
      if (name === undefined) stars.push(from);
      else reexports.set(name, Object.freeze({ specifier: from, imported: '*' }));
      continue;
    }
    if (statement.type === 'ExportNamedDeclaration') {
      if (statement.exportKind === 'type') continue;
      const declaration = asNode(statement.declaration);
      if (declaration !== undefined) {
        for (const name of declare(declaration)) exports.set(name, name);
        continue;
      }
      const specifiers = asNodeArray(statement.specifiers).filter(
        (specifier) => specifier.exportKind !== 'type',
      );
      if (from !== undefined && (specifiers.length > 0 || statement.specifiers === undefined)) {
        dependencies.push(from);
      }
      for (const specifier of specifiers) {
        const local = specifierName(specifier.local);
        const exported = specifierName(specifier.exported);
        if (local === undefined || exported === undefined) continue;
        if (from === undefined) exports.set(exported, local);
        else reexports.set(exported, Object.freeze({ specifier: from, imported: local }));
      }
      continue;
    }
    if (statement.type === 'ExportDefaultDeclaration') {
      const declaration = asNode(statement.declaration);
      const named = declaration === undefined ? [] : declare(declaration);
      exports.set('default', named[0] ?? '*default*');
      if (declaration !== undefined && named.length === 0) {
        if (declaration.type === 'FunctionDeclaration') hoisted.add('*default*');
        const value = unwrap(declaration);
        if (value !== undefined && (isFunction(value) || value.type.startsWith('Class'))) {
          callables.set('*default*', bodyOf(value));
        }
      }
      continue;
    }
    declare(statement);
  }

  const collector = new ReadCollector(scope);
  for (const statement of asNodeArray(program.body)) {
    if (statement.type === 'ImportDeclaration' || statement.type === 'ExportAllDeclaration')
      continue;
    if (
      statement.type === 'ExportNamedDeclaration' &&
      asNode(statement.declaration) === undefined
    ) {
      continue;
    }
    collector.walk(statement.type.startsWith('Export') ? asNode(statement.declaration) : statement);
  }

  return Object.freeze({
    dependencies: Object.freeze(dependencies),
    imports,
    exports,
    reexports,
    stars: Object.freeze(stars),
    reads: Object.freeze(collector.reads),
    awaits: collector.awaits,
    callables,
    hoisted,
    vars,
    initialized,
    free,
  });
}
