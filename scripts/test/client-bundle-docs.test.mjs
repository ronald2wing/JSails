/**
 * What the shipped guides say about linking the client bundle, held to the
 * build: `jsails build` names every client file by its content
 * (`/assets/app-<hash>.js`) and the client manifest lists them, so no guide
 * links a bundle file by a fixed name, which would be a 404 in every app the
 * sample is copied into.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { repoPath, repoRoot, workspaceDirs } from '../workspaces.mjs';

/** A fixed name of the default entry's script or stylesheet, as the build wrote it before hashing. */
const FIXED_BUNDLE_URL = /\/assets\/app\.(?:js|css)\b/u;

/** The Markdown files under `dir`, at any depth. */
function markdownBelow(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => join(entry.parentPath, entry.name));
}

/** The guides: the docs site, the agent guides, and every workspace README. */
function guides() {
  return [
    ...markdownBelow(join(repoRoot, 'website', 'content', 'docs')),
    join(repoRoot, 'AGENTS.md'),
    join(repoRoot, 'core', 'AGENTS.md'),
    ...workspaceDirs().map((dir) => join(dir, 'README.md')),
  ].filter((file) => existsSync(file));
}

describe('the client bundle in the guides', () => {
  it('is never linked by a fixed file name', () => {
    const found = guides().flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, index) =>
          FIXED_BUNDLE_URL.test(line) ? [`${repoPath(file)}:${index + 1}`] : [],
        ),
    );
    assert.deepEqual(found, []);
  });

  it('recognises a fixed name, and not a hashed one', () => {
    assert.ok(FIXED_BUNDLE_URL.test("assets: { scripts: ['/assets/app.js'] }"));
    assert.ok(FIXED_BUNDLE_URL.test('<link href="/assets/app.css">'));
    assert.ok(!FIXED_BUNDLE_URL.test('(`/assets/app-<hash>.js`)'));
    assert.ok(!FIXED_BUNDLE_URL.test('/assets/app-1a2b3c4d.js'));
  });
});
