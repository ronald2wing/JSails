/**
 * Live reactivity contract (`jsails/live`): the key-only change record and
 * the server message, post-commit change capture of TypeORM entities, the
 * publication contract and its registry, and the change feed interface. The
 * server engine (live service, change feeds) and the transport live in
 * `@jsails/live`. Server-only: these modules import TypeORM.
 */

export {
  invalidation,
  isLiveChange,
  keyScalars,
  type JsonScalar,
  type LiveChange,
  type LiveChangeOp,
  type LiveRow,
} from './change-record.js';
export type { LiveServerMessage } from './server-message.js';
export {
  createChangeCapture,
  type ChangeCaptureHandle,
  type ChangeCaptureOptions,
  type LiveChangeListener,
} from './change-capture.js';
export {
  assertPublicationShape,
  definePublication,
  PublicationDefinitionError,
  PublicationShapeError,
  type LiveRequestInfo,
  type LiveUser,
  type PublicationAuthContext,
  type PublicationDefinition,
  type PublicationField,
  type PublicationModel,
  type PublicationQueryContext,
  type PublicationShapeErrorCode,
  type PublishedQuery,
} from './publication.js';
export {
  createPublicationRegistry,
  publicationRegistryToken,
  PublicationRegistryError,
  type ErasedPublication,
  type PublicationRegistry,
} from './publication-registry.js';
export type { LiveChangeFeed, LiveFeedUnsubscribe } from './change-feed.js';
