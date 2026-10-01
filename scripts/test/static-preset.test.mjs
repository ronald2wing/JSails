/**
 * Tests for the static preset's `static-jsails-css` stage: the class written
 * only in a `.jsails` template must reach the stylesheet through the
 * `.jsails` `@source` of `ui/styles.css`, which Tailwind's automatic source
 * detection would otherwise hide. The proof's own Tailwind build runs in an
 * installed fixture (verify:starter); here a runner stands in for it and
 * answers what that build found.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';

import { repoRoot } from '../workspaces.mjs';
import { checkJsailsOnlyClass, sourceProofStylesheets } from '../verify-starter/static-preset.mjs';

const root = mkdtempSync(join(tmpdir(), 'jsails-static-preset-'));
after(() => rmSync(root, { recursive: true, force: true }));

/** The stylesheet `jsails create` writes for the static preset. */
const STARTER_STYLESHEET = readFileSync(
  join(repoRoot, 'core', 'templates', 'starter', 'ui', 'styles.css'),
  'utf8',
);

/** The `.jsails` `@source` line of the starter's stylesheet. */
const JSAILS_SOURCE_LINE = "@source '../**/*.jsails';";

/** The proof's stylesheets, by the path the stage writes each to. */
const PROOF_PATHS = ['ui/jsails-source-proof-kept.css', 'ui/jsails-source-proof-dropped.css'];

/**
 * A static fixture after its export: the `.jsails`-only class in
 * `pages/index.jsails` and in the exported stylesheet, as Tailwind's
 * detection puts it there with or without the `@source` line.
 */
function fixture(stylesheet) {
  const dir = mkdtempSync(join(root, 'app-'));
  const files = {
    'pages/index.jsails': '<template>\n  <h1 class="sm:text-6xl">Hi</h1>\n</template>\n',
    'client/main.ts': "import '../ui/styles.css';\n",
    'ui/styles.css': stylesheet,
    'out/assets/main-abc123.css': '.sm\\:text-6xl{font-size:3.75rem}\n',
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, dirname(path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/**
 * A runner that answers `found` as the proof's build would, recording each
 * script it ran and the proof stylesheets that stood in the fixture then.
 */
function runner(dir, found) {
  const calls = [];
  const run = async (script) => {
    calls.push({
      script,
      files: PROOF_PATHS.map((path) =>
        existsSync(join(dir, path)) ? readFileSync(join(dir, path), 'utf8') : undefined,
      ),
    });
    return { stdout: `building\nSOURCE_PROOF ${JSON.stringify(found)}\n` };
  };
  return { run, calls };
}

test("the proof's stylesheets switch detection off, and one drops the .jsails @source", () => {
  assert.ok(STARTER_STYLESHEET.includes(`\n${JSAILS_SOURCE_LINE}\n`));
  const { kept, dropped } = sourceProofStylesheets(STARTER_STYLESHEET);
  for (const stylesheet of [kept, dropped]) {
    assert.match(stylesheet, /^@import 'tailwindcss' source\(none\);$/m);
    assert.doesNotMatch(stylesheet, /^@import 'tailwindcss';$/m);
    assert.match(stylesheet, /^@plugin "daisyui"/m);
  }
  assert.ok(kept.includes(`\n${JSAILS_SOURCE_LINE}\n`));
  assert.doesNotMatch(dropped, /^@source .*\.jsails/m);
  assert.equal(
    dropped,
    kept.replace(`\n${JSAILS_SOURCE_LINE}`, ''),
    'only the .jsails @source differs',
  );
});

test('a stylesheet without the .jsails @source fails, though detection put the class in the export', async () => {
  const dir = fixture(STARTER_STYLESHEET.replace(`${JSAILS_SOURCE_LINE}\n`, ''));
  const { run, calls } = runner(dir, { kept: true, dropped: true });
  await assert.rejects(
    checkJsailsOnlyClass(dir, run),
    /ui\/styles\.css has no `@source` naming \.jsails files/,
  );
  assert.equal(calls.length, 0);
});

test('a stylesheet whose Tailwind import cannot switch detection off fails', () => {
  assert.throws(
    () =>
      sourceProofStylesheets(
        STARTER_STYLESHEET.replace("@import 'tailwindcss';", "@import 'tailwindcss' prefix(tw);"),
      ),
    /no plain `@import 'tailwindcss';`/,
  );
  const off = STARTER_STYLESHEET.replace(
    "@import 'tailwindcss';",
    "@import 'tailwindcss' source(none);",
  );
  assert.match(sourceProofStylesheets(off).kept, /^@import 'tailwindcss' source\(none\);$/m);
});

test('the class built through the .jsails @source and not without it passes, and the proof files are removed', async () => {
  const dir = fixture(STARTER_STYLESHEET);
  const { run, calls } = runner(dir, { kept: true, dropped: false });
  const report = await checkJsailsOnlyClass(dir, run);
  assert.match(
    report,
    /^\.sm\\:text-6xl \(written only in pages\/index\.jsails\) is in out\/assets\/main-abc123\.css/,
  );
  assert.equal(calls.length, 1);
  const [call] = calls;
  const { kept, dropped } = sourceProofStylesheets(STARTER_STYLESHEET);
  assert.deepEqual(call?.files, [kept, dropped]);
  assert.ok(call?.script.includes(JSON.stringify('.sm\\:text-6xl')));
  for (const path of PROOF_PATHS) assert.equal(existsSync(join(dir, path)), false, path);
});

test('the class missing with the @source, or built without it, fails', async () => {
  for (const [found, message] of [
    [{ kept: false, dropped: false }, /@source lines do not bring \.sm\\:text-6xl/],
    [{ kept: true, dropped: true }, /is still built, so the check cannot tell/],
  ]) {
    const dir = fixture(STARTER_STYLESHEET);
    await assert.rejects(checkJsailsOnlyClass(dir, runner(dir, found).run), message);
    for (const path of PROOF_PATHS) assert.equal(existsSync(join(dir, path)), false, path);
  }
});

test('a proof build that fails removes the proof files and fails the stage', async () => {
  const dir = fixture(STARTER_STYLESHEET);
  await assert.rejects(
    checkJsailsOnlyClass(dir, () => Promise.reject(new Error('vite: exit 1'))),
    /vite: exit 1/,
  );
  for (const path of PROOF_PATHS) assert.equal(existsSync(join(dir, path)), false, path);
});
