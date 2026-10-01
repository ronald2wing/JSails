/**
 * Browser entry for the static blog.
 *
 * Imports the stylesheet and starts the client runtime, which owns soft
 * navigation through Turbo Drive and hydrates every island in the document.
 * The build registers the islands of `islands/` before this module runs, so
 * the entry names none of them.
 *
 * There is no manual `hydrate`, `fetch`, or `history` call here; the runtime
 * owns navigation. A startup failure is reported once with a fixed message and
 * leaves no state behind, so the server-rendered markup stays usable.
 */

import { startClient } from '../app/application-client.js';

import '../ui/styles.css';

startClient().catch((error: unknown) => {
  console.error('jsails: client startup failed', error);
});
