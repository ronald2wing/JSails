/**
 * Property: an index kept current with `update` equals a fresh scan of the
 * same tree, after any sequence of adds, edits, renames and deletes,
 * `.jsails` files and conflicting names included.
 */

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { forEachSeed, tempDir, type SeededRandom } from 'jsails/testing';

import { createProjectIndex } from '../../src/index.js';

const PATHS = [
  'pages/index.tsx',
  'pages/about.tsx',
  'pages/(marketing)/about.tsx',
  'pages/about.jsails',
  'pages/blog/[slug].tsx',
  'pages/blog/layout.tsx',
  'pages/team/team.jsails',
  'pages/team/team.ts',
  'pages/team.server.ts',
  'api/health.ts',
  'public/about',
  'public/api/health',
  'components/task-list.tsx',
  'components/taskList.tsx',
  'components/card.jsails',
  'components/card.server.ts',
  'components/panel/panel.jsails',
  'components/panel/panel.ts',
  'islands/like.jsails',
  'islands/like/like.jsails',
  'pages/_error.tsx',
  'commands/Report.ts',
  'app/error.ts',
  'jobs/send-mail.job.ts',
  'jobs/sendMail.job.ts',
  'commands/db/report.ts',
  'models/post.ts',
  'models/blog/post.ts',
  'models/author.mts',
  'app/utils/format.ts',
  'app/utils/again.ts',
  'app/access.ts',
  'shared/slug.ts',
  'shared/other.ts',
  'ui/card.jsails',
  'ui/card.tsx',
  'ui/other/card.jsails',
  'components/legacy.js',
] as const;

const CONTENTS = [
  'export default function Page() { return null; }\n',
  'export const slugify = 1;\n',
  "export * from './format.js';\n",
  'export const = 1;\n',
  'export function Card() { return null; }\n',
  '<template><p>x</p></template>\n',
  '<template><p>x</p></template>\n<script>\nexport const label = 1;\n</script>\n',
  [
    "import { ApplicationRecord } from '@jsails/database';",
    'export class Post extends ApplicationRecord {',
    '  declare title: string;',
    '}',
    '',
  ].join('\n'),
  [
    "import { ApplicationRecord } from '@jsails/database';",
    'export class Post extends ApplicationRecord {',
    '  declare tags: Map<string, string>;',
    '}',
    '',
  ].join('\n'),
  [
    "import { ApplicationRecord, defineTable, type Relation } from '@jsails/database';",
    'export class Author extends ApplicationRecord {',
    '  declare posts: Relation<Post[]>;',
    '}',
    "export const Tag = defineTable('tags', {});",
    '',
  ].join('\n'),
] as const;

/** One random change, applied to the disk and reported to the index. */
function step(
  random: SeededRandom,
  root: string,
  present: Map<string, string>,
  update: (path: string, source: string | null) => void,
): void {
  const write = (path: string, contents: string): void => {
    const absolute = join(root, ...path.split('/'));
    mkdirSync(join(absolute, '..'), { recursive: true });
    writeFileSync(absolute, contents);
    present.set(path, contents);
    update(path, contents);
  };
  const remove = (path: string): void => {
    rmSync(join(root, ...path.split('/')));
    present.delete(path);
    update(path, null);
  };
  const existing = [...present.keys()];
  const roll = random.int(0, 4);
  if (roll === 0 && existing.length > 0) {
    remove(random.pick(existing));
  } else if (roll === 1 && existing.length > 0) {
    const from = random.pick(existing);
    const to = random.pick(PATHS);
    if (to === from) return;
    const contents = readFileSync(join(root, ...from.split('/')), 'utf8');
    remove(from);
    write(to, contents);
  } else {
    write(random.pick(PATHS), random.pick(CONTENTS));
  }
}

describe('incremental index', () => {
  it('equals a fresh scan after every change', async (t) => {
    await forEachSeed(t, async (random) => {
      const root = tempDir(t);
      const present = new Map<string, string>();
      const index = await createProjectIndex(root);
      for (let round = 0; round < 30; round += 1) {
        step(random, root, present, (path, source) => index.update(path, source));
        const fresh = await createProjectIndex(root);
        assert.deepEqual(index.snapshot(), fresh.snapshot(), `after round ${round}`);
      }
    });
  });
});
