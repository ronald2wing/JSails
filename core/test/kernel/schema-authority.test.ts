/**
 * The schema authority's reach, held over the shipped sources of core and
 * every package:
 *
 * - its brand is checked at runtime: no object but one the kernel minted
 *   passes `isSchemaAuthority`, and `jsails/kernel` exports no way to mint;
 * - no public subpath or barrel re-exports `mintSchemaAuthority`, and only
 *   the plugin resolver imports the module that defines it, besides the
 *   kernel barrel's check-only re-export;
 * - no module that the plugin state stores or the admin surface reach
 *   through their runtime imports, static or dynamic, can construct one:
 *   the resolver, the one minter, is not among them, and none of them names
 *   `mintSchemaAuthority`.
 */

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { parseSync } from 'rolldown/utils';

import * as kernel from '../../src/kernel/index.js';
import { toPosixId } from '../../src/support/project-paths.server.js';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const AUTHORITY_MODULE = 'core/src/kernel/activation/schema-authority.ts';
const RESOLVER = 'core/src/kernel/resolve-plugins.ts';

/** Every TypeScript source under core/src and packages/<name>/src, by repo-relative id. */
function sources(): ReadonlyMap<string, string> {
  const roots = [join(REPO, 'core', 'src')];
  for (const name of readdirSync(join(REPO, 'packages'))) {
    const src = join(REPO, 'packages', name, 'src');
    if (existsSync(src)) roots.push(src);
  }
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        files.set(toPosixId(relative(REPO, path)), readFileSync(path, 'utf8'));
      }
    }
  };
  for (const dir of roots) walk(dir);
  return files;
}

const SOURCES = sources();

interface Node {
  readonly type: string;
  readonly [field: string]: unknown;
}

function isNode(value: unknown): value is Node {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}

function walkNodes(node: Node, visit: (node: Node) => void): void {
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type') continue;
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) walkNodes(item, visit);
    } else if (isNode(value)) walkNodes(value, visit);
  }
}

function literal(node: unknown): string | undefined {
  return isNode(node) && node.type === 'Literal' && typeof node['value'] === 'string'
    ? node['value']
    : undefined;
}

/** Whether every specifier of an import or export is type-only. */
function typeOnly(node: Node): boolean {
  if (node['importKind'] === 'type' || node['exportKind'] === 'type') return true;
  const specifiers = node['specifiers'];
  if (!Array.isArray(specifiers) || specifiers.length === 0) return false;
  return specifiers.every(
    (specifier) =>
      isNode(specifier) &&
      (specifier['importKind'] === 'type' || specifier['exportKind'] === 'type'),
  );
}

/** The specifiers a source loads at runtime: value imports, re-exports and dynamic imports. */
function runtimeImports(id: string, text: string): string[] {
  const program = parseSync(id, text, { sourceType: 'module' }).program as unknown as Node;
  const found: string[] = [];
  walkNodes(program, (node) => {
    if (
      node.type === 'ImportDeclaration' ||
      node.type === 'ExportNamedDeclaration' ||
      node.type === 'ExportAllDeclaration'
    ) {
      const source = literal(node['source']);
      if (source !== undefined && !typeOnly(node)) found.push(source);
    } else if (node.type === 'ImportExpression') {
      const source = literal(node['source']);
      if (source !== undefined) found.push(source);
    }
  });
  return found;
}

/** A source id for `path` (a `.js` specifier's `.ts`/`.tsx`, or a directory's index). */
function sourceId(path: string): string | undefined {
  const base = path.replace(/\.js$/, '');
  for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) {
    const id = toPosixId(relative(REPO, candidate));
    if (SOURCES.has(id)) return id;
  }
  return undefined;
}

/** The source behind a workspace package's export target (`./dist/src/x.js`). */
function exportSource(packageDir: string, subpath: string): string | undefined {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
    exports?: Record<string, unknown>;
  };
  const entry = manifest.exports?.[subpath];
  const target =
    typeof entry === 'string'
      ? entry
      : typeof entry === 'object' && entry !== null
        ? (entry as Record<string, unknown>)['default']
        : undefined;
  if (typeof target !== 'string' || !target.startsWith('./dist/src/')) return undefined;
  return sourceId(join(packageDir, 'src', target.slice('./dist/src/'.length)));
}

function packageDirOf(name: string): string | undefined {
  if (name === 'jsails') return join(REPO, 'core');
  if (!name.startsWith('@jsails/')) return undefined;
  const dir = join(REPO, 'packages', name.slice('@jsails/'.length));
  return existsSync(join(dir, 'package.json')) ? dir : undefined;
}

/** The source a specifier in `from` resolves to, when it is one of this repo's. */
function resolveImport(from: string, specifier: string): string | undefined {
  if (specifier.startsWith('.')) return sourceId(resolve(REPO, dirname(from), specifier));
  const parts = specifier.split('/');
  const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] as string);
  const dir = packageDirOf(name);
  if (dir === undefined || !statSync(dir).isDirectory()) return undefined;
  const rest = specifier.slice(name.length);
  return exportSource(dir, rest === '' ? '.' : `.${rest}`);
}

const IMPORTS = new Map(
  [...SOURCES].map(([id, text]) => [
    id,
    runtimeImports(id, text).flatMap((specifier) => resolveImport(id, specifier) ?? []),
  ]),
);

function reachableFrom(entries: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...entries];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(IMPORTS.get(id) ?? []));
  }
  return seen;
}

/** The plugin state stores and the admin surface (its routes and everything it registers). */
function entryPoints(): string[] {
  return [...SOURCES.keys()].filter(
    (id) =>
      id.startsWith('packages/admin/src/') ||
      id.startsWith('packages/marketplace/src/') ||
      (/^packages\/[^/]+\/src\/(?:.*\/)?[^/]*store[^/]*\.tsx?$/.test(id) &&
        !id.includes('/testing/')),
  );
}

describe('schema authority', () => {
  it('is minted only by the kernel and checked at runtime', () => {
    assert.equal('mintSchemaAuthority' in kernel, false, 'jsails/kernel cannot mint');
    for (const forged of [{}, Object.freeze(Object.create(null) as object), null, 'authority']) {
      assert.equal(kernel.isSchemaAuthority(forged), false);
    }
  });

  it('is defined in a module only the resolver and the check-only barrel import', () => {
    const importers = [...IMPORTS]
      .filter(([, targets]) => targets.includes(AUTHORITY_MODULE))
      .map(([id]) => id)
      .sort();
    assert.deepEqual(importers, ['core/src/kernel/index.ts', RESOLVER]);
    const barrel = SOURCES.get('core/src/kernel/index.ts') ?? '';
    assert.doesNotMatch(barrel, /\bmintSchemaAuthority\b/);
    const reexports = [...SOURCES]
      .filter(
        ([id, text]) =>
          id !== AUTHORITY_MODULE && id !== RESOLVER && /\bmintSchemaAuthority\b/.test(text),
      )
      .map(([id]) => id);
    assert.deepEqual(reexports, [], 'no other source names the minting function');
  });

  it('cannot be constructed from a plugin state store or the admin surface', () => {
    const entries = entryPoints();
    assert.ok(
      entries.some((id) => id.startsWith('packages/admin/src/routes/')),
      'admin routes',
    );
    assert.ok(entries.includes('packages/config/src/store.ts'), 'a plugin state store');
    const reachable = reachableFrom(entries);
    assert.ok(reachable.size > entries.length, 'the walk follows imports');
    assert.equal(reachable.has(RESOLVER), false, 'the one minter is out of their reach');
    assert.deepEqual(
      [...reachable].filter(
        (id) => id !== AUTHORITY_MODULE && /\bmintSchemaAuthority\b/.test(SOURCES.get(id) ?? ''),
      ),
      [],
      'no module they reach names the minting function',
    );
  });
});
