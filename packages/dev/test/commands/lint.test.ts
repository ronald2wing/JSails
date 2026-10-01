/**
 * `jsails lint` over real ESLint, typescript-eslint and TypeScript (sfc-plan
 * §3.6): typed rules see a `.jsails` component through its shadow and are
 * reported at its own line and column (a floating promise in `<script
 * setup>`, an unnecessary condition in a template expression, also one whose
 * entities were decoded), a folder component's script through its shadow
 * only, a fix applied to the source only where it edits Verbatim text, never
 * where it touches generated code and never where its text would end the
 * attribute it lands in, a component with a type error not linted, and what
 * the project lacks. With an ESLint stand-in: a fix pass after which a
 * component does not lower, or the project does not sync, fails the run, and
 * the shadows are linted once more after the last fix pass.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import { isRegistryError } from 'jsails/errors';
import { tempDir } from 'jsails/testing';

import { formatLintMessage, type LintProjectOptions } from '../../src/commands/lint.js';
import type { EslintMessage, EslintResult } from '../../src/lint/eslint-host.js';
import { write } from '../build/project-fixture.js';
import { at, eslintConfig, lint, lintFixture } from '../lint/lint-fixture.js';

const PAGE = [
  '<script setup lang="ts">',
  "const title: string = 'Home';",
  'function ping(): Promise<number> {',
  '  return Promise.resolve(1);',
  '}',
  'ping();',
  '</script>',
  '',
  '<template>',
  "  <h1>{{ title ?? 'none' }}</h1>",
  '  <p>{{ (title as string).length }}</p>',
  '</template>',
  '',
].join('\n');

const FOLDER_SCRIPT = [
  "const label: string = 'New';",
  'function ping(): Promise<number> {',
  '  return Promise.resolve(1);',
  '}',
  'ping();',
  '',
].join('\n');

const UTIL = [
  'export function later(): Promise<void> {',
  '  return Promise.resolve();',
  '}',
  'later();',
  '',
].join('\n');

/** recommendedTypeChecked, with the typed `no-unnecessary-condition`. */
const CONFIG = eslintConfig(['recommendedTypeChecked'], {
  extra:
    "  { files: ['**/*.{ts,tsx}'], rules: { '@typescript-eslint/no-unnecessary-condition': 'error' } },",
});

/**
 * A rule that replaces each `return` of a fragment, which only a generated
 * page function has: its fix starts in code the compiler generated and covers
 * the template.
 */
const GAP_FIX_CONFIG = eslintConfig(['recommendedTypeChecked'], {
  extra: [
    '  {',
    "    files: ['**/*.{ts,tsx}'],",
    '    plugins: {',
    '      local: {',
    '        rules: {',
    "          'return-null': {",
    "            meta: { type: 'suggestion', fixable: 'code', schema: [] },",
    '            create: (context) => ({',
    '              ReturnStatement(node) {',
    "                if (node.argument?.type !== 'JSXFragment') return;",
    "                context.report({ node, message: 'return null', fix: (fixer) => fixer.replaceText(node, 'return null;') });",
    '              },',
    '            }),',
    '          },',
    '        },',
    '      },',
    '    },',
    "    rules: { 'local/return-null': 'error' },",
    '  },',
  ].join('\n'),
});

/** The stylistic presets, whose fixes write double-quoted strings, and `quotes: double`. */
const QUOTES_CONFIG = eslintConfig(['recommendedTypeChecked', 'stylisticTypeChecked'], {
  extra: "  { files: ['**/*.{ts,tsx}'], rules: { quotes: ['error', 'double'] } },",
});

/** A page whose bound attribute's code is copied from between double quotes. */
const ATTRIBUTE_PAGE = [
  '<script setup lang="ts">',
  'const role = String(Math.random());',
  '</script>',
  '',
  '<template>',
  `  <p :title="/^adm/.test(role) ? 'a' : 'b'">x</p>`,
  '</template>',
  '',
].join('\n');

/** A page whose string literal `'v<n>'` the ESLint stand-in reports and fixes. */
const COUNTER_PAGE = [
  '<script setup lang="ts">',
  "const title = 'v0';",
  '</script>',
  '',
  '<template>',
  '  <h1>{{ title }}</h1>',
  '</template>',
  '',
].join('\n');

/**
 * An ESLint stand-in: no author file is linted (the test passes no
 * patterns), and each shadow gets the messages `report` answers for its text,
 * which may change the project as well.
 */
function standIn(
  root: string,
  report: (text: string) => readonly EslintMessage[],
): NonNullable<LintProjectOptions['eslint']> {
  class StandIn {
    static readonly version = '10.0.0';
    static outputFixes(): Promise<void> {
      return Promise.resolve();
    }
    lintFiles(patterns: readonly string[]): Promise<EslintResult[]> {
      return Promise.resolve(
        patterns.map((filePath) => ({
          filePath,
          messages: report(readFileSync(filePath, 'utf8')),
        })),
      );
    }
  }
  return { ESLint: StandIn, options: { cwd: root } };
}

/**
 * The counter literal `'v<n>'` of a shadow reported as the warning `v<n>`
 * (which alone fails no run), with a fix to `'v<n + 1>'` while `n` is below
 * `fixUpTo`.
 */
function counter(text: string, fixUpTo: number): readonly EslintMessage[] {
  const match = /'v(\d+)'/.exec(text);
  if (match === null) return [];
  const value = Number(match[1]);
  const before = text.slice(0, match.index).split('\n');
  const line = before.length;
  const column = (before.at(-1)?.length ?? 0) + 1;
  const end = match.index + match[0].length;
  const fix: EslintMessage['fix'] =
    value < fixUpTo ? { range: [match.index, end], text: `'v${value + 1}'` } : undefined;
  return [
    {
      ruleId: 'local/counter',
      severity: 1,
      message: `v${value}`,
      line,
      column,
      endLine: line,
      endColumn: column + match[0].length,
      ...(fix === undefined ? {} : { fix }),
    },
  ];
}

const refused = (code: string) => (error: unknown) =>
  isRegistryError(error) && (error as unknown as { code: string }).code === code;

const sortedOf = (list: readonly string[]): string[] => [...list].sort();

/** Each message as printed, without typescript-eslint's wording. */
const brief = (messages: readonly Parameters<typeof formatLintMessage>[0][]): string[] =>
  messages.map((message) => formatLintMessage({ ...message, message: '' }).slice(0, -2)).sort();

describe('jsails lint', () => {
  it('reports typed rules on a .jsails component at its own positions', async (t) => {
    const root = lintFixture(t, {
      'eslint.config.js': CONFIG,
      'pages/index.jsails': PAGE,
      'ui/badge/badge.jsails': '<template>\n  <span>{{ label }}</span>\n</template>\n',
      'ui/badge/badge.ts': FOLDER_SCRIPT,
      'ui/util.ts': UTIL,
    });
    const result = await lint(root);
    assert.deepEqual(result.untyped, []);
    assert.deepEqual(result.generated, []);
    assert.deepEqual(
      brief(result.messages),
      sortedOf([
        `pages/index.jsails:${at(PAGE, 'ping();')}: error @typescript-eslint/no-floating-promises`,
        `pages/index.jsails:${at(PAGE, "title ?? 'none'")}: error @typescript-eslint/no-unnecessary-condition`,
        `pages/index.jsails:${at(PAGE, 'title as string')}: error @typescript-eslint/no-unnecessary-type-assertion`,
        // The folder script through its shadow: the binding only its template
        // reads is not unused.
        `ui/badge/badge.ts:${at(FOLDER_SCRIPT, 'ping();')}: error @typescript-eslint/no-floating-promises`,
        `ui/util.ts:${at(UTIL, 'later();')}: error @typescript-eslint/no-floating-promises`,
      ]),
    );
    assert.equal(result.code, 1);
    assert.deepEqual(
      result.messages.map((message) => message.origin),
      ['source', 'source', 'source', 'source', 'file'],
    );
  });

  it('applies a fix that edits author text, and never one that touches generated code', async (t) => {
    const root = lintFixture(t, { 'eslint.config.js': GAP_FIX_CONFIG, 'pages/index.jsails': PAGE });
    const result = await lint(root, { fix: true });
    assert.equal(result.fixed, 1);
    assert.equal(
      readFileSync(join(root, 'pages', 'index.jsails'), 'utf8'),
      PAGE.replace('(title as string)', '(title)'),
    );
    // The generated return covers the template: it is reported at the first
    // author text it covers (the first element's tag name), and its fix,
    // which would rewrite generated code, is not applied.
    assert.deepEqual(
      result.messages
        .filter((message) => message.ruleId === 'local/return-null')
        .map((message) => `${message.file}:${message.position?.line}:${message.position?.column}`),
      [`pages/index.jsails:${at(PAGE, 'h1>')}`],
    );
    assert.ok(
      result.messages.some(
        (message) => message.ruleId === '@typescript-eslint/no-floating-promises',
      ),
    );
  });

  it('never writes a fix whose text would end the attribute it lands in', async (t) => {
    const about = ATTRIBUTE_PAGE.replace('/^adm/.test(role)', 'role.length > 2');
    const root = lintFixture(t, {
      'eslint.config.js': QUOTES_CONFIG,
      'pages/index.jsails': ATTRIBUTE_PAGE,
      'pages/about.jsails': about,
    });
    const result = await lint(root, { fix: true });
    // `role.startsWith("adm")` and `"a"` would close `:title="…"`: refused,
    // so both files are as written and every problem is still reported.
    assert.equal(readFileSync(join(root, 'pages', 'index.jsails'), 'utf8'), ATTRIBUTE_PAGE);
    assert.equal(readFileSync(join(root, 'pages', 'about.jsails'), 'utf8'), about);
    assert.equal(result.fixed, 0);
    assert.doesNotMatch(result.stderr.join('\n'), /sfc\./);
    const reported = brief(result.messages);
    for (const expected of [
      `pages/index.jsails:${at(ATTRIBUTE_PAGE, '/^adm/')}: error @typescript-eslint/prefer-string-starts-ends-with`,
      `pages/index.jsails:${at(ATTRIBUTE_PAGE, "'a'")}: error quotes`,
      `pages/about.jsails:${at(about, "'b'")}: error quotes`,
    ]) {
      assert.ok(reported.includes(expected), expected);
    }
    assert.equal(result.code, 1);
  });

  it('reports a bound expression whose entities were decoded at its own position', async (t) => {
    const page = [
      '<script setup lang="ts">',
      'const list: number[] = [];',
      '</script>',
      '',
      '<template>',
      `  <p :title="list &amp;&amp; 'x'">x</p>`,
      '</template>',
      '',
    ].join('\n');
    const root = lintFixture(t, { 'eslint.config.js': CONFIG, 'pages/index.jsails': page });
    const result = await lint(root);
    assert.deepEqual(result.generated, []);
    assert.deepEqual(brief(result.messages), [
      `pages/index.jsails:${at(page, 'list &amp;')}: error @typescript-eslint/no-unnecessary-condition`,
    ]);
    assert.equal(result.code, 1);
  });

  it('fails when a component does not lower after a fix pass', async (t) => {
    const root = lintFixture(t, { 'pages/index.jsails': COUNTER_PAGE });
    let calls = 0;
    const eslint = standIn(root, (text) => {
      calls += 1;
      // Written while the fix is: the next sync finds a component that does not lower.
      if (calls === 1) {
        write(root, { 'pages/broken.jsails': `<template>\n  <p :title="'">x</p>\n</template>\n` });
      }
      return counter(text, 1);
    });
    const result = await lint(root, { fix: true, patterns: [], eslint });
    assert.equal(result.fixed, 1);
    assert.equal(result.failed, 1);
    assert.equal(result.code, 1);
    assert.match(result.stderr.join('\n'), /pages\/broken\.jsails:2:\d+: error sfc\./);
  });

  it('fails when the project does not sync after a fix pass, keeping what was reported', async (t) => {
    const root = lintFixture(t, { 'pages/index.jsails': COUNTER_PAGE });
    let calls = 0;
    const eslint = standIn(root, (text) => {
      calls += 1;
      if (calls === 1) {
        write(root, {
          'pages/about.tsx': 'export default () => null;\n',
          'pages/about/index.tsx': 'export default () => null;\n',
        });
      }
      return counter(text, 1);
    });
    const result = await lint(root, { fix: true, patterns: [], eslint });
    assert.equal(result.fixed, 1);
    assert.equal(result.code, 1);
    assert.match(result.stderr.join('\n'), /duplicate_route/);
    // Linted before the fix, so mapped through that lowering.
    assert.deepEqual(
      result.messages.map((message) => `${formatLintMessage(message)}`),
      [`pages/index.jsails:${at(COUNTER_PAGE, "'v0'")}: warning local/counter: v0`],
    );
  });

  it('lints the shadows once more after the last fix pass, as ESLint does', async (t) => {
    const root = lintFixture(t, { 'pages/index.jsails': COUNTER_PAGE });
    const eslint = standIn(root, (text) => counter(text, Number.POSITIVE_INFINITY));
    const result = await lint(root, { fix: true, patterns: [], eslint });
    // Ten passes fix, the last lints what they left.
    const fixed = COUNTER_PAGE.replace("'v0'", "'v10'");
    assert.equal(result.fixed, 10);
    assert.equal(readFileSync(join(root, 'pages', 'index.jsails'), 'utf8'), fixed);
    assert.deepEqual(
      result.messages.map((message) => `${formatLintMessage(message)}`),
      [`pages/index.jsails:${at(fixed, "'v10'")}: warning local/counter: v10`],
    );
    assert.deepEqual(result.generated, []);
    assert.equal(result.code, 0);
  });

  it('does not lint a component that does not type-check, and fails', async (t) => {
    const root = lintFixture(t, {
      'eslint.config.js': CONFIG,
      'pages/index.jsails': '<template>\n  <h1>{{ titel }}</h1>\n</template>\n',
    });
    const result = await lint(root);
    assert.deepEqual(result.untyped, ['pages/index.jsails']);
    assert.deepEqual(result.messages, []);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr.join('\n'),
      /^pages\/index\.jsails: not linted, it does not type-check/m,
    );
  });

  it('says what the project lacks: ESLint, or a config that lints the shadows', async (t: TestContext) => {
    const bare = tempDir(t);
    write(bare, { 'package.json': '{ "type": "module" }\n', 'pages/index.jsails': PAGE });
    await assert.rejects(lint(bare), refused('dev.eslint_not_installed'));

    const root = lintFixture(t, {
      'eslint.config.js': CONFIG.replace(
        'export default [',
        "export default [\n  { ignores: ['**/.jsails/**'] },",
      ),
      'pages/index.jsails': PAGE,
    });
    await assert.rejects(lint(root), refused('dev.shadows_ignored'));
  });
});
