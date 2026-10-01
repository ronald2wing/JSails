/**
 * Source templates for the `make:*` generators: one function per generator
 * type, each returning the body of the single file it writes. The templates
 * follow the starter's own conventions (imports through `app/*` shims), so
 * generated files compile against a fresh scaffold.
 *
 * A page and a view are `.jsails` components and have only a `.jsails`
 * template. A live server component has both: the TSX module `make` writes
 * by default, and the `.jsails` template `make --mfc` splits into a
 * component folder exactly as `jsails convert` would.
 */

import {
  camelCase,
  kebabCase,
  pascalCase,
  snakeCase,
  titleCase,
  type MakeCommandType,
} from '../../compiler/conventions.js';

/** Today's local date as `YYYY-MM-DD` — the content layer's `date` field format. */
function todayIsoDate(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

/** The API route template: a read-only GET endpoint. */
function apiTemplate(name: string): string {
  const kebab = kebabCase(name);
  return `/**
 * ${kebab} API route.
 *
 * A read-only \`${kebab}\` endpoint mounted at \`/api/${kebab}\`. Handlers
 * receive the Hono \`Request\` plus a \`RequestContext\` (the actor, storage
 * path, asset URLs). Every API module states its access: this one's
 * \`authorize\` admits only a signed-in user (an anonymous request is
 * answered 401). Export \`access = publicAccess('why')\` from \`jsails/api\`
 * instead to make it public.
 */

import type { RequestContext } from 'jsails';

export function authorize(context: RequestContext): boolean {
  return context.actor.kind === 'user';
}

export function GET(_request: Request, _context: RequestContext): Response {
  return Response.json({ ok: true });
}
`;
}

/** The jobs package, which the generated app depends on and core does not. */
export const JOBS_PACKAGE = '@jsails/jobs';

/** The job template: one definition, named after its file. */
function jobTemplate(name: string): string {
  const kebab = kebabCase(name);
  return `/**
 * ${pascalCase(name)} job.
 *
 * The \`@jsails/jobs\` plugin registers every module of \`jobs/\`. The name
 * identifies the job on the queue, so keep it when you move the file. The
 * schema checks the payload when it is dispatched and again on the worker:
 *
 *   import { jobsToken } from '${JOBS_PACKAGE}';
 *
 *   await services.get(jobsToken).dispatch(${camelCase(name)}Job.with({}));
 */

import { defineJob } from '${JOBS_PACKAGE}';
import { z } from 'jsails/zod';

const ${camelCase(name)}Job = defineJob({
  name: '${kebab}',
  schema: z.object({}),
  async handle(_payload, _context) {
    // Define the work here: the payload has passed the schema above.
  },
});

export default ${camelCase(name)}Job;
`;
}

/** The data layer's package, which the generated app depends on and core does not. */
const DATA_LAYER = '@jsails/database';

/** The model template: a class whose fields are the table's columns. */
function modelTemplate(name: string): string {
  const pascal = pascalCase(name);
  const table = snakeCase(pascal);
  return `/**
 * ${pascal} model: the \`${table}\` table.
 *
 * Each \`declare\` field is a column, or a relation (\`declare author:
 * Relation<Author>\`); \`id\` is the primary key. Add a field, build, and run
 * \`jsails db:push\` to change the table. What a type cannot say (a length, an
 * index, an encrypted column, a relation's options) goes in \`static readonly
 * model\`.
 */

import { ApplicationRecord, type ModelOptions } from '${DATA_LAYER}';
import { column } from '${DATA_LAYER}/model';

export class ${pascal} extends ApplicationRecord {
  declare id: number;
  declare name: string;

  static readonly model = {
    columns: { name: column.string(120) },
  } satisfies ModelOptions<${pascal}>;
}
`;
}

/** The command template: a Laravel-Zero-style CLI command. */
function commandTemplate(name: string): string {
  const kebab = kebabCase(name);
  return `/**
 * \`jsails ${kebab}\`: its name is its path under \`commands/\`.
 *
 * \`defineCommand\` declares the options and arguments; \`jsails ${kebab} --help\`
 * prints the help generated from them, and an unknown flag is a usage error.
 * \`run\` reads them from \`context.values\` and \`context.positionals\` and
 * writes through \`context.stdout\`/\`context.stderr\`; nothing returned is exit
 * code 0.
 */

import { defineCommand } from '../app/application-command.js';

export default defineCommand({
  summary: '${kebab} command',
  run(context) {
    context.stdout('${kebab} command');
  },
});
`;
}

/** The server-component template: a minimal stateful component. */
function serverComponentTemplate(name: string): string {
  const pascal = pascalCase(name);
  const kebab = kebabCase(name);
  return `/**
 * ${pascal} server component.
 *
 * A stateful, signed server component authored with the friendly
 * \`defineComponent\` surface. The build registers it under its id, its path
 * under \`components/\` (\`${kebab}\`); render it
 * from a page's \`load\` with \`renderServerComponent('${kebab}', context)\`.
 *
 * State is integrity-protected (not encrypted) and carried in a signed snapshot;
 * never place credentials in component state. Add \`writableKeys\` and an
 * \`authorize\` callback before serving. \`actions\` are split by capability: a
 * \`serverAction\` round-trips through the snapshot (same-origin check,
 * authorize, and schema validation), while a \`localAction\` would be pure and client-runnable.
 */
import { z } from 'zod';

import { defineComponent, serverAction } from 'jsails/server-components';

const stateSchema = z
  .object({
    title: z.string().max(120),
    saved: z.array(z.string().max(120)).max(50),
  })
  .strict();

type ${pascal}State = z.infer<typeof stateSchema>;

export const ${camelCase(name)} = defineComponent<${pascal}State>({
  stateSchema,
  writableKeys: ['title'],
  initialState() {
    return { title: '', saved: [] };
  },
  authorize() {
    return true;
  },
  actions: {
    save: serverAction({
      input: z.object({}),
      run(state) {
        const title = state.title.trim();
        if (title === '') {
          return;
        }
        state.saved.push(title);
        state.title = '';
      },
    }),
  },
  derived: {
    count: (state) => state.saved.length,
  },
  render(state, { bind, submit, derived }) {
    const count = derived('count') as number;
    return (
      <div>
        <form {...submit('save')}>
          <input type="text" maxLength={120} {...bind('title')} />
          <button type="submit">Save</button>
        </form>
        <p>Current value: {state.title}</p>
        <p>{count} saved</p>
      </div>
    );
  },
  staticFallback() {
    return <p>The ${kebab} component is not available in the static export.</p>;
  },
});
`;
}

/** The serializer template: a field map for API resource serialization. */
function serializerTemplate(name: string): string {
  const camel = camelCase(name);
  const pascal = pascalCase(name);
  return `/**
 * ${pascal} serializer.
 *
 * A typed field map consumed by \`createResourceHandlers\` (or any call-site
 * that needs a uniform JSON shape). Import it from \`jsails/api\` and pass it
 * to a resource or a manual \`toRepresentation\` / \`validate\` call.
 *
 * Fields declared as bare schemas are read+write; wrap in
 * \`{ schema, readOnly?, writeOnly? }\` to restrict direction.
 */
import { defineSerializer, string } from 'jsails/api';

export const ${camel}Serializer = defineSerializer({
  name: string({ min: 1 }),
});
`;
}

/** The middleware template: a functional route middleware. */
function middlewareTemplate(name: string): string {
  const camel = camelCase(name);
  return `/**
 * ${pascalCase(name)} middleware.
 *
 * A route middleware, run after the route's access gate and before its page
 * or API handler. Import it into a route module and list it in that module's
 * exported \`middleware\` array (or in \`defineApi\`'s \`middleware\`). It
 * runs only for the routes that list it. It receives the
 * route's request context (\`context.actor\`, \`context.url\`,
 * \`context.params\`, \`context.request.headers\`) and \`next\`, which runs the
 * rest of the chain once and resolves to its \`Response\`. Return that
 * response (or a new one built from it, to add a header), or return your own
 * \`Response\` without calling \`next()\` to answer in the route's place.
 */
import type { RouteMiddleware } from 'jsails';

export const ${camel}: RouteMiddleware = async (context, next) => {
  // Read \`context.actor\` or \`context.request.headers\`, then forward or reply.
  return next();
};
`;
}

/**
 * The content template: a markdown entry with YAML frontmatter. The title is
 * derived from the name and the date is today, so a freshly generated entry is
 * immediately discoverable by the content layer (which requires `title` and
 * accepts `tags`/`date`).
 */
function contentTemplate(name: string): string {
  const title = titleCase(name);
  return `---
title: ${title}
date: ${todayIsoDate()}
tags: []
---

Start writing here.
`;
}

/** The generator types that write a `.jsails` component, and take `--mfc` for a folder. */
export type SfcMakeType = 'page' | 'view' | 'server-component';

/** Whether a generator type has a `.jsails` template. */
export function isSfcMakeType(type: MakeCommandType): type is SfcMakeType {
  return type === 'page' || type === 'view' || type === 'server-component';
}

/**
 * Where a generated page's document comes from, which depends on the app it
 * is generated into (`make.ts` reads it from the project's files):
 *
 * - `route-layout`: a root `pages/layout` wraps every page in the document
 *   shell, so the page renders its own content only (the static preset);
 * - `ui-layout`: no root page layout, and `ui/layout` is the shell every page
 *   wraps itself in (`UiLayout`, with `loadLayout` reading the client bundle
 *   in `load`), as the admin, saas and blog presets write their pages;
 * - `standalone`: neither, so the page writes its document itself and links
 *   the client bundle with `ClientAssetTags`.
 */
export type PageShell = 'route-layout' | 'ui-layout' | 'standalone';

/** A page's heading and the paragraph that reads its `load` result, at `indent` spaces. */
function pageContent(title: string, indent: number): string {
  const pad = ' '.repeat(indent);
  return `${pad}<h1>${title}</h1>\n${pad}<p>You are at {{ path }}.</p>\n`;
}

/**
 * The `.jsails` page template: a `load` in `<script>` and a template that
 * reads its result, inside the document {@link PageShell} names. Nothing in
 * the template reads `context`, so the compiled page takes its props only and
 * the companion test calls it with `load`'s result. A component only the
 * template renders is imported in `<script setup>`, which a component folder
 * keeps beside the template, so the folder's `x.ts` holds no binding only the
 * template reads.
 */
function sfcPageTemplate(name: string, shell: PageShell): string {
  const title = titleCase(name);
  switch (shell) {
    case 'route-layout':
      return `<script lang="ts">
/** ${title} page: \`load\` gives the template its props; \`pages/layout\` wraps it. */
import type { RequestContext } from 'jsails';

export function load(context: RequestContext): { path: string } {
  return { path: context.url.pathname };
}
</script>

<template>
${pageContent(title, 2)}</template>
`;
    case 'ui-layout':
      return `<script lang="ts">
/**
 * ${title} page: \`load\` gives the template its props, and the page renders
 * inside the app's document shell, \`UiLayout\`, with the client bundle
 * \`loadLayout\` reads for the request.
 */
import type { RequestContext } from 'jsails';

import { loadLayout, type LayoutAssets } from '../ui/layout.js';

export function load(context: RequestContext): { assets: LayoutAssets; path: string } {
  return { assets: loadLayout(context), path: context.url.pathname };
}
</script>

<script setup lang="ts">
import { UiLayout } from '../ui/layout.js';
</script>

<template>
  <UiLayout title="${title}" :assets="assets" :path="path">
${pageContent(title, 4)}  </UiLayout>
</template>
`;
    case 'standalone':
      return `<script lang="ts">
/**
 * ${title} page: \`load\` gives the template its props. No \`pages/layout\`
 * wraps it, so it writes its own document: \`ClientAssetTags\` links the
 * client bundle the request answers (none without one), and the SEO layer
 * writes the \`<title>\` from \`metadata\`.
 */
import type { ClientAssets, RequestContext } from 'jsails';
import type { PageMetadata } from 'jsails/seo';

export const metadata: PageMetadata = { title: '${title}' };

export function load(context: RequestContext): {
  assets: ClientAssets | undefined;
  path: string;
} {
  return { assets: context.clientAssets?.(), path: context.url.pathname };
}
</script>

<script setup lang="ts">
import { ClientAssetTags } from 'jsails/view';
</script>

<template>
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <ClientAssetTags :assets="assets" />
    </head>
    <body>
      <main>
${pageContent(title, 8)}      </main>
    </body>
  </html>
</template>
`;
  }
}

/**
 * The `.jsails` view template: typed props and a default slot. Under `ui/`
 * the catalog names it in PascalCase, so a template writes
 * `<PostCard>` for `ui/post-card.jsails` with no import.
 */
function sfcViewTemplate(name: string): string {
  const title = titleCase(name);
  return `<script setup lang="ts">
/** ${title} view: a heading and the content it is given. */
defineProps<{ title: string }>();
</script>

<template>
  <section>
    <h2>{{ title }}</h2>
    <slot />
  </section>
</template>
`;
}

/**
 * The `.jsails` live component template: `defineLive` with a state schema,
 * a writable field and one server action, a template whose free names are
 * the state's fields, and the static form a static export renders.
 */
function sfcLiveTemplate(name: string): string {
  const pascal = pascalCase(name);
  return `<script lang="ts">
/**
 * ${pascal} live component: signed server state, one action, and the static
 * form a static export renders. State is integrity-protected, not encrypted;
 * never place credentials in it.
 */
import { z } from 'zod';

import { serverAction } from 'jsails/server-components';

defineLive({
  stateSchema: z
    .object({
      title: z.string().max(120),
      saved: z.array(z.string().max(120)).max(50),
    })
    .strict(),
  initialState: () => ({ title: '', saved: [] }),
  writableKeys: ['title'],
  authorize: () => true, // public; default-deny requires exactly true
  actions: {
    save: serverAction({
      input: z.object({}),
      run(state) {
        const title = state.title.trim();
        if (title === '') return;
        state.saved.push(title);
        state.title = '';
      },
    }),
  },
  derived: { count: (state) => state.saved.length },
});
</script>

<template>
  <div>
    <form @submit="save">
      <input type="text" :maxlength="120" js-model="title" />
      <button type="submit">Save</button>
    </form>
    <p>{{ count }} saved</p>
  </div>
</template>

<template static>
  <p>The ${kebabCase(name)} component works when the site is served.</p>
</template>
`;
}

/**
 * The single-file `.jsails` text of a generator type that has one. A page's
 * document comes from `pageShell`; the other types do not read it.
 */
export function renderSfcTemplate(type: SfcMakeType, name: string, pageShell: PageShell): string {
  switch (type) {
    case 'page':
      return sfcPageTemplate(name, pageShell);
    case 'view':
      return sfcViewTemplate(name);
    case 'server-component':
      return sfcLiveTemplate(name);
  }
}

/**
 * The file body a generator type writes by default: the `.jsails` text of a
 * page (in the document `pageShell` names) or a view, else a module.
 */
export function renderTemplate(type: MakeCommandType, name: string, pageShell: PageShell): string {
  switch (type) {
    case 'page':
    case 'view':
      return renderSfcTemplate(type, name, pageShell);
    case 'api':
      return apiTemplate(name);
    case 'job':
      return jobTemplate(name);
    case 'model':
      return modelTemplate(name);
    case 'command':
      return commandTemplate(name);
    case 'server-component':
      return serverComponentTemplate(name);
    case 'serializer':
      return serializerTemplate(name);
    case 'middleware':
      return middlewareTemplate(name);
    case 'content':
      return contentTemplate(name);
  }
}
