/**
 * Tests for the doc-comment fragment (`eslint/doc-comments.mjs`): the
 * repository config applies it to the repo tooling only, and planted code
 * reports a doc comment whose declaration is gone and nothing else.
 */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ESLint, Linter } from 'eslint';

import * as fragment from '../../eslint/doc-comments.mjs';
import { composeFragments } from '../eslint-fragments.mjs';
import { repoRoot } from '../workspaces.mjs';

const RULE = 'jsails/no-orphan-doc-comment';

describe('repository config', () => {
  it('applies the rule to the repo tooling only', async () => {
    const eslint = new ESLint({ cwd: repoRoot });
    const ruleState = async (file) =>
      (await eslint.calculateConfigForFile(join(repoRoot, file))).rules[RULE]?.[0] ?? 0;
    for (const file of [
      'scripts/check-declared-deps.mjs',
      'scripts/test/lint.test.mjs',
      'website/scripts/check-docs.mjs',
      'eslint/paths.mjs',
    ]) {
      assert.equal(await ruleState(file), 2, file);
    }
    assert.equal(await ruleState('core/src/index.ts'), 0);
  });
});

describe('doc-comment fragment on planted code', () => {
  const cwd = join(repoRoot, 'plant');
  const config = composeFragments([
    { file: 'eslint/doc-comments.mjs', configs: fragment.default, rules: fragment.rules },
  ]);
  const reports = (lines) =>
    new Linter({ cwd })
      .verify(lines.join('\n'), config, { filename: join(cwd, 'scripts/x.mjs') })
      .map((message) => [message.line, message.ruleId]);

  it('reports a doc comment that another one follows', () => {
    assert.deepEqual(
      reports([
        '/** The module. */',
        "import { a } from './a.mjs';",
        '/** Lost its declaration. */',
        '',
        '/** Documents b. */',
        'export const b = a;',
        '/** Also lost. */',
        '/**',
        ' * Documents c.',
        ' */',
        'export const c = b;',
      ]),
      [
        [3, RULE],
        [7, RULE],
      ],
    );
  });

  it('accepts a module header, a typedef, plain comments and documented code', () => {
    const body = [
      '/** The module. */',
      '/** @typedef {string} Id */',
      '/** Documents a. */',
      'export const a = 1;',
      '// Why b exists.',
      '/** Documents b. */',
      'export const b = 2;',
      '/** Trailing. */',
    ];
    assert.deepEqual(reports(body), []);
    assert.deepEqual(reports(['#!/usr/bin/env node', ...body]), []);
  });
});
