/**
 * Live reactivity engine and transport (`@jsails/live`).
 *
 * The contract it implements (publications, the registry, change capture, the
 * change record and server message, the `LiveChangeFeed` interface) is
 * `jsails/live`. This package supplies the live service, the change feeds and
 * the appender in front of them, the Socket.IO transport, and the `live`
 * plugin that wires them onto an application. It is server-only; browser
 * islands import `@jsails/live/client`.
 */

export {
  createLiveService,
  type LiveService,
  type LiveServiceOptions,
  type LiveSubscribeRequest,
  type LiveSubscriptionHandle,
} from './live-service.js';
export {
  createChangeAppender,
  type ChangeAppender,
  type ChangeAppenderOptions,
} from './appender.js';
export { createMemoryChangeFeed } from './memory-change-feed.js';
export { createValkeyChangeFeed, type ValkeyChangeFeedOptions } from './valkey-change-feed.js';
export {
  attachLiveSocket,
  type LiveHandshake,
  type LiveSocketHandle,
  type LiveSocketOptions,
  type LiveUserResolver,
} from './socket-transport.js';
export { LiveFeedErrors, LiveTransportErrors } from './live-errors.js';
export { livePlugin, type LivePluginOptions } from './plugin.js';
export { livePlugin as default } from './plugin.js';
