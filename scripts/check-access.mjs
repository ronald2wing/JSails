/**
 * The access matrix over the framework's own apps (`check:access`, the
 * `access` gate).
 *
 * It runs `accessMatrix` (`jsails/testing`) over:
 *
 * - one fixture app per first-party plugin that serves HTTP, assembled from
 *   the built workspaces: the framework's own surfaces (probes,
 *   introspection, the server-component transport, the public files), the
 *   dev plugin, `@jsails/auth` with every optional surface on,
 *   `@jsails/blog`, `@jsails/admin` with every first-party admin plugin,
 *   `@jsails/mail`'s preview and `@jsails/webhook`;
 * - each starter preset that serves HTTP (`starter`, `admin`, `blog`,
 *   `saas`; `cli` serves none), generated into
 *   `test-results/access/starters/<preset>`, its server modules built by
 *   `@jsails/dev` (`jsails()` alone: the preset's Vite config also holds
 *   plugins this checkout does not install, and the matrix loads no browser
 *   bundle) and assembled in process with `createTestApp`.
 *
 * Every app authenticates through `accessMatrixAuthenticator`, its one
 * authenticator: a fixture passes it to `createApp`, or to the auth plugin's
 * `authenticator` option where the auth plugin provides the app's; a starter
 * keeps its own config, its auth plugin is given it, and a starter without
 * the auth plugin gains a plugin providing it (a credential reaching a
 * surface that reads one is then judged in every app). Nothing connects to
 * a database.
 *
 * Each app's matrix is written to `test-results/access/<app>.json`. A
 * violation is ledgered per app and invariant (`<app>:<invariant>`) in
 * `scripts/expected-failures/access.json`, the pending ledger, with the
 * package that makes it hold: an unlisted violation fails, and so does a
 * listed one that holds now (remove it with the fix).
 *
 * The invariants only say something about the requests the matrix could
 * make, so the gate also fails when the matrix itself went blind:
 *
 * - an app identified no caller of a credential kind its surfaces accept (the administrator persona for the cookie, the
 *   exact-scope token for a token): its authenticator is not
 *   `accessMatrixAuthenticator`, and every rule about identified callers
 *   would be judged on no row;
 * - a surface of the route-registration snapshot app
 *   (`scripts/route-registration.mjs`, the app behind `api/routes.md`) is in
 *   no app's matrix, or is registered there differently: the fixtures are a
 *   hand-written list, and a first-party route they leave out would never be
 *   sent a cross-site request;
 * - an app registers a surface known to activate plugin code
 *   ({@link CODE_ACTIVATING_SURFACES}) without declaring it, so
 *   `locked-no-code-activation` would not look at it.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { readGateLedger, ratchet } from './expected-failures.mjs';
import { collectSurfaces } from './route-registration.mjs';
import { exitStatus, run } from './subprocess.mjs';
import { repoRoot as defaultRoot } from './workspaces.mjs';

/** Where each app's matrix is written, relative to the repo root. */
export const OUTPUT_DIR = 'test-results/access';

/** The starter presets that serve HTTP; the CLI preset serves none. */
export const STARTER_PRESETS = Object.freeze(['starter', 'admin', 'blog', 'saas']);

/** The administrator every app is also asked by. */
export const ADMIN_PERSONA = Object.freeze({
  id: 'admin',
  carrier: 'cookie',
  roles: Object.freeze(['admin']),
  claims: Object.freeze({ email: 'admin@access-matrix.invalid' }),
});

/**
 * The surfaces that install, enable or roll back plugin code: the POST of the
 * admin `plugins` page, a slug the admin panel reserves for the marketplace's
 * manager page. No first-party plugin registers it today; an app that does
 * must declare it.
 */
export const CODE_ACTIVATING_SURFACES = Object.freeze(['POST /admin/plugins']);

/**
 * The actor that must be identified somewhere in every app, for each
 * credential kind one of its surfaces accepts.
 */
export const IDENTIFIED_PER_CARRIER = Object.freeze({
  cookie: ADMIN_PERSONA.id,
  token: 'token-exact-scope',
});

/** Import a built module of the repo by its path from the root. */
function load(root, path) {
  return import(pathToFileURL(join(root, path)).href);
}

/** A seam the matrix never reaches (the probe answers in place of every handler). */
function unused(name) {
  return () => {
    throw new Error(`check-access: ${name} is route code, which the access matrix never runs`);
  };
}

/** An empty route manifest: fixtures serve no filesystem route. */
const EMPTY_MANIFEST = Object.freeze({ entries: [], byRoute: new Map(), notFound: [] });

/**
 * The first-party fixture apps: each `assemble(root)` resolves to
 * `{ target, close, options }`: the `accessMatrix` target and its matrix
 * options.
 */
export const FIXTURES = Object.freeze([
  { name: 'framework', assemble: framework },
  { name: 'dev', assemble: dev },
  { name: 'auth', assemble: authFixture },
  { name: 'blog', assemble: blogFixture },
  { name: 'admin', assemble: adminFixture },
  { name: 'mail', assemble: mailFixture },
  { name: 'webhook', assemble: webhookFixture },
]);

/** The modules every fixture reads from the built core. */
async function coreModules(root) {
  const core = await load(root, 'core/dist/src/index.js');
  const testing = await load(root, 'core/dist/src/testing/index.js');
  const kernel = await load(root, 'core/dist/src/kernel/index.js');
  const { adminOnly } = await load(root, 'packages/auth/dist/src/index.js');
  return { core, testing, kernel, adminOnly };
}

/**
 * An app of `plugins` (extensions run as the app runner runs them) with
 * `extra` app options. Its authenticator is the matrix's: passed to
 * `createApp`, unless `provided` says a plugin already provides it.
 */
async function pluginApp(root, plugins, { env = process.env, extra = {}, provided = false } = {}) {
  const { core, testing } = await coreModules(root);
  const runtime = await core.runExtensions(plugins, { rootDir: root, env });
  try {
    const target = await core.createApp({
      manifest: EMPTY_MANIFEST,
      services: runtime.services,
      contributions: { routes: runtime.routes, transforms: runtime.transforms },
      ...(provided ? {} : { authenticator: testing.accessMatrixAuthenticator }),
      onError: () => undefined,
      ...extra,
    });
    return { target, close: () => runtime.close() };
  } catch (error) {
    await runtime.close();
    throw error;
  }
}

/** The development environment, which the dev plugin and the mail preview register in. */
const DEVELOPMENT = { ...process.env, NODE_ENV: 'development' };

async function framework(root) {
  const { adminOnly } = await coreModules(root);
  const { createAssetIndex } = await load(root, 'core/dist/src/app/index.js');
  const { serverComponentsToken } = await load(
    root,
    'core/dist/src/server-components/extension.js',
  );
  const { DEFAULT_RUNTIME_LIMITS: lanes } = await load(
    root,
    'core/dist/src/server-components/runtime/admission.js',
  );
  const components = {
    name: 'components',
    setup: ({ services }) =>
      services.provide(serverComponentsToken, {
        routes: {
          update: unused('components.update'),
          uploadTicket: unused('components.uploadTicket'),
          upload: unused('components.upload'),
          download: unused('components.download'),
          uploadBodyBytes: 10 * 1024 * 1024,
          laneTotalMs: {
            update: Math.max(lanes.update.totalMs, lanes.refresh.totalMs),
            uploadTicket: lanes.update.totalMs,
            upload: lanes.upload.totalMs,
            download: lanes.download.totalMs,
          },
        },
      }),
  };
  return pluginApp(root, [components], {
    extra: {
      healthPath: '/up',
      readiness: { path: '/ready', probes: {}, authorize: adminOnly },
      introspect: { enabled: true, authorize: adminOnly, sections: [], providers: [] },
      // An asset index of no file: its surface is probed like any other.
      assets: await createAssetIndex({ roots: [] }),
    },
  });
}

async function dev(root) {
  const { devPlugin } = await load(root, 'core/dist/src/dev/index.js');
  return pluginApp(root, [devPlugin({ enabled: true })], { env: DEVELOPMENT });
}

async function authFixture(root) {
  const auth = await load(root, 'packages/auth/dist/src/index.js');
  const { testing } = await coreModules(root);
  return pluginApp(
    root,
    [
      auth.authPlugin({
        registration: { enabled: true },
        passwordReset: { enabled: true },
        verification: { enabled: true },
        sendMail: unused('auth.sendMail'),
        twoFactor: {},
        magicLink: {},
        sendMagicLink: unused('auth.sendMagicLink'),
        authenticator: testing.accessMatrixAuthenticator,
        createAuth: unused('auth.createAuth'),
        apiTokens: {
          enabled: true,
          store: {
            create: unused('tokens.create'),
            list: unused('tokens.list'),
            revoke: unused('tokens.revoke'),
            resolve: async () => null,
          },
        },
      }),
    ],
    { provided: true },
  );
}

async function blogFixture(root) {
  const blog = await load(root, 'packages/blog/dist/src/index.js');
  const { adminOnly } = await coreModules(root);
  return pluginApp(root, [
    blog.blogPlugin({
      repository: blog.createMemoryBlogRepository(),
      createRoute: { access: adminOnly },
    }),
  ]);
}

/** The admin plugin with `adminPlugins`, behind the matrix's authenticator. */
async function adminApp(root, adminPlugins, services = []) {
  const admin = await load(root, 'packages/admin/dist/src/index.js');
  const { adminOnly } = await coreModules(root);
  const panel = admin.defineAdminPanel({
    authorize: adminOnly,
    adminPlugins: adminPlugins.map((plugin) => admin.withAdminAuthorize(plugin, adminOnly)),
  });
  return pluginApp(root, [...services, admin.adminPlugin(panel)]);
}

async function adminFixture(root) {
  const admin = await load(root, 'packages/admin/dist/src/index.js');
  const blog = await load(root, 'packages/blog/dist/src/index.js');
  const blogAdmin = await load(root, 'packages/blog/dist/src/admin/index.js');
  const media = await load(root, 'packages/media/dist/src/index.js');
  const mediaAdmin = await load(root, 'packages/media/dist/src/admin/index.js');
  const config = await load(root, 'packages/config/dist/src/index.js');
  const configAdmin = await load(root, 'packages/config/dist/src/admin/index.js');
  const { flagsPlugin } = await load(root, 'packages/flags/dist/src/index.js');
  const flagsAdmin = await load(root, 'packages/flags/dist/src/admin/index.js');
  const theme = await load(root, 'packages/theme/dist/src/index.js');
  const { MemoryDisk } = await load(root, 'packages/filesystem/dist/src/index.js');
  const { cachePlugin } = await load(root, 'packages/cache/dist/src/index.js');
  const repository = blog.createMemoryBlogRepository();
  const siteConfig = config.configPlugin({ sets: [blog.blogSiteConfig] });
  return adminApp(
    root,
    [
      blogAdmin.blogAdmin({ repository }),
      blogAdmin.blogThemeAdmin({
        registry: theme.createThemeRegistry({ packages: theme.builtinThemePackages }),
        repository,
      }),
      mediaAdmin.mediaAdmin({
        library: media.createMediaLibrary({
          disk: new MemoryDisk(),
          diskName: 'memory',
          metadata: media.createMemoryMediaIndex(),
        }),
      }),
      configAdmin.configAdmin(),
      flagsAdmin.flagsAdmin(),
      admin.jobsAdmin({
        metrics: { snapshot: unused('jobs.metrics') },
        failed: { list: unused('jobs.failed') },
      }),
    ],
    [cachePlugin({ store: 'memory' }), flagsPlugin(), siteConfig],
  );
}

async function mailFixture(root) {
  const mail = await load(root, 'packages/mail/dist/src/index.js');
  return pluginApp(root, [mail.mailPlugin({ allowMemory: true })], { env: DEVELOPMENT });
}

async function webhookFixture(root) {
  const webhook = await load(root, 'packages/webhook/dist/src/index.js');
  const { cachePlugin } = await load(root, 'packages/cache/dist/src/index.js');
  return pluginApp(root, [
    cachePlugin({ store: 'memory' }),
    webhook.webhookPlugin({
      endpoints: [
        {
          id: 'payments',
          path: '/webhooks/payments',
          secret: 'access-matrix-only-signing-secret',
          onEvent: unused('webhook.onEvent'),
        },
      ],
    }),
  ]);
}

/** The generated and compiled directory of `preset`. */
function starterDir(root, preset) {
  return join(root, OUTPUT_DIR, 'starters', preset);
}

/**
 * The build child's script: the server modules of the project in its working
 * directory, by `jsails()` without a client entry.
 */
const SERVER_BUILD = [
  "const { buildProject } = await import('@jsails/dev');",
  'await buildProject({ rootDir: process.cwd(), standalone: { client: [] } });',
].join('\n');

/** Generate `preset` into `dir` and build its server modules. */
export async function buildStarter(root, preset, dir = starterDir(root, preset)) {
  const { createStarterFiles } = await load(root, 'core/dist/src/app/starter/index.js');
  const { files } = await createStarterFiles(preset === 'starter' ? {} : { [preset]: true });
  rmSync(dir, { recursive: true, force: true });
  for (const [path, content] of Object.entries(files)) {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  // In a process of its own: the bundler builds under `production`.
  const outcome = await run(process.execPath, ['--input-type=module', '-e', SERVER_BUILD], {
    cwd: dir,
    env: { ...process.env, NODE_ENV: 'production' },
    capture: true,
  });
  if (exitStatus(outcome) !== 0) {
    const output = outcome.output.trim().split('\n').slice(0, 20);
    throw new Error(`the ${preset} starter does not build:\n    ${output.join('\n    ')}`);
  }
  return dir;
}

/** The auth plugin's specifier in `plugins.use`. */
const AUTH_SPECIFIER = '@jsails/auth';

/**
 * Whether `entry` of `plugins.use` is the auth plugin as an instance (not
 * its specifier), which the matrix cannot give its authenticator to.
 */
function isAuthInstance(entry) {
  return (
    entry !== null &&
    typeof entry === 'object' &&
    !Array.isArray(entry) &&
    (entry.name === 'auth' || entry.name === AUTH_SPECIFIER)
  );
}

/**
 * `config` authenticating with `authenticator`: given to the auth plugin,
 * which provides a starter's one authenticator, or, without the auth plugin,
 * provided by `provide(authenticator)` appended to `plugins.use`. The auth
 * plugin's entry is its specifier, alone or with options; an instance in its
 * place throws, since its authenticator would never be the matrix's.
 */
export function withMatrixAuthenticator(config, authenticator, provide) {
  const use = Array.isArray(config.plugins?.use) ? config.plugins.use : [];
  let given = false;
  const wired = use.map((entry) => {
    if (entry === AUTH_SPECIFIER || (Array.isArray(entry) && entry[0] === AUTH_SPECIFIER)) {
      given = true;
      return Array.isArray(entry)
        ? [entry[0], { ...entry[1], authenticator }]
        : [entry, { authenticator }];
    }
    if (isAuthInstance(entry)) {
      throw new Error(
        `check-access: plugins.use holds the auth plugin as an instance; the access matrix can give its authenticator only to a '${AUTH_SPECIFIER}' entry`,
      );
    }
    return entry;
  });
  return {
    ...config,
    plugins: { ...config.plugins, use: given ? wired : [...wired, provide(authenticator)] },
  };
}

/** The starter `preset`, built and assembled in process. */
async function starterApp(root, preset) {
  const dir = await buildStarter(root, preset);
  const { testing, kernel } = await coreModules(root);
  const config = (await import(pathToFileURL(join(dir, 'jsails.app.js')).href)).default;
  const target = await testing.createTestApp({
    config: withMatrixAuthenticator(
      config,
      testing.accessMatrixAuthenticator,
      kernel.authenticatorPlugin,
    ),
    cwd: dir,
  });
  const activation = config.plugins?.activation?.mode === 'managed' ? 'managed' : 'locked';
  return {
    target,
    close: () => target.close(),
    options: { activation },
  };
}

/** Every app the gate judges: the fixtures, then the starters. */
export function accessApps() {
  return [
    ...FIXTURES,
    ...STARTER_PRESETS.map((preset) => ({
      name: `starter-${preset}`,
      assemble: (root) => starterApp(root, preset),
    })),
  ];
}

/**
 * The matrix of every app in `apps` from the built workspaces under `root`:
 * `{ name, surfaces, rows, violations, codeActivating, ms }`
 * each, its matrix written under {@link OUTPUT_DIR}.
 */
export async function collectMatrices(root, apps = accessApps()) {
  // The matrix judges apps in the test environment, as their own tests do.
  if (process.env.NODE_ENV === undefined && process.env.JSAILS_ENV === undefined) {
    process.env.JSAILS_ENV = 'test';
    process.env.NODE_ENV = 'test';
  }
  const { testing } = await coreModules(root);
  const results = [];
  mkdirSync(join(root, OUTPUT_DIR), { recursive: true });
  for (const app of apps) {
    const assembled = await app.assemble(root);
    try {
      const started = performance.now();
      const matrix = await testing.accessMatrix(assembled.target, {
        personas: [ADMIN_PERSONA],
        ...assembled.options,
      });
      const ms = Math.round(performance.now() - started);
      writeFileSync(
        join(root, OUTPUT_DIR, `${app.name}.json`),
        `${JSON.stringify({ rows: matrix.rows, violations: matrix.violations }, null, 2)}\n`,
      );
      results.push({
        name: app.name,
        surfaces: matrix.surfaces,
        rows: matrix.rows,
        violations: matrix.violations,
        codeActivating: assembled.options?.codeActivating ?? [],
        ms,
      });
    } finally {
      await assembled.close();
    }
  }
  return results;
}

/** The pending-ledger ids `matrices` violate: `<app>:<invariant>`, once each. */
export function violationIds(matrices) {
  return [
    ...new Set(
      matrices.flatMap(({ name, violations }) =>
        violations.map((violation) => `${name}:${violation.invariant}`),
      ),
    ),
  ].sort();
}

/** A violation as one line. */
function describeViolation(app, violation) {
  const request =
    violation.method === null
      ? ''
      : ` ${violation.method} as ${violation.actor} (${violation.origin} origin)`;
  return `${app}: ${violation.invariant} on ${violation.surface}${request}`;
}

/**
 * The failures of an app whose authenticator is not the matrix's: a surface
 * accepts a credential kind, and the actor presenting that kind was
 * identified on no row.
 */
export function identityFailures(matrix) {
  const failures = [];
  for (const [carrier, actor] of Object.entries(IDENTIFIED_PER_CARRIER)) {
    const accepted = matrix.surfaces.some((surface) => surface.credentials.includes(carrier));
    const identified = matrix.rows.some((row) => row.actor === actor && row.identified);
    if (accepted && !identified) {
      failures.push(
        `${matrix.name}: no ${actor} request was identified, although a surface accepts a ${carrier}; its authenticator is not accessMatrixAuthenticator, so the rules about identified callers were judged on no row`,
      );
    }
  }
  return failures;
}

/** What a surface is judged as: its id, kind, owner, credentials and access kind. */
function registrationKey(surface) {
  const credentials = surface.credentials.length === 0 ? 'none' : surface.credentials.join(',');
  const sameOrigin = surface.sameOrigin === true ? ' same-origin' : '';
  return `${surface.id} surface=${surface.kind} credentials=${credentials}${sameOrigin} access=${surface.access.kind} ${surface.owner}`;
}

/**
 * The failures for the route-registration snapshot's surfaces that no
 * matrix judged as registered there: each one, as the snapshot app
 * registers it, must be a surface of some app in `matrices`.
 */
export function coverageFailures(snapshot, matrices) {
  const judged = new Set(
    matrices.flatMap((matrix) => matrix.surfaces.map((surface) => registrationKey(surface))),
  );
  return snapshot
    .map((surface) => registrationKey(surface))
    .filter((key) => !judged.has(key))
    .map(
      (key) =>
        `${key} is registered by the route-registration snapshot app and judged by no access-matrix app as registered there; add it to a fixture in scripts/check-access.mjs, configured as in scripts/route-registration.mjs`,
    );
}

/**
 * The failures of an app that registers a surface known to activate plugin
 * code without declaring it to the matrix.
 */
export function codeActivationFailures(matrix) {
  const declared = new Set(matrix.codeActivating);
  return matrix.surfaces
    .filter((surface) => CODE_ACTIVATING_SURFACES.includes(surface.id) && !declared.has(surface.id))
    .map(
      (surface) =>
        `${matrix.name}: registers ${surface.id}, which activates plugin code, without declaring it codeActivating`,
    );
}

/**
 * Judge `matrices` against the pending ledger under `root` and
 * `snapshot`, the route-registration app's surfaces: the failure messages,
 * empty when every violation is listed, every listed one still occurs, and
 * the matrix saw what it judges.
 */
export function judge(root, matrices, snapshot) {
  const ledger = readGateLedger('access', {
    dir: join(root, 'scripts', 'expected-failures'),
    root,
  });
  const { unlisted, fixed } = ratchet(ledger, violationIds(matrices));
  const failures = [];
  for (const id of unlisted) {
    const [app, invariant] = id.split(':');
    const examples = matrices
      .find((matrix) => matrix.name === app)
      .violations.filter((violation) => violation.invariant === invariant);
    failures.push(
      `${id} is violated and not pending in access.json (${examples.length} row(s)); fix it, or ledger it with the package that makes it hold:`,
      ...examples.slice(0, 5).map((violation) => `    ${describeViolation(app, violation)}`),
    );
  }
  for (const id of fixed) {
    failures.push(`fixed: ${id} holds now; remove it from scripts/expected-failures/access.json`);
  }
  for (const matrix of matrices) {
    failures.push(...identityFailures(matrix), ...codeActivationFailures(matrix));
  }
  failures.push(...coverageFailures(snapshot, matrices));
  return failures;
}

/**
 * `collect` is the matrix source and `snapshot` the route-registration
 * app's surfaces (a test passes its own).
 */
export async function main({
  root = defaultRoot,
  collect = collectMatrices,
  snapshot = collectSurfaces,
} = {}) {
  const matrices = await collect(root);
  const failures = judge(root, matrices, await snapshot(root));
  const summary = matrices.map(
    ({ name, rows, violations, ms }) =>
      `${name}: ${rows.length} requests, ${violations.length} violation(s), ${ms} ms`,
  );
  return { status: failures.length === 0 ? 0 : 1, messages: [...summary, ...failures] };
}

if (import.meta.main) {
  const { status, messages } = await main();
  for (const message of messages) (status === 0 ? console.log : console.error)(message);
  process.exitCode = status;
}
