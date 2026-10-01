/**
 * The static preset's `.jsails` proofs (stages `static-jsails-css` and
 * `browser-static-island`).
 *
 * `checkJsailsOnlyClass` proves that the generated `ui/styles.css` hands
 * Tailwind the `.jsails` templates through its own `@source` line. A class
 * written only in a `.jsails` template (never in the stylesheet or the
 * client entry) must be in the export's hashed stylesheet, which alone
 * proves nothing: Tailwind's automatic source detection scans every file of
 * the project, `.jsails` included. So the check also builds the stylesheet in
 * the fixture with detection switched off (`source(none)`): with the
 * stylesheet's `@source` lines the class must be there, and with its
 * `.jsails` ones removed it must not, so the class arrives through those
 * lines and through nothing else. `STATIC_OUT_SERVER` serves `out/` as a
 * static host would, with no JSails runtime, and `runStaticIslandQa` loads
 * `/load-more` from it in Chromium: the `load-more` island hydrates with no
 * console warning or error, its markup after hydration is the markup the
 * export wrote, and its pager advances.
 */
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { openQaPage } from './browser.mjs';

/** The class the check looks for, and the `.jsails` file the starter writes it in. */
const JSAILS_ONLY_CLASS = Object.freeze({ name: 'sm:text-6xl', file: 'pages/index.jsails' });

/** The stylesheet's Tailwind import, with automatic source detection on or already off. */
const TAILWIND_IMPORT = /^@import\s+(['"])tailwindcss\1(\s+source\(none\))?\s*;$/;

/** A `@source` line naming `.jsails` files. */
const JSAILS_SOURCE = /^@source\s+(['"])[^'"]*\.jsails\1\s*;$/;

/** The line that marks what the proof printed. */
const PROOF_MARKER = 'SOURCE_PROOF ';

/** The selector Tailwind writes for a class name: every `:` escaped. */
function selectorOf(className) {
  return `.${className.replaceAll(':', '\\:')}`;
}

/**
 * The two stylesheets the proof builds from the generated `stylesheet`, both
 * with Tailwind's automatic source detection off: `kept`, with every
 * `@source` line, and `dropped`, without the ones naming `.jsails` files.
 * Throws when the stylesheet has no plain Tailwind import to switch
 * detection off on, or no `@source` naming `.jsails` files.
 */
export function sourceProofStylesheets(stylesheet) {
  const lines = stylesheet.split('\n');
  if (!lines.some((line) => TAILWIND_IMPORT.test(line.trim()))) {
    throw new Error(
      "ui/styles.css has no plain `@import 'tailwindcss';` to switch source detection off on",
    );
  }
  if (!lines.some((line) => JSAILS_SOURCE.test(line.trim()))) {
    throw new Error(
      'ui/styles.css has no `@source` naming .jsails files, so Tailwind finds the templates only by its detection',
    );
  }
  const detectionOff = lines.map((line) =>
    TAILWIND_IMPORT.test(line.trim()) ? "@import 'tailwindcss' source(none);" : line,
  );
  return {
    kept: detectionOff.join('\n'),
    dropped: detectionOff.filter((line) => !JSAILS_SOURCE.test(line.trim())).join('\n'),
  };
}

/** The proof's stylesheets, written beside `ui/styles.css` so their relative `@source` globs mean what they mean there. */
const PROOF_FILES = Object.freeze({
  kept: 'ui/jsails-source-proof-kept.css',
  dropped: 'ui/jsails-source-proof-dropped.css',
});

/**
 * A script for `node --input-type=module` in the fixture: build each of
 * {@link PROOF_FILES} with the fixture's Vite and `@tailwindcss/vite` and
 * print whether each one's CSS has `selector`.
 */
export function sourceProofScript(selector) {
  return `
  const { build } = await import('vite');
  const { default: tailwindcss } = await import('@tailwindcss/vite');
  const { join } = await import('node:path');
  const files = ${JSON.stringify(PROOF_FILES)};
  const selector = ${JSON.stringify(selector)};
  const found = {};
  for (const [name, file] of Object.entries(files)) {
    const result = await build({
      root: process.cwd(),
      configFile: false,
      logLevel: 'silent',
      publicDir: false,
      plugins: [tailwindcss()],
      build: { write: false, rolldownOptions: { input: join(process.cwd(), ...file.split('/')) } },
    });
    const css = (Array.isArray(result) ? result : [result])
      .flatMap((entry) => entry.output)
      .filter((chunk) => chunk.type === 'asset' && chunk.fileName.endsWith('.css'))
      .map((chunk) => (typeof chunk.source === 'string' ? chunk.source : new TextDecoder().decode(chunk.source)))
      .join('\\n');
    if (css === '') throw new Error('the ' + name + ' stylesheet built no CSS');
    found[name] = css.includes(selector);
  }
  console.log(${JSON.stringify(PROOF_MARKER)} + JSON.stringify(found));
`;
}

/** What the proof printed: whether the `kept` and the `dropped` stylesheet have the class. */
function proofResult(stdout) {
  const line = stdout.split('\n').find((entry) => entry.startsWith(PROOF_MARKER));
  if (line === undefined) throw new Error('the @source proof printed no result');
  const found = JSON.parse(line.slice(PROOF_MARKER.length));
  if (typeof found.kept !== 'boolean' || typeof found.dropped !== 'boolean') {
    throw new Error('the @source proof printed a malformed result');
  }
  return found;
}

/**
 * Fail unless the class only a `.jsails` template uses is in the exported
 * stylesheet and reaches Tailwind through the `.jsails` `@source` lines of
 * `ui/styles.css`. `runInFixture(script)` runs a `node --input-type=module`
 * script in the fixture and resolves with its `{ stdout }`.
 */
export async function checkJsailsOnlyClass(fixtureDir, runInFixture) {
  const { name, file } = JSAILS_ONLY_CLASS;
  if (!readFileSync(join(fixtureDir, ...file.split('/')), 'utf8').includes(name)) {
    throw new Error(`${file} no longer writes the class ${name}; pick another .jsails-only class`);
  }
  for (const other of ['ui/styles.css', 'client/main.ts']) {
    if (readFileSync(join(fixtureDir, ...other.split('/')), 'utf8').includes(name)) {
      throw new Error(`${other} writes ${name}, so it does not prove the .jsails @source`);
    }
  }
  const stylesheets = sourceProofStylesheets(
    readFileSync(join(fixtureDir, 'ui', 'styles.css'), 'utf8'),
  );
  const assets = join(fixtureDir, 'out', 'assets');
  const exported = readdirSync(assets).filter((entry) => entry.endsWith('.css'));
  if (exported.length === 0) throw new Error('the export has no stylesheet in out/assets/');
  const selector = selectorOf(name);
  const holder = exported.find((entry) =>
    readFileSync(join(assets, entry), 'utf8').includes(selector),
  );
  if (holder === undefined) {
    throw new Error(`no stylesheet in out/assets/ has ${selector}, which only ${file} uses`);
  }
  const written = Object.entries(PROOF_FILES).map(([variant, path]) => {
    const absolute = join(fixtureDir, ...path.split('/'));
    writeFileSync(absolute, stylesheets[variant]);
    return absolute;
  });
  let stdout;
  try {
    ({ stdout } = await runInFixture(sourceProofScript(selector)));
  } finally {
    for (const absolute of written) rmSync(absolute, { force: true });
  }
  const found = proofResult(stdout);
  if (!found.kept) {
    throw new Error(
      `with source detection off, ui/styles.css's @source lines do not bring ${selector} from ${file}`,
    );
  }
  if (found.dropped) {
    throw new Error(
      `with source detection off and no .jsails @source, ${selector} is still built, so the check cannot tell that the @source line brings it`,
    );
  }
  return `${selector} (written only in ${file}) is in out/assets/${holder}, and with source detection off it is built through the .jsails @source of ui/styles.css and not without it`;
}

/**
 * A script for `node --input-type=module` in the fixture: serve `out/` on a
 * free loopback port, a directory answered by its `index.html`, and print the
 * URL. It uses `node:http` only, as a static host knows nothing of JSails.
 */
export const STATIC_OUT_SERVER = `
  const { createServer } = await import('node:http');
  const { readFile, stat } = await import('node:fs/promises');
  const { extname, join, normalize, sep } = await import('node:path');
  const root = join(process.cwd(), 'out');
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.xml': 'application/xml', '.txt': 'text/plain' };
  const server = createServer(async (request, response) => {
    const path = normalize(join(root, decodeURIComponent(new URL(request.url, 'http://host').pathname)));
    if (path !== root && !path.startsWith(root + sep)) {
      response.writeHead(403).end();
      return;
    }
    try {
      const file = (await stat(path)).isDirectory() ? join(path, 'index.html') : path;
      const body = await readFile(file);
      response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1', () => {
    console.log('STATIC_OUT_AT http://127.0.0.1:' + server.address().port + '/');
  });
`;

/** The island's markup in an HTML document: what its marker element holds. */
function islandMarkup(html) {
  const start = html.indexOf('data-jsails-island="load-more"');
  if (start === -1) throw new Error('/load-more renders no load-more island');
  const open = html.indexOf('>', start) + 1;
  const close = html.indexOf('</jsails-island>', open);
  if (close === -1) throw new Error('the load-more island marker is not a <jsails-island>');
  return html.slice(open, close);
}

/**
 * Load `/load-more` from the static serve at `url`: the island hydrates
 * without a console warning or error, keeps the exported markup, and its
 * pager advances from page 1 to page 2.
 */
export async function runStaticIslandQa(url) {
  const target = new URL('/load-more', url).href;
  const exported = islandMarkup(await (await fetch(target)).text());
  const page = await openQaPage();
  const messages = [];
  try {
    page.on('pageerror', (error) => messages.push(`pageerror: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'warning' || message.type() === 'error') {
        messages.push(`${message.type()}: ${message.text()}`);
      }
    });
    await page.goto(target, { waitUntil: 'load' });
    const island = '[data-jsails-island="load-more"]';
    await page.waitForSelector(`${island}[data-hydrated="true"]`);
    const hydrated = await page.evaluate(
      (selector) => document.querySelector(selector)?.innerHTML ?? '',
      island,
    );
    if (hydrated !== exported) {
      throw new Error('the hydrated load-more island differs from the markup the export wrote');
    }
    const status = `${island} p.tabular`;
    const before = (await page.textContent(status))?.trim() ?? '';
    // Clicked where the page loaded, without scrolling: the load-more sentinel
    // sits right below the pager, and once it is in view its `loadMore` fires
    // after every render that leaves it there, advancing past page 2 at once.
    await page.locator(`${island} nav a:has-text("Next")`).dispatchEvent('click');
    await page.waitForFunction(
      (selector) => document.querySelector(selector)?.textContent?.includes('Page 2') === true,
      status,
    );
    const after = (await page.textContent(status))?.trim() ?? '';
    if (!before.startsWith('Page 1')) {
      throw new Error(`the island did not start on page 1 (observed ${JSON.stringify(before)})`);
    }
    if (messages.length > 0) {
      throw new Error(`the console reported while the island hydrated:\n${messages.join('\n')}`);
    }
    return { before, after };
  } finally {
    await page.close();
  }
}
