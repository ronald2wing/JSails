/**
 * Tests for the portable-path fragment (`eslint/paths.mjs`): the repository
 * config applies both bans to core source except the path module itself and
 * the third to the repo tooling except its path module, and planted code
 * reports exactly the forms the fragment documents, and nothing on the
 * portable forms.
 */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ESLint, Linter } from 'eslint';
import tseslint from 'typescript-eslint';

import * as paths from '../../eslint/paths.mjs';
import { composeFragments } from '../eslint-fragments.mjs';
import { repoRoot } from '../workspaces.mjs';

const RULES = ['jsails/no-raw-dynamic-import', 'jsails/no-separator-conversion'];
const TOOLING_RULE = 'jsails/no-native-path-text';

describe('repository config', () => {
  it('applies both bans to core/src, not to the path module, packages or tests', async () => {
    const eslint = new ESLint({ cwd: repoRoot });
    const ruleState = async (file) => {
      const { rules } = await eslint.calculateConfigForFile(join(repoRoot, file));
      return RULES.map((rule) => rules[rule]?.[0] ?? 0);
    };
    assert.deepEqual(await ruleState('core/src/server/api-routes.ts'), [2, 2]);
    assert.deepEqual(await ruleState('core/src/support/project-paths.server.ts'), [0, 0]);
    assert.deepEqual(await ruleState('packages/live/src/plugin.ts'), [0, 0]);
    assert.deepEqual(await ruleState('core/test/x.test.ts'), [0, 0]);
  });

  it('applies the tooling ban to scripts/ and website/scripts/, not to their path module', async () => {
    const eslint = new ESLint({ cwd: repoRoot });
    const ruleState = async (file) =>
      (await eslint.calculateConfigForFile(join(repoRoot, file))).rules[TOOLING_RULE]?.[0] ?? 0;
    for (const file of [
      'scripts/build-codemap.mjs',
      'scripts/gates/cli-graph.mjs',
      'scripts/test/jamal-boundary.test.mjs',
      'website/scripts/check-docs.mjs',
    ]) {
      assert.equal(await ruleState(file), 2, file);
    }
    assert.equal(await ruleState('scripts/workspaces.mjs'), 0);
    assert.equal(await ruleState('core/src/server/api-routes.ts'), 0);
  });
});

describe('path fragment on planted code', () => {
  const cwd = join(repoRoot, 'plant');
  const config = [
    { files: ['**/*.{ts,mjs}'], languageOptions: { parser: tseslint.parser } },
    ...composeFragments([
      {
        file: 'eslint/paths.mjs',
        configs: paths.default,
        restrictedSyntax: paths.restrictedSyntax,
        rules: paths.rules,
      },
    ]),
  ];

  /** `[line, rule]` for every report on `lines`, linted as `file`. */
  const reports = (lines, file = 'core/src/x.ts') =>
    new Linter({ cwd })
      .verify(lines.join('\n'), config, { filename: join(cwd, file) })
      .map((message) => [message.line, message.ruleId]);

  const banned = [
    'await import(file);',
    'await import(pathToFileURL(file).href);',
    'await import(`${href}?v=1`);',
    "await import('./a' + name);",
    "const parts = rel.split(sep).join('/');",
    "const parts = rel.split(path.sep).join('/');",
    "if (sep === '\\\\') windows = true;",
    "const windows = path.sep !== '/';",
    "const first = relative(root, file).split('/')[0];",
    "const first = path.join(a, b).split('/');",
    "const id = relative(root, file).replace(/\\\\/g, '/');",
    "const id = resolve(file).replaceAll('\\\\', '/');",
    "const id = filename.replaceAll('\\\\', '/');",
    "const id = filename.replace(/\\\\/g, '/');",
    "const id = filename.split('\\\\').join('/');",
  ];
  const allowed = [
    "await import('node:fs');",
    'await import(`node:path`);',
    'await importFile(file);',
    'await importModule(specifier);',
    "const segments = route.split('/');",
    "const id = toPosixId(relative(root, file)).split('/');",
    "const stem = relative(root, file).replace(/\\.ts$/, '');",
    "const escaped = value.replace(/\\\\/g, '\\\\\\\\');",
    'const parts = text.split(separator);',
    "const lines = text.split('\\n');",
    "const quoted = value.replaceAll('\\\\', '\\\\\\\\');",
  ];

  it('reports every banned form once, with the rule that bans it', () => {
    const found = reports(banned);
    assert.deepEqual(
      found.map(([line]) => line),
      banned.map((_, index) => index + 1),
    );
    assert.deepEqual(
      found.map(([, rule]) => rule),
      [...Array(4).fill(RULES[0]), ...Array(11).fill(RULES[1])],
    );
  });

  it('reports nothing on the portable forms', () => {
    assert.deepEqual(reports(allowed), []);
  });

  it('exempts the path module and leaves packages alone', () => {
    assert.deepEqual(reports(banned, 'core/src/support/project-paths.server.ts'), []);
    assert.deepEqual(reports(banned, 'packages/live/src/plugin.ts'), []);
  });

  it('reports a native path used as text in the tooling, and nothing on the portable forms', () => {
    const bannedText = [
      'console.log(`wrote ${relative(root, file)}`);',
      'const message = `${path.relative(root, file)}: no header`;',
      'const record = { location: relative(root, file) };',
      'const ids = files.map((file) => relative(root, file));',
      'function id(file) { return relative(root, file); }',
      "const id = relative(root, file).split('\\\\').join('/');",
      "const id = relative(root, file).replaceAll('\\\\', '/');",
      'const row = [pkg, relative(root, file)];',
      'hash.update(relative(base, file));',
      'console.error(relative(root, file));',
      "problems.push(relative(root, file) + ': missing');",
      "problems.push('missing: ' + relative(root, file));",
      'text += relative(root, file);',
      "const record = { file: relative(root, file) || '.' };",
      "console.log(relative(root, file) ?? '.');",
      "console.log(`${known ? relative(root, file) : '?'}`);",
      'report.file = relative(root, file);',
      'const entry = ledger[relative(root, file)];',
      'const ledger = { [relative(root, file)]: 1 };',
      'const listed = relative(root, file) in ledger;',
      'throw new Error(relative(root, file));',
      'const ids = new Set([path.relative(root, file)]);',
      'function* ids() { yield relative(root, file); }',
      'class Id { file = relative(root, file); }',
      "const line = `${relative(root, file).slice(1).replace(/ts$/, 'js')}`;",
      'console.log(String(relative(root, file)));',
      'const id = { file: posix.join(where, relative(root, file)) };',
      'const id = path?.relative(root, file) + suffix;',
    ];
    const portable = [
      'console.log(`wrote ${repoPath(file)}`);',
      'const id = posix(relative(root, file));',
      "const built = join(root, relative(src, file)).replace(/ts$/, 'js');",
      'const path = relative(root, file);',
      "const line = `${parts.join('/')}`;",
      "const path = relative(root, file) || '.';",
      'console.log(toPosix(relative(root, file)));',
      "console.log(relative(root, file).split(sep).join('/'));",
      "console.log(relative(root, file).replaceAll(sep, '/'));",
      "if (relative(root, file).startsWith('..')) outside = true;",
      "const at = relative(root, file) === '' ? 'root' : 'below';",
      'console.log(isAbsolute(relative(root, file)), basename(relative(root, file)));',
      'const id = path.posix.relative(from, to);',
      'const ids = [posix.relative(from, to), dir.relative];',
      'const stem = relative(root, file).slice(0, -3);',
    ];
    for (const file of ['scripts/x.mjs', 'website/scripts/x.mjs']) {
      assert.deepEqual(
        reports(bannedText, file),
        bannedText.map((_, index) => [index + 1, TOOLING_RULE]),
      );
      assert.deepEqual(reports(portable, file), []);
    }
    assert.deepEqual(reports(bannedText, 'scripts/workspaces.mjs'), []);
  });
});
