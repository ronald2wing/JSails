/**
 * Tests for the `sfc-default` gate (`scripts/gates/sfc-default.mjs`): what
 * counts as a view written in code (JSX, or a call of `h` or `createElement`
 * imported from `preact`, in a `.ts`, `.tsx` or `.template` source), where
 * it looks, and how the permanent list and the ledger judge what it finds.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { loadParser } from '../api-report.mjs';
import { STAYS, codeViews, isCodeView, judge } from '../gates/sfc-default.mjs';
import { repoRoot } from '../workspaces.mjs';

let parse;
before(async () => {
  parse = await loadParser(repoRoot);
});

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const write = (root, files) => {
  for (const [path, text] of Object.entries(files)) {
    const absolute = join(root, ...path.split('/'));
    mkdirSync(join(absolute, '..'), { recursive: true });
    writeFileSync(absolute, text);
  }
};

describe('a view written in code', () => {
  it('is JSX, or a call of h or createElement imported from preact', () => {
    const views = {
      'a.tsx': 'export const A = () => <p>a</p>;\n',
      'b.tsx': 'export const B = () => <>b</>;\n',
      'c.ts': "import { h } from 'preact';\nexport const C = () => h('p', null, 'c');\n",
      'd.ts':
        "import { createElement as el } from 'preact';\nexport const D = () => el('p', null);\n",
      'e.tsx.template': 'export default function E() { return <main />; }\n',
      'f.ts':
        "import { h, type VNode } from 'preact';\nexport function f(): VNode { return [1].map(() => h('i', null))[0]!; }\n",
    };
    for (const [path, source] of Object.entries(views)) {
      assert.equal(isCodeView(source, path, parse), true, path);
    }
  });

  it('is not a type import, an h of another module, an uncalled factory, or a file of another language', () => {
    const sources = {
      'a.ts': "import type { VNode } from 'preact';\nexport type A = VNode;\n",
      'b.ts': "import { h } from 'hastscript';\nexport const b = h('p');\n",
      'c.ts': "import { h } from 'preact';\nexport { h };\n",
      'd.ts': "import { render } from 'preact';\nexport const d = render;\n",
      'e.tsx': 'export const e = 1 < 2;\n',
      'f.d.ts': 'export declare const F: () => JSX.Element;\n',
      'g.jsails': '<template><p>g</p></template>\n',
      'h.ts': "import { type h } from 'preact';\nexport type H = typeof h;\n",
    };
    for (const [path, source] of Object.entries(sources)) {
      assert.equal(isCodeView(source, path, parse), false, path);
    }
  });

  it('fails on a source that does not parse, so a view cannot hide behind a syntax error', () => {
    assert.throws(
      () => isCodeView('export const = ;\n', 'broken.ts', parse),
      /broken\.ts does not parse/,
    );
  });
});

describe('the gate', () => {
  it('reads the starters view directories, the site pages and islands, and every package src', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sfc-default-'));
    roots.push(root);
    const view = 'export default () => <p>x</p>;\n';
    write(root, {
      'package.json': JSON.stringify({ workspaces: ['core', 'packages/*'] }),
      'core/package.json': '{}',
      'core/src/view/island.tsx': view,
      'core/templates/starter/pages/index.tsx': view,
      'core/templates/starter/ui/card.tsx.template': view,
      'core/templates/starter/islands/counter.tsx': view,
      'core/templates/starter/server/content.tsx': view,
      'core/templates/starter/test/page.test.tsx': view,
      'packages/admin/package.json': '{}',
      'packages/admin/src/page.ts':
        "import { h } from 'preact';\nexport const p = () => h('p', null);\n",
      'packages/admin/src/plain.ts': 'export const plain = 1;\n',
      'packages/admin/test/page.test.tsx': view,
      'packages/admin/dist/src/page.js': view,
      'website/pages/index.tsx': view,
      'website/client/islands/theme.tsx': view,
      'website/client/main.tsx': view,
      'website/src/content/docs.tsx': view,
    });
    assert.deepEqual(await codeViews(root, parse), [
      'core/templates/starter/islands/counter.tsx',
      'core/templates/starter/pages/index.tsx',
      'core/templates/starter/ui/card.tsx.template',
      'packages/admin/src/page.ts',
      'website/client/islands/theme.tsx',
      'website/pages/index.tsx',
    ]);
  });

  it('passes what the permanent list or the ledger holds, and fails a new view, a fixed entry and a stale permanent one', () => {
    const ledger = {
      entries: [
        { id: 'packages/a/src/listed.ts', reason: 'r', fixedBy: 'SFC-18' },
        { id: 'packages/a/src/converted.ts', reason: 'r', fixedBy: 'SFC-18' },
      ],
    };
    const stays = [
      { path: 'packages/a/src/stays.ts', reason: 'r' },
      { path: 'packages/a/src/gone.ts', reason: 'r' },
    ];
    const failures = judge(
      ['packages/a/src/listed.ts', 'packages/a/src/new.tsx', 'packages/a/src/stays.ts'],
      stays,
      ledger,
    );
    assert.equal(failures.length, 3, failures.join('\n'));
    assert.match(failures[0] ?? '', /^packages\/a\/src\/gone\.ts is on the permanent list/);
    assert.match(failures[1] ?? '', /^packages\/a\/src\/new\.tsx is a view in TSX or h\(\)/);
    assert.match(failures[2] ?? '', /^fixed: packages\/a\/src\/converted\.ts/);
  });

  it('lists each permanent file once, with its reason', () => {
    const paths = STAYS.map((entry) => entry.path);
    assert.deepEqual(paths, [...new Set(paths)]);
    for (const entry of STAYS) assert.ok(entry.reason.length > 0, entry.path);
  });
});
