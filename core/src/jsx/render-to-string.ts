/**
 * Thin server-rendering wrapper over Preact's render-to-string.
 *
 * JSails owns no HTML escaping/sanitizing logic and no virtual DOM: traversal
 * and escaping are Preact's. `renderToString` is synchronous and renders a
 * fully-resolved tree. Async data belongs in a page module's `load`
 * (`contracts/render.ts`) and is passed in as props before rendering; Preact
 * function components render synchronously and must not return a Promise.
 *
 * It takes what a component renders, not only an element: a compiled
 * `.jsails` component and a page-tree function return any {@link RenderChild}
 * (text, a list, `null`), and the page renderer renders that result inside a
 * fragment, so a test that calls a component with its props renders what the
 * page renderer would.
 */

import { Fragment, h, isValidElement } from 'preact';
import { renderToString as preactRenderToString } from 'preact-render-to-string';

import type { RenderChild } from '../contracts/component.js';

/**
 * Synchronously render what a component renders to an HTML string: an
 * element as it is, and anything else (text, a number, a list, `null`)
 * inside a fragment.
 */
export function renderToString(node: RenderChild, context?: unknown): string {
  return preactRenderToString(isValidElement(node) ? node : h(Fragment, null, node), context);
}
