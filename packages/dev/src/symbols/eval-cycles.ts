/**
 * The import cycles that fail when a module of them is evaluated.
 *
 * Injection turns a bare name into an import, so two modules that name each
 * other import each other. That is fine for what functions read when they are
 * called later, and an error for what a module reads while it evaluates: which
 * of the two runs first depends on which one is imported first, and the one
 * that ran first has not declared its names yet. ESM raises a `ReferenceError`
 * from inside the cycle, at run time, in one entry order and not the other.
 *
 * The check is exact for the reads it models (`readModuleFacts` in core): for
 * every import cycle it evaluates the graph from each module of the cycle, as
 * ESM does, and reports a read of a binding whose module has not finished.
 * Bindings ESM initializes early (function declarations, `var`) are not
 * reported. The injected imports are read in the order the injector writes
 * them, before the module's own.
 *
 * A read after an `await` of a function runs in a later microtask, by when a
 * graph that evaluates synchronously has finished, so it is not reported. It
 * is when a module with a top-level `await` evaluates before the binding is
 * initialized: microtasks then run between modules.
 */

import type { EvalRead, ModuleFacts, SymbolEntry, SymbolTable } from 'jsails/build';

/** One module of the graph. */
export interface CycleModule {
  /** Project-relative posix path. */
  readonly path: string;
  readonly facts: ModuleFacts;
}

/** A read that fails in some entry order. */
export interface EvalCycle {
  readonly file: string;
  /** The module that declares what is read. */
  readonly provider: string;
  readonly name: string;
  readonly line: number;
  readonly column: number;
}

/** What {@link findEvalCycles} needs besides the modules. */
export interface CycleContext {
  readonly table: SymbolTable;
  /** The module a relative specifier names from `path`, or `undefined`. */
  readonly resolve: (path: string, specifier: string) => string | undefined;
  readonly compareProviders: (a: SymbolEntry, b: SymbolEntry) => number;
}

interface Target {
  readonly module: string;
  readonly local: string;
}

interface Position {
  readonly line: number;
  readonly column: number;
}

interface Candidate extends Position {
  readonly target: string;
  readonly name: string;
  readonly deferred: boolean;
}

function isBefore(a: Position, b: Position | undefined): boolean {
  return b !== undefined && (a.line < b.line || (a.line === b.line && a.column < b.column));
}

/** Resolve every module's dependencies and reads; pure. */
class Graph {
  private readonly modules: ReadonlyMap<string, ModuleFacts>;
  private readonly context: CycleContext;
  private readonly edges = new Map<string, readonly string[]>();

  constructor(modules: readonly CycleModule[], context: CycleContext) {
    this.modules = new Map(modules.map((module) => [module.path, module.facts]));
    this.context = context;
  }

  get paths(): readonly string[] {
    return [...this.modules.keys()].sort();
  }

  /** The provider file of a name `facts` leaves free, when the table injects one. */
  private injected(name: string): string | undefined {
    const entry = this.context.table.lookup(name, 'server');
    return entry !== undefined && 'path' in entry.source && this.modules.has(entry.source.path)
      ? entry.source.path
      : undefined;
  }

  /** The modules `path` evaluates first, in order: the injected ones, then its own. */
  dependencies(path: string): readonly string[] {
    const known = this.edges.get(path);
    if (known !== undefined) return known;
    const facts = this.modules.get(path);
    const found = new Set<string>();
    if (facts !== undefined) {
      const providers = [...facts.free]
        .flatMap((name) => this.context.table.lookup(name, 'server') ?? [])
        .sort((a, b) => this.context.compareProviders(a, b));
      for (const provider of providers) {
        const file = this.injected(provider.name);
        if (file !== undefined && file !== path) found.add(file);
      }
      for (const specifier of facts.dependencies) {
        const file = this.context.resolve(path, specifier);
        if (file !== undefined && this.modules.has(file)) found.add(file);
      }
    }
    const result = [...found];
    this.edges.set(path, result);
    return result;
  }

  /** The declaration behind export `name` of `path`. */
  private exported(path: string, name: string, seen: Set<string>): Target | undefined {
    const facts = this.modules.get(path);
    const key = `${path}\n${name}`;
    if (facts === undefined || seen.has(key)) return undefined;
    seen.add(key);
    const local = facts.exports.get(name);
    if (local !== undefined) return this.binding(path, local, seen);
    const reexport = facts.reexports.get(name);
    const from = (specifier: string): string | undefined => this.context.resolve(path, specifier);
    if (reexport !== undefined) {
      const module = from(reexport.specifier);
      if (module === undefined || reexport.imported === '*') return undefined;
      return this.exported(module, reexport.imported, seen);
    }
    for (const star of name === 'default' ? [] : facts.stars) {
      const module = from(star);
      const target = module === undefined ? undefined : this.exported(module, name, seen);
      if (target !== undefined) return target;
    }
    return undefined;
  }

  /** The declaration the module-level name `name` of `path` stands for. */
  binding(path: string, name: string, seen = new Set<string>()): Target | undefined {
    const facts = this.modules.get(path);
    if (facts === undefined) return undefined;
    const imported = facts.imports.get(name);
    if (imported !== undefined) {
      const module = this.context.resolve(path, imported.specifier);
      // A namespace object exists before its module runs.
      if (module === undefined || imported.imported === '*') return undefined;
      return this.exported(module, imported.imported, seen);
    }
    if (facts.free.has(name)) {
      const module = this.injected(name);
      return module === undefined ? undefined : this.exported(module, name, seen);
    }
    return { module: path, local: name };
  }

  /** Every binding of another module that evaluating `path` reads. */
  candidates(path: string): readonly Candidate[] {
    const found = new Map<string, Candidate>();
    const expanded = new Map<string, boolean>();
    const visit = (
      at: string,
      reads: readonly EvalRead[],
      origin: EvalRead | undefined,
      late: boolean,
    ): void => {
      for (const read of reads) {
        const target = this.binding(at, read.name);
        const facts = target === undefined ? undefined : this.modules.get(target.module);
        if (target === undefined || facts === undefined) continue;
        const { name, line, column } = origin ?? read;
        const deferred = late || read.deferred;
        const initializedEarly = facts.hoisted.has(target.local) || facts.vars.has(target.local);
        // The module's own binding, read by another module's function it calls,
        // exists once its declaration ran.
        const early =
          target.module !== path ||
          (at !== path && isBefore({ line, column }, facts.initialized.get(target.local)));
        if (early && !initializedEarly) {
          const key = `${target.module}\n${line}:${column}`;
          if (found.get(key)?.deferred ?? true) {
            found.set(key, { target: target.module, name, line, column, deferred });
          }
        }
        const body = read.called ? facts.callables.get(target.local) : undefined;
        const id = `${target.module}\n${target.local}`;
        const known = expanded.get(id);
        if (body === undefined || known === false || (known === true && deferred)) continue;
        expanded.set(id, deferred);
        visit(target.module, body, origin ?? read, deferred);
      }
    };
    visit(path, this.modules.get(path)?.reads ?? [], undefined, false);
    return [...found.values()];
  }

  /** The import cycles: strongly connected components of two or more modules. */
  cycles(): readonly (readonly string[])[] {
    const order = new Map<string, number>();
    const low = new Map<string, number>();
    const stack: string[] = [];
    const onStack = new Set<string>();
    const result: string[][] = [];
    const enter = (path: string): void => {
      const index = order.size;
      order.set(path, index);
      low.set(path, index);
      stack.push(path);
      onStack.add(path);
    };
    const leave = (path: string): void => {
      if (low.get(path) !== order.get(path)) return;
      const component: string[] = [];
      let member: string | undefined;
      do {
        member = stack.pop();
        if (member === undefined) break;
        onStack.delete(member);
        component.push(member);
      } while (member !== path);
      if (component.length > 1) result.push(component.sort());
    };
    const lower = (path: string, value: number): void => {
      low.set(path, Math.min(low.get(path) ?? value, value));
    };
    for (const root of this.paths) {
      if (order.has(root)) continue;
      enter(root);
      const frames = [{ path: root, next: 0 }];
      for (let frame = frames.at(-1); frame !== undefined; frame = frames.at(-1)) {
        const dependency = this.dependencies(frame.path)[frame.next];
        if (dependency === undefined) {
          frames.pop();
          leave(frame.path);
          const parent = frames.at(-1);
          if (parent !== undefined) lower(parent.path, low.get(frame.path) ?? 0);
        } else {
          frame.next += 1;
          if (!order.has(dependency)) {
            enter(dependency);
            frames.push({ path: dependency, next: 0 });
          } else if (onStack.has(dependency)) lower(frame.path, order.get(dependency) ?? 0);
        }
      }
    }
    return result;
  }

  /** The order ESM evaluates the modules `entry` reaches in. */
  evaluationOrder(entry: string): readonly string[] {
    const started = new Set([entry]);
    const order: string[] = [];
    const frames = [{ path: entry, next: 0 }];
    for (let frame = frames.at(-1); frame !== undefined; frame = frames.at(-1)) {
      const dependency = this.dependencies(frame.path)[frame.next];
      if (dependency === undefined) {
        frames.pop();
        order.push(frame.path);
      } else {
        frame.next += 1;
        if (!started.has(dependency)) {
          started.add(dependency);
          frames.push({ path: dependency, next: 0 });
        }
      }
    }
    return order;
  }

  /** Whether the module at `path` awaits at its top level. */
  awaits(path: string): boolean {
    return this.modules.get(path)?.awaits ?? false;
  }
}

/** Every evaluation-time read that fails in some entry order, sorted by place. */
export function findEvalCycles(
  modules: readonly CycleModule[],
  context: CycleContext,
): readonly EvalCycle[] {
  const graph = new Graph(modules, context);
  const found = new Map<string, EvalCycle>();
  for (const cycle of graph.cycles()) {
    const candidates = new Map<string, readonly Candidate[]>();
    for (const path of cycle) {
      const reads = graph.candidates(path);
      if (reads.length > 0) candidates.set(path, reads);
    }
    if (candidates.size === 0) continue;
    for (const entry of cycle) {
      const order = graph.evaluationOrder(entry);
      const place = new Map(order.map((path, index) => [path, index]));
      const firstAwait = order.findIndex((path) => graph.awaits(path));
      for (const [index, path] of order.entries()) {
        for (const { target, name, line, column, deferred } of candidates.get(path) ?? []) {
          const finishes = place.get(target) ?? order.length;
          if (finishes < index) continue;
          // Nothing awaits before the target has run: a later microtask finds it.
          if (deferred && (firstAwait < 0 || firstAwait > finishes)) continue;
          found.set(`${path}\n${target}\n${line}:${column}`, {
            file: path,
            provider: target,
            name,
            line,
            column,
          });
        }
      }
    }
  }
  return [...found.values()].sort(
    (a, b) =>
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || a.line - b.line || a.column - b.column,
  );
}
