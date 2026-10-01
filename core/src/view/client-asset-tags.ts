/**
 * `<ClientAssetTags>`: the `<head>` tags that load one client bundle, for a
 * document shell. A `.jsails` template may not contain `<script>` (it would
 * be inline script, which a strict Content-Security-Policy refuses, and the
 * compiler owns the script blocks), so a shell written in `.jsails` renders
 * the bundle's tags through this component, and a TSX shell may do the same.
 *
 * The tags carry the markers the client runtime's soft navigation (Turbo
 * Drive) reads: `data-turbo-track="reload"` on the stylesheets and scripts
 * reloads the page when a deploy changes a content-hashed URL, and
 * `data-turbo-eval="false"` keeps the entry script from running again on
 * every navigation.
 *
 * The nonce is a prop of its own, never read from the assets: reading
 * `ClientAssets.nonce` draws the request's nonce, which only an app that
 * sends a nonce-based Content-Security-Policy needs, and a static export has
 * none.
 *
 * Browser-safe: Preact only.
 */

import { createElement, Fragment } from 'preact';

import type { ClientAssets } from '../contracts/http.js';
import type { ComponentChild } from './component-types.js';

/**
 * The props of {@link ClientAssetTags}.
 *
 * @public
 */
export interface ClientAssetTagsProps {
  /**
   * The bundle's files, as `context.clientAssets()` answers them; without
   * them (a render with no request context) nothing is rendered.
   */
  readonly assets?: Pick<ClientAssets, 'scripts' | 'styles' | 'preloads'> | undefined;
  /** The request's CSP nonce, set on every tag; pass it when the app sends a nonce policy. */
  readonly nonce?: string | undefined;
}

/**
 * The stylesheets, then the module preloads, then the module scripts of a
 * client bundle, in the order the bundle lists them.
 *
 * @public
 */
export function ClientAssetTags({ assets, nonce }: ClientAssetTagsProps): ComponentChild {
  if (assets === undefined) return null;
  const withNonce = nonce === undefined ? {} : { nonce };
  return createElement(
    Fragment,
    null,
    ...assets.styles.map((href) =>
      createElement('link', {
        key: `style:${href}`,
        rel: 'stylesheet',
        href,
        'data-turbo-track': 'reload',
        ...withNonce,
      }),
    ),
    ...assets.preloads.map((href) =>
      createElement('link', { key: `preload:${href}`, rel: 'modulepreload', href, ...withNonce }),
    ),
    ...assets.scripts.map((src) =>
      createElement('script', {
        key: `script:${src}`,
        type: 'module',
        src,
        'data-turbo-track': 'reload',
        'data-turbo-eval': 'false',
        ...withNonce,
      }),
    ),
  );
}
