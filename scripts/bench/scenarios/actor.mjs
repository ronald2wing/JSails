/**
 * Actor scenarios: what deciding who a request acts for costs an anonymous
 * page request, in an app whose authenticator declares what the `auth`
 * plugin's does (two session cookies and `Authorization`).
 *
 * - `actor-anonymous` and `actor-anonymous-cookies` are the actor stage alone
 *   (`authenticateRequest`), a thousand calls a sample, for a browser's page
 *   request without cookies and with cookies of other things. The stage must
 *   stay under 3 us a call. A wall-clock bound would fail on a slow machine,
 *   so the gated counters are the ones that cost is made of: the promises and
 *   bytes a thousand calls create (a Cookie header parsed although it names no
 *   session cookie, or one more await, is far outside the band). The time a
 *   call takes is reported, and one over the target is a note.
 * - `page-anonymous-cookies` is the whole page request. Its authenticator
 *   throws, so a request that reached it would be answered 503 and fail the
 *   scenario.
 */

import { ORIGIN, requestFor } from '../app.mjs';

/** What the `auth` plugin's authenticator declares. */
const DECLARED = {
  cookieNames: ['better-auth.session_token', '__Secure-better-auth.session_token'],
  headerNames: ['authorization'],
};

/** A browser's page navigation. */
const PAGE = {
  path: '/',
  headers: {
    accept: 'text/html,application/xhtml+xml',
    'accept-encoding': 'gzip, deflate, br, zstd',
    'accept-language': 'en-GB,en;q=0.9',
    'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36',
  },
};

/** The same, with the cookies a visitor who never signed in carries. */
const PAGE_WITH_COOKIES = {
  ...PAGE,
  headers: {
    ...PAGE.headers,
    cookie:
      'theme=dark; locale=en-GB; _ga=GA1.1.1234567890.1700000000; consent=analytics%3Dno%26ads%3Dno; sidebar=collapsed',
  },
};

/** The most microseconds the actor stage of an anonymous page request may take. */
const TARGET_US = 3;

const stage = (name, request) => ({
  name,
  kind: 'stage',
  calls: 1000,
  targetUs: TARGET_US,
  async prepare({ load }) {
    const { authenticateRequest, defineAuthenticator } = await load('security/index.js');
    const authenticator = defineAuthenticator({
      ...DECLARED,
      authenticate() {
        throw new Error('an anonymous request reached the authenticator');
      },
    });
    const sent = requestFor(request);
    const accept = Object.freeze(['cookie']);
    const step = () => authenticateRequest(authenticator, sent, accept);
    const outcome = await step();
    if (outcome.kind !== 'actor' || outcome.actor.kind !== 'anonymous') {
      throw new Error(`the actor stage settled as ${outcome.kind}, not as an anonymous actor`);
    }
    return step;
  },
});

const APP_CONFIG = `import { authenticatorPlugin } from 'jsails/kernel';

export default {
  host: '127.0.0.1',
  port: 0,
  server: { origin: '${ORIGIN}' },
  plugins: {
    use: [
      authenticatorPlugin({
        ...${JSON.stringify(DECLARED)},
        authenticate() {
          throw new Error('an anonymous request reached the authenticator');
        },
      }),
    ],
  },
};
`;

export const scenarios = [
  stage('actor-anonymous', PAGE),
  stage('actor-anonymous-cookies', PAGE_WITH_COOKIES),
  {
    name: 'page-anonymous-cookies',
    kind: 'request',
    files: {
      'jsails.app.js': APP_CONFIG,
      'pages/index.js': "export default function Home() {\n  return 'hello';\n}\n",
    },
    request: PAGE_WITH_COOKIES,
    expectStatus: 200,
    drivers: ['fetch', 'listener'],
  },
];
