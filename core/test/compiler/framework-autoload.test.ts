/**
 * Tests for the catalog of bare names: every entry resolves to a supported
 * export, no name shadows something the platform or the language defines, and
 * a name offered to the client comes from a browser-safe module.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { BROWSER_SAFE_SUBPATHS } from '../../src/compiler/browser-safe.js';
import { FRAMEWORK_AUTOLOAD } from '../../src/compiler/framework-autoload.js';
import { isPlatformName } from '../../src/contracts/platform-names.js';

/** Taken before a test imports anything of the framework. */
const PLATFORM_GLOBALS = Object.getOwnPropertyNames(globalThis);

const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));

/** Packages that are client code themselves. */
const CLIENT_PACKAGES: ReadonlySet<string> = new Set(['preact/hooks', '@preact/signals']);

/** The catalog only grows on purpose: a name taken here is one no project may export. */
const CATALOG_CEILING = 63;

/** Words an expression may not name, and the names every module scope has. */
const RESERVED = [
  'arguments await break case catch class const continue debugger default delete do else enum eval',
  'export extends false finally for function if implements import in instanceof interface let new',
  'null package private protected public return static super switch this throw true try typeof',
  'undefined var void while with yield require',
].flatMap((line) => line.split(' '));

/** Reserved and contextual words, and the names every module scope has. */
const WORDS = [
  'abstract any arguments as async await boolean break case catch class const continue debugger',
  'declare default delete do else enum eval export extends false finally for from function get if',
  'implements import in infer instanceof interface is keyof let module namespace never new null',
  'number object of package private protected public readonly require return satisfies set static',
  'string super switch symbol this throw true try type typeof undefined unique unknown var void',
  'while with yield and or when',
].flatMap((line) => line.split(' '));

/** The global values TypeScript's DOM library declares. */
function domGlobals(): readonly string[] {
  const lib = join(dirname(ts.getDefaultLibFilePath({})), 'lib.dom.d.ts');
  return [
    ...readFileSync(lib, 'utf8').matchAll(/^declare (?:var|let|const|function) ([\w$]+)/gm),
  ].map((match) => match[1] ?? '');
}

/** The release tag of each export of a `jsails` subpath, from its API report. */
function exportTags(specifier: string): ReadonlyMap<string, string> {
  const subpath = specifier === 'jsails' ? 'index' : specifier.slice('jsails/'.length);
  const report = readFileSync(resolve(repoRoot, 'api', 'jsails', `${subpath}.api.md`), 'utf8');
  return new Map(
    [...report.matchAll(/^([\w$]+) \| [\w ]+ \| ([\w-]+) \|/gm)].map((match) => [
      match[1] ?? '',
      match[2] ?? '',
    ]),
  );
}

describe('isPlatformName', () => {
  it('holds every global of Node and of the DOM library, and every reserved word', () => {
    const dom = domGlobals();
    assert.ok(dom.includes('document') && PLATFORM_GLOBALS.includes('fetch'));
    const names = new Set([...PLATFORM_GLOBALS, ...dom, ...RESERVED]);
    assert.deepEqual(
      [...names].filter((name) => !isPlatformName(name)),
      [],
    );
  });

  it('holds no other name', () => {
    for (const name of [
      '',
      'q',
      'z',
      'defineJob',
      'Author',
      'toStringTag',
      'constructor',
      'from',
    ]) {
      assert.equal(isPlatformName(name), false, name);
    }
  });
});

describe('FRAMEWORK_AUTOLOAD', () => {
  it('holds each name once', () => {
    const names = FRAMEWORK_AUTOLOAD.map((entry) => entry.name);
    assert.deepEqual([...new Set(names)], names);
  });

  it("leaves what defines a job to the package that runs the app's jobs", () => {
    const names = new Set(FRAMEWORK_AUTOLOAD.map((entry) => entry.name));
    for (const name of ['defineJob', 'defineCommandJob', 'ApplicationJob']) {
      assert.equal(names.has(name), false, name);
    }
  });

  it('is a ratchet', () => {
    assert.equal(FRAMEWORK_AUTOLOAD.length, CATALOG_CEILING);
  });

  it('names an export of each module, of the kind it says', async () => {
    for (const { name, from, type } of FRAMEWORK_AUTOLOAD) {
      const module = (await import(from)) as Readonly<Record<string, unknown>>;
      assert.notEqual(module[name], undefined, `${from} exports no ${name}`);
      const isClass = typeof module[name] === 'function' && /^class\b/.test(String(module[name]));
      if (name !== 'z') assert.equal(type === true, isClass, `${from} ${name}`);
    }
  });

  it('names no internal export', () => {
    for (const { name, from } of FRAMEWORK_AUTOLOAD) {
      if (!from.startsWith('jsails/')) continue;
      const tag = exportTags(from).get(name);
      assert.ok(tag !== undefined && tag !== 'internal', `${from} ${name}: ${tag ?? 'unreported'}`);
    }
  });

  it('offers a client only names of browser-safe modules', () => {
    for (const { name, from, sides } of FRAMEWORK_AUTOLOAD) {
      if (sides === 'both') {
        assert.ok(
          BROWSER_SAFE_SUBPATHS.has(from) || CLIENT_PACKAGES.has(from),
          `${name}: ${from} is not browser-safe`,
        );
      }
    }
  });

  it('shadows no platform global, DOM global or word of the language', () => {
    const taken = new Set([...PLATFORM_GLOBALS, ...domGlobals(), ...WORDS]);
    assert.ok(taken.has('document') && taken.has('name'), 'the DOM library was read');
    assert.deepEqual(
      FRAMEWORK_AUTOLOAD.map((entry) => entry.name).filter((name) => taken.has(name)),
      [],
    );
  });

  it('holds no constant, error class, or mutating verb, and no name too short to search for', () => {
    for (const { name } of FRAMEWORK_AUTOLOAD) {
      assert.doesNotMatch(name, /^[A-Z][A-Z0-9_]+$/, name);
      assert.doesNotMatch(name, /Error$/, name);
      assert.doesNotMatch(
        name,
        /^(register|unregister|clear|reset|install|configure|set[A-Z])/,
        name,
      );
      assert.ok(name.length >= 3 || name === 'q' || name === 'z', name);
    }
  });
});
