/**
 * Tests for <ClientAssetTags>: a client bundle's stylesheets, module preloads
 * and module scripts in that order, with the Turbo Drive markers, a nonce on
 * every tag only when one is passed (never drawn from the assets), and
 * nothing without assets.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createElement } from 'preact';
import { renderToString } from 'preact-render-to-string';

import { ClientAssetTags, type ClientAssetTagsProps } from '../../src/view/index.js';

const ASSETS = {
  styles: ['/assets/app-a1.css'],
  preloads: ['/assets/chunk-b2.js'],
  scripts: ['/assets/turbo-c3.js', '/assets/app-d4.js'],
};

const render = (props: ClientAssetTagsProps): string =>
  renderToString(createElement(ClientAssetTags, props));

describe('ClientAssetTags', () => {
  it('renders the stylesheets, then the preloads, then the scripts, in bundle order', () => {
    assert.equal(
      render({ assets: ASSETS }),
      '<link rel="stylesheet" href="/assets/app-a1.css" data-turbo-track="reload"/>' +
        '<link rel="modulepreload" href="/assets/chunk-b2.js"/>' +
        '<script type="module" src="/assets/turbo-c3.js" data-turbo-track="reload" data-turbo-eval="false"></script>' +
        '<script type="module" src="/assets/app-d4.js" data-turbo-track="reload" data-turbo-eval="false"></script>',
    );
  });

  it('sets a passed nonce on every tag', () => {
    const html = render({ assets: ASSETS, nonce: 'n0nce' });
    assert.equal(html.match(/ nonce="n0nce"/g)?.length, 4);
  });

  it('never reads the nonce the assets carry', () => {
    let drawn = false;
    const assets = Object.defineProperty({ ...ASSETS }, 'nonce', {
      get: () => {
        drawn = true;
        return 'drawn';
      },
    });
    assert.doesNotMatch(render({ assets }), /nonce/);
    assert.equal(drawn, false);
  });

  it('renders nothing without assets', () => {
    assert.equal(render({}), '');
  });
});
