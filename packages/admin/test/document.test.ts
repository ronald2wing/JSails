/**
 * Tests for the admin document shell: `renderAdminDocumentWithTheme` (title,
 * `data-theme`, the default theme CSS, custom CSS and token rules appended
 * after it, the client bundle's modules after the style), `documentPanel`, and
 * `panelDocumentOptions`, which lifts a panel's theme fields into document
 * options under a title.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  defineAdminPanel,
  panelDocumentOptions,
  renderAdminDocumentWithTheme,
} from '../src/index.js';
import { documentPanel } from '../src/document.js';

describe('renderAdminDocumentWithTheme', () => {
  it('renders a full document with a title', () => {
    const html = renderAdminDocumentWithTheme({ title: 'Hello' });
    assert.match(html, /<title>Hello<\/title>/);
  });

  it('sets data-theme on the html element and always emits the default theme CSS', () => {
    const html = renderAdminDocumentWithTheme({ title: 'Hi', theme: 'light' });
    assert.match(html, /<html[^>]*data-theme="light"/);
    assert.match(html, /--jsails-bg/);
  });

  it('omits the attribute when theme is undefined', () => {
    const html = renderAdminDocumentWithTheme({ title: 'Hi' });
    assert.doesNotMatch(html, /<html[^>]*data-theme/);
    assert.match(html, /--jsails-bg/);
  });
});

describe('admin stylesheet emission', () => {
  it('emits the stylesheet raw, so quotes and & survive inside <style>', () => {
    const html = renderAdminDocumentWithTheme({
      title: 'X',
      theme: 'dark',
      themeCustomization: { css: '.a { &:hover { font-family: "Segoe UI"; } }' },
    });
    const style = html.match(/<style>(.*?)<\/style>/s)?.[1] ?? '';
    assert.match(style, /\[data-theme="dark"\]/);
    assert.match(style, /input\[type="text"\]/);
    assert.match(style, /&:hover \{ font-family: "Segoe UI"; \}/);
    assert.doesNotMatch(style, /&quot;|&amp;/);
  });

  it('drops a theme service sheet whose theme name could end the <style> element', () => {
    const html = renderAdminDocumentWithTheme({
      title: 'X',
      themeTokens: {
        active: { '--jsails-bg': '#000' },
        themes: { '</style><script>alert(1)</script>': { '--jsails-bg': '#fff' } },
        activeName: undefined,
      },
    });
    assert.doesNotMatch(html, /<script>alert/);
    assert.equal(html.match(/<\/style>/g)?.length, 1);
    // The base sheet survives, so the page still renders styled.
    assert.match(html, /\[data-theme="dark"\]/);
  });

  it('keeps a safe theme service sheet after the base sheet', () => {
    const html = renderAdminDocumentWithTheme({
      title: 'X',
      themeTokens: {
        active: { '--jsails-bg': '#123456' },
        themes: { ocean: { '--jsails-bg': '#abcdef' } },
        activeName: 'ocean',
      },
    });
    const style = html.match(/<style>(.*?)<\/style>/s)?.[1] ?? '';
    assert.match(style, /\[data-theme="ocean"\] \{ --jsails-bg: #abcdef; \}/);
  });
});

describe('admin theme customization', () => {
  it('appends custom CSS after the default theme CSS', () => {
    const html = renderAdminDocumentWithTheme({
      title: 'X',
      themeCustomization: { css: 'body { font-size: 20px; }' },
    });
    const styleContent = html.match(/<style>(.*?)<\/style>/s)?.[1] ?? '';
    const defaultIndex = styleContent.indexOf('--jsails-bg');
    const customIndex = styleContent.indexOf('font-size: 20px');
    assert.ok(customIndex > defaultIndex, 'custom CSS must appear after default theme CSS');
  });

  it('serializes a token map as a :root rule after the default CSS', () => {
    const html = renderAdminDocumentWithTheme({
      title: 'X',
      themeCustomization: { tokens: { '--jsails-bg': '#123456' } },
    });
    const styleContent = html.match(/<style>(.*?)<\/style>/s)?.[1] ?? '';
    assert.match(styleContent, /:root \{ --jsails-bg: #123456; \}/);
    const defaultEnd = styleContent.indexOf('body { margin');
    const tokenStart = styleContent.indexOf(':root { --jsails-bg: #123456; }');
    assert.ok(tokenStart > defaultEnd, 'token rule must appear after default theme CSS');
  });

  it('merges both css and tokens, with tokens last', () => {
    const html = renderAdminDocumentWithTheme({
      title: 'X',
      themeCustomization: {
        css: 'body { font-size: 20px; }',
        tokens: { '--my-color': 'red' },
      },
    });
    const styleContent = html.match(/<style>(.*?)<\/style>/s)?.[1] ?? '';
    const cssIndex = styleContent.indexOf('font-size: 20px');
    const tokenIndex = styleContent.indexOf('--my-color: red');
    assert.ok(cssIndex > 0, 'css must be present');
    assert.ok(tokenIndex > cssIndex, 'token rule must appear after custom css');
  });
});

describe('admin client bundle', () => {
  const assets = {
    scripts: ['/assets/app-a1.js'],
    styles: ['/assets/app-c3.css'],
    preloads: ['/assets/shared-b2.js'],
  };

  it('loads the preloads, then the scripts, in the head after the style', () => {
    const html = renderAdminDocumentWithTheme({ title: 'X', clientAssets: assets });
    const styleEnd = html.indexOf('</style>');
    const preload = html.indexOf('<link rel="modulepreload" href="/assets/shared-b2.js"/>');
    const script = html.indexOf('<script type="module" src="/assets/app-a1.js"></script>');
    assert.ok(styleEnd >= 0, 'style element present');
    assert.ok(preload > styleEnd, 'preload after style');
    assert.ok(script > preload, 'script after preload');
  });

  it("links no stylesheet of the bundle: the site's styles are not the panel's", () => {
    const html = renderAdminDocumentWithTheme({ title: 'X', clientAssets: assets });
    assert.doesNotMatch(html, /app-c3\.css/);
  });

  it('carries the nonce of the request on every tag', () => {
    const html = renderAdminDocumentWithTheme({
      title: 'X',
      clientAssets: { ...assets, nonce: 'n0nce' },
    });
    assert.match(html, /<link rel="modulepreload" href="\/assets\/shared-b2.js" nonce="n0nce"\/>/);
    assert.match(html, /<script type="module" src="\/assets\/app-a1.js" nonce="n0nce"><\/script>/);
  });

  it('escapes a hostile URL through Preact attribute escaping', () => {
    const html = renderAdminDocumentWithTheme({
      title: 'X',
      clientAssets: { scripts: ['/x.js?q=" onload="alert(1)'], styles: [], preloads: [] },
    });
    assert.doesNotMatch(html, /onload="alert/);
    assert.match(html, /&quot; onload=&quot;alert/);
  });

  it('loads nothing without a bundle', () => {
    assert.doesNotMatch(renderAdminDocumentWithTheme({ title: 'X' }), /<script|modulepreload/);
  });
});

describe('documentPanel', () => {
  it("adds the request's client bundle to the panel", () => {
    const panel = defineAdminPanel({ authorize: () => true });
    const withAssets = documentPanel(panel, {
      clientAssets: () => ({ scripts: ['/assets/app-a1.js'], styles: [], preloads: [] }),
    });
    assert.deepEqual(withAssets.clientAssets?.scripts, ['/assets/app-a1.js']);
    assert.equal(withAssets.path, panel.path);
  });

  it('is the panel itself for a context without a bundle', () => {
    const panel = defineAdminPanel({ authorize: () => true });
    assert.equal(documentPanel(panel, {}), panel);
  });
});

describe('panelDocumentOptions', () => {
  it('lifts the panel theme fields under the given title', () => {
    const panel = defineAdminPanel({
      authorize: () => true,
      theme: 'dark',
      themeCustomization: { css: 'body { color: red; }' },
    });
    const clientAssets = { scripts: ['/assets/app-a1.js'], styles: [], preloads: [] };
    const options = panelDocumentOptions({ ...panel, clientAssets }, 'Dashboard');
    assert.equal(options.title, 'Dashboard');
    assert.equal(options.theme, 'dark');
    assert.deepEqual(options.themeCustomization, { css: 'body { color: red; }' });
    assert.deepEqual(options.clientAssets, clientAssets);
    assert.equal(options.themeTokens, undefined);
  });

  it('renders through renderAdminDocumentWithTheme with every field applied', () => {
    const panel = defineAdminPanel({
      authorize: () => true,
      theme: 'light',
    });
    const html = renderAdminDocumentWithTheme(
      panelDocumentOptions(
        { ...panel, clientAssets: { scripts: ['/app.js'], styles: [], preloads: [] } },
        'Dashboard',
      ),
    );
    assert.match(html, /<title>Dashboard<\/title>/);
    assert.match(html, /<html[^>]*data-theme="light"/);
    assert.match(html, /<script type="module" src="\/app.js"><\/script>/);
  });
});
