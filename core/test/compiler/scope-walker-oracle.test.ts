/**
 * The scope walker against two oracles it shares no code with: the parser's own
 * type declarations say which fields hold an identifier that is read, so every
 * one of them is covered, and the TypeScript checker says which names each
 * source leaves free.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { parseSync } from 'rolldown/utils';
import ts from 'typescript';

import { collectFreeReferences } from '../../src/compiler/scope-walker.js';

/** Sources whose names are free, shadowed, hoisted or bound, in every position of the syntax. */
const CORPUS: Readonly<Record<string, readonly string[]>> = {
  'a.ts': [
    'a && b; c || d; e ?? f; (g && h) || i;',
    'a ? b : c; a + b; a in b; !a; typeof a; -a; void a; delete a.b; a, b;',
    'a(b, ...c); new A(b, ...c); a?.(b); a?.b; a?.[b]; a.b[c].d; (a);',
    'a`x${b}y${c}`; `x${a}`; [a, ...b, , c]; ({ a, b: c, [d]: e, ...f, g() { return h; } });',
    'a = b; a += b; a ??= b; a++; --a; a.b = c; a[b] = c;',
    '[a, b.c, [d], ...e] = f; [a = b] = c; ({ a, b: c, d: e = f, [g]: h, ...i } = j);',
    '[...[a, b]] = c; ({ ...a.b } = c); ({ a = b } = c); [(a as any)] = b;',
    'if (a) b; else c; while (a) b; do a; while (b); for (a; b; c) d; for (;;) { break; }',
    'for (a of b) c; for (a in b) c; for (a.b of c) d; for ([a, b = c] of d) e; for ({ a } of b) c;',
    'for (const a of b) a; for (let a in b) a; for (var v of w) v; v; for (let i = a; i; i++) i; i;',
    'switch (a) { case b: c; default: d; }',
    'switch (a) { case 0: let a = 1; a; let b = 2; } b;',
    'try { a; } catch { b; } finally { c; } try {} catch (e) { e; } e;',
    'try {} catch ({ a, b: [c = d] }) { a; b; c; }',
    'throw a;',
    'l: for (;;) { if (a) continue l; break l; } l;',
    'function f(a, b = a, { c, d: [e = g] }, ...h) { return [a, b, c, d, e, g, h, f]; } f; a;',
    'function f(a = x) { var x; return [a, x]; } function* g() { yield a; yield* b; } x;',
    'const f = (a, b = x) => { var x = a; return b; }; (a => a); (() => a); (async () => await a);',
    '(function f(a) { f; a; }); f; (function (f) { var g; f; g; }); g;',
    '{ function f() {} f; } f; if (a) { var v; let w; const x = 1; class C {} } v; w; x; C;',
    'class A extends B { [a] = b; static [c] = d; static e = f; #g = h; static { var v = i; v; } m(a = j) { return k; } get [l]() { return m; } } A; v;',
    'class A { accessor a = b; static accessor [c] = d; constructor(private p = q, readonly r: string) { p; r; q; } }',
    '(class extends A {}); (class C extends (a as any) { b = C; #p = 1; has(x) { return #p in y; } }); C;',
    '@a @b.c @d(e) class A { @f g = h; @i() j() {} k(@l m, @n() o) { m; } }',
    'abstract class A { abstract [a]: string; abstract [b](): void; abstract accessor [c]: string; }',
    'const { a, b: { c = d }, [e]: f, ...g } = h; a; b; c; f; g; let [i, , j = k, ...l] = i2; i; j; l;',
    'const a = b, c = a; let d; var e = e; using u = r; export const x = y;',
    'import a, { b as c, d } from "x"; import * as e from "y"; a; b; c; d; e;',
    'export { a, b as c, d as default }; export { e, f as g } from "x"; export * from "y"; export * as h from "z"; h;',
    'export default a;',
    'export default class extends A {}',
    'export default function () { return a; }',
    'export default (a, b);',
    'import("x"); import(a); import(a, b); import.meta.c;',
    'new.target; function f() { new.target; arguments; this; }'.slice('new.target; '.length),
    'a as any; a satisfies any; a!; <any>a; a<string>; (a as any)(b); a!.b; (<any>a).b; new A<string>(); a<string>(b);',
    'enum E { A = a, B = A, C = B | c, "D" = 1, F = D, G = E.A } E; A;',
    'const enum E { A = 1 } E.A; declare enum D { A } D;',
    'namespace N { export const a = b; var c; c; a; } N; a; c; namespace M.O { d; }',
    'declare const a: string; declare function f(a: string): void; declare class C {} a; f; C; b;',
    'function f(a: string): void; function f(a: any) { a; } abstract class C { m(a: string): void; m(a: any) { a; } }',
    'type T = string; interface I { a: string; [k: string]: string; m(p: string): void } let x: T; x; T2;'.replace(
      ' T2;',
      '',
    ),
    'let a: (p: string, q?: number) => void; let b: { [k in "x"]: string }; let c: [l: string]; type A<T> = T extends infer U ? U : never; a; b; c;',
    'let a: (...p: any) => void; let b: new ({ q, r: [s] }: any, ...t: any) => void; a; b;',
    'interface I { (...a: any): void; new (...b: any): void; m(...c: any): void; n({ d }: any): void }',
    'abstract class C { abstract m(...a: any): void; n({ b }: any): void; n(c: any) {} }',
    'declare function f(...a: any): void; declare class D { constructor(...b: any); m(...c: any): void }',
    'function f<T>(this: any, x: unknown): x is string { return y; } class C<T> implements I { m(): asserts this is I { z; } } interface I {}',
    'const v = 1; let t: typeof v; import type { T } from "x"; import { type U } from "y"; v as T as U;',
    'async () => { for await (const a of b) a; await using c = d; c; };',
    '"use strict"; a;',
  ],
  'a.cts': ['export = a;', 'import a = require("x"); a; b;'],
  'a.tsx': [
    '<A />; <a b="c" d={e} {...f}>{g}{...h}<I>text</I><></></a>;',
    '<a.B />; <A.b.C d={e}></A.b.C>; <_a />; <$b />; <a-b c-d="e" x:y="z" />;',
    '<A<string> b />; const B = () => <B>{c && <D e={<F />} />}</B>;',
    'class C { m() { return <this.x />; } }',
    '<A render={(p) => <p.B q={r}>{p}</p.B>} />; p;',
  ],
  'a.js': ['with_; a && b(c); export const d = e || 1;'],
};

/** "Cannot find name": alone, with a suggestion (another name, a member), or as a shorthand. */
const CANNOT_FIND_NAME: ReadonlySet<number> = new Set([2304, 2503, 2552, 2580, 2662, 2663, 18004]);

/** The compiler's answer: where `source` uses a name that nothing declares. */
function unresolvedNames(file: string, source: string): readonly number[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true);
  const host: ts.CompilerHost = {
    fileExists: (path) => path === file,
    readFile: () => undefined,
    getSourceFile: (path) => (path === file ? parsed : undefined),
    getDefaultLibFileName: () => 'lib.d.ts',
    getCurrentDirectory: () => '/',
    getCanonicalFileName: (path) => path,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    writeFile: () => undefined,
  };
  const program = ts.createProgram({
    rootNames: [file],
    options: {
      noLib: true,
      noResolve: true,
      allowJs: true,
      checkJs: true,
      types: [],
      target: ts.ScriptTarget.ESNext,
      module: file.endsWith('.cts') ? ts.ModuleKind.CommonJS : ts.ModuleKind.ESNext,
      moduleDetection: ts.ModuleDetectionKind.Force,
      jsx: ts.JsxEmit.Preserve,
      experimentalDecorators: true,
    },
    host,
  });
  const found = new Set<number>();
  for (const { code, start } of program.getSemanticDiagnostics(parsed)) {
    if (start !== undefined && CANNOT_FIND_NAME.has(code)) found.add(start);
  }
  return [...found].sort((a, b) => a - b);
}

type Node = { readonly type: string } & Readonly<Record<string, unknown>>;

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && typeof (value as Node).type === 'string';
}

function parse(file: string, source: string): Node {
  const { program, errors } = parseSync(file, source, { sourceType: 'unambiguous' });
  assert.deepEqual(
    errors.map((error) => error.message),
    [],
    source,
  );
  return program as unknown as Node;
}

/** Visit every child of every node of `node`, with the field it is in. */
function visitFields(node: Node, visit: (parent: Node, field: string, child: Node) => void): void {
  for (const [field, value] of Object.entries(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (!isNode(child)) continue;
      visit(node, field, child);
      visitFields(child, visit);
    }
  }
}

/** The fields of the syntax tree that the parser's types say can hold a read identifier. */
function referenceFields(): ReadonlySet<string> {
  const file = join(
    dirname(createRequire(import.meta.url).resolve('@oxc-project/types/package.json')),
    'types.d.ts',
  );
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext);
  const aliases = new Map<string, ts.TypeNode>();
  const interfaces = new Map<string, ts.InterfaceDeclaration>();
  for (const statement of source.statements) {
    if (ts.isTypeAliasDeclaration(statement)) aliases.set(statement.name.text, statement.type);
    if (ts.isInterfaceDeclaration(statement)) interfaces.set(statement.name.text, statement);
  }
  const holds = (type: ts.TypeNode): boolean => {
    if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type)) return type.types.some(holds);
    if (ts.isArrayTypeNode(type)) return holds(type.elementType);
    if (!ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName)) return false;
    const name = type.typeName.text;
    if (name === 'Array') return (type.typeArguments ?? []).some(holds);
    if (name === 'IdentifierReference') return true;
    const alias = aliases.get(name);
    return alias !== undefined && holds(alias);
  };
  const literals = (type: ts.TypeNode): readonly string[] => {
    if (ts.isUnionTypeNode(type)) return type.types.flatMap(literals);
    if (ts.isLiteralTypeNode(type) && ts.isStringLiteral(type.literal)) return [type.literal.text];
    if (!ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName)) return [];
    const alias = aliases.get(type.typeName.text);
    return alias === undefined ? [] : literals(alias);
  };
  const found = new Set<string>();
  for (const declaration of interfaces.values()) {
    const types = new Map(
      declaration.members.flatMap((member) =>
        ts.isPropertySignature(member) && member.type !== undefined && ts.isIdentifier(member.name)
          ? [[member.name.text, member.type] as const]
          : [],
      ),
    );
    const kind = types.get('type');
    for (const [field, type] of types) {
      if (kind === undefined || field === 'parent' || !holds(type)) continue;
      for (const name of literals(kind)) found.add(`${name}.${field}`);
    }
  }
  return found;
}

/** Fields that hold an identifier no module of an app reads as a value at run time. */
const NOT_VALUES: ReadonlySet<string> = new Set([
  // A module is strict code, which has no `with`; V8's `%name()` is not syntax of a module.
  'WithStatement.object',
  'V8IntrinsicExpression.arguments',
  // An abstract member has no initializer.
  'TSAbstractAccessorProperty.value',
  'TSAbstractPropertyDefinition.value',
  // Types, and the namespace half of `import a = b.c`.
  'TSClassImplements.expression',
  'TSInterfaceHeritage.expression',
  'TSMethodSignature.key',
  'TSPropertySignature.key',
  'TSTypeReference.typeName',
  'TSQualifiedName.left',
  'TSTypeQuery.exprName',
  'TSImportEqualsDeclaration.moduleReference',
  // The other module's name for what is imported or re-exported.
  'ImportSpecifier.imported',
  'ExportAllDeclaration.exported',
  'ExportSpecifier.exported',
  // The key of a shorthand pattern is its value too, which is what is read.
  'Property.key',
]);

const SOURCES = Object.entries(CORPUS).flatMap(([file, sources]) =>
  sources.map((source) => [file, source] as const),
);

describe('the scope walker', () => {
  it('finds exactly the names the compiler cannot find', () => {
    for (const [file, source] of SOURCES) {
      const at = (start: number): string => `${source.slice(start).match(/^[\w$]+/)?.[0]}@${start}`;
      const program = parse(file, source) as unknown as Parameters<typeof collectFreeReferences>[0];
      const found = collectFreeReferences(program)
        .filter((reference) => !['arguments', 'undefined'].includes(reference.name))
        .map((reference) => at(reference.start));
      assert.deepEqual(found, unresolvedNames(file, source).map(at), source);
    }
  });

  it('is compared in every field the parser can put a read identifier in', () => {
    const free = new Set<string>();
    for (const [file, source] of SOURCES) {
      const unresolved = new Set(unresolvedNames(file, source));
      visitFields(parse(file, source), (parent, field, child) => {
        if (child.type !== 'Identifier' || !unresolved.has(child['start'] as number)) return;
        free.add(`${parent.type}.${field}`);
      });
    }
    const missing = [...referenceFields()].filter(
      (field) => !NOT_VALUES.has(field) && !free.has(field),
    );
    assert.deepEqual(missing, []);
  });

  it('reads the parser types it is checked against', () => {
    const fields = referenceFields();
    for (const field of [
      'LogicalExpression.left',
      'ArrayPattern.elements',
      'CallExpression.callee',
    ]) {
      assert.ok(fields.has(field), field);
    }
    for (const field of NOT_VALUES) assert.ok(fields.has(field), `${field} holds no identifier`);
  });
});
