/**
 * Minimal {@link RequestContext} factory for generated and hand-written unit
 * tests.
 *
 * Route handlers and page `load` functions receive a `RequestContext`, not a
 * Hono context. Tests that call those functions directly should not have to
 * construct a fake one by hand. This helper builds the same context shape the
 * request pipeline builds, with a real `Request`, an anonymous actor unless
 * the test gives one, and a fresh root span.
 */

import { createRequestContext } from '../server/request-pipeline.js';

import type { RequestContext } from '../contracts/http.js';
import { createRootTrace } from '../context/trace-context.js';
import { anonymousActor, type Actor } from '../security/principal.js';
import type { ClientAddress } from '../security/request-origin.js';

/** Options for {@link createTestRequestContext}. */
export interface TestRequestContextOptions {
  /** Absolute request URL. Defaults to `http://localhost/`. */
  readonly url?: string | URL;
  /** HTTP method. Defaults to `GET`. */
  readonly method?: string;
  /** Request headers. */
  readonly headers?: HeadersInit;
  /** Route parameters, keyed by name. Defaults to `{}`. */
  readonly params?: Record<string, string>;
  /** The actor the context carries. Defaults to the anonymous actor. */
  readonly actor?: Actor;
  /**
   * The client the context reports, as the request pipeline would resolve it.
   * Defaults to an unknown client (an in-process request has no socket).
   */
  readonly client?: ClientAddress;
}

/**
 * Build a real `RequestContext` for a unit test.
 *
 * The returned context carries a live `Request`; mutate nothing global. The
 * default URL is deliberately absolute because `Request` rejects relative URLs
 * and page code may read `context.url`.
 */
export function createTestRequestContext(options: TestRequestContextOptions = {}): RequestContext {
  const url = options.url === undefined ? new URL('http://localhost/') : new URL(options.url);
  const request = new Request(url, {
    method: options.method ?? 'GET',
    ...(options.headers === undefined ? {} : { headers: options.headers }),
  });

  return createRequestContext({
    request,
    url,
    params: options.params ?? {},
    actor: options.actor ?? anonymousActor,
    trace: createRootTrace(),
    // The pipeline's view of a request with no `server.origin` configured:
    // the URL's own origin, not a canonical one.
    origin: { origin: url.origin, host: url.host, canonical: false },
    client: options.client ?? { via: 'unknown', bucket: 'unknown' },
  });
}
