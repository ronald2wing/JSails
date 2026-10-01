/**
 * Shared fixtures for the admin test suite: the signed-in test user, a test
 * app mounting one admin panel (whose requests are signed in as that user),
 * the in-memory article resource the route tests drive, and the rich-text
 * body resource.
 *
 * Every app is a real in-process `Application` from `jsails/testing`: the admin
 * plugin registers its routes through its route registrar and each request is routed through
 * the same pipeline `serve` uses. No browser, database, Valkey, or listener is
 * involved.
 */

import type { UserPrincipal } from 'jsails/security';
import {
  createTestApp,
  createTestUser,
  TEST_SESSION_COOKIE,
  type TestApplication,
} from 'jsails/testing';

import {
  adminPlugin,
  defineAdminPanel,
  defineResource,
  type AdminPanelOptions,
  type Resource,
  type ResourceColumn,
  type ResourceDefinition,
  type ResourceField,
  type ResourceGetContext,
  type ResourceListContext,
} from '../src/index.js';

/** The authorized admin user every fixture app's requests are signed in as by default. */
export const SESSION = createTestUser();

/** The `Cookie` header that signs a fixture request in. */
export const SESSION_COOKIE = `${TEST_SESSION_COOKIE}=1`;

/** What {@link createAdminTestApp} signs its requests in as. */
export interface AdminTestOptions {
  /**
   * The user every request is signed in as (default {@link SESSION}), or
   * `null` for requests that carry no credential.
   */
  readonly actor?: UserPrincipal | null;
  /** The application root, where a test that needs one writes the build's client manifest. */
  readonly cwd?: string;
}

/**
 * An explicit allow-everything gate. Pages, resources, and row/bulk actions
 * are default-deny, so a fixture that is not about authorization declares it.
 */
export const allowAll = (): boolean => true;

/**
 * Create a test app mounting one admin panel that authorizes everything
 * unless `panelOptions` overrides it; the panel is defined synchronously so
 * invalid options throw before the app starts. Every request is signed in as
 * `options.actor` (`createTestApp`'s `actor`: its session cookie, answered by
 * a test authenticator), so a denied panel route answers core's 403 to a
 * signed-in user and 401 without one.
 */
export function createAdminTestApp(
  panelOptions: Partial<AdminPanelOptions> = {},
  options: AdminTestOptions = {},
): Promise<TestApplication> {
  const panel = defineAdminPanel({ authorize: () => true, ...panelOptions });
  const actor = options.actor === undefined ? SESSION : options.actor;
  return createTestApp({
    config: { port: 0, extensions: [adminPlugin(panel)] },
    ...(actor === null ? {} : { actor }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  });
}

/** One article row of the in-memory fixture resource. */
export type Article = {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly status: string;
  readonly active: boolean;
  readonly priority: number;
};

/** A `save` call captured by {@link ArticleStore}. */
export interface SaveRecord {
  readonly id: string | null;
  readonly values: Record<string, unknown>;
}

/** The in-memory backing store of {@link defineArticleResource}. */
export interface ArticleStore {
  rows: Article[];
  nextId: number;
  saves: SaveRecord[];
  listCalls: Array<{ page: number; pageSize: number }>;
  getCalls: Array<{ id: string }>;
}

/** Every field kind the basic schema coercion covers: text, textarea, select, toggle, number. */
export const ARTICLE_FIELDS: readonly ResourceField[] = [
  { name: 'title', label: 'Title', type: 'text' },
  { name: 'description', label: 'Description', type: 'textarea', required: false },
  {
    name: 'status',
    label: 'Status',
    type: 'select',
    options: [
      { value: 'draft', label: 'Draft' },
      { value: 'published', label: 'Published' },
    ],
  },
  { name: 'active', label: 'Active', type: 'toggle' },
  { name: 'priority', label: 'Priority', type: 'number' },
];

export const ARTICLE_COLUMNS: readonly ResourceColumn[] = [
  { name: 'id', label: 'ID' },
  { name: 'title', label: 'Title' },
  { name: 'status', label: 'Status' },
  { name: 'priority', label: 'Priority' },
  { name: 'active', label: 'Active' },
];

/** Create an article store seeded with `rows`. */
export function createArticleStore(rows: Article[] = []): ArticleStore {
  return { rows: [...rows], nextId: rows.length + 1, saves: [], listCalls: [], getCalls: [] };
}

/** An article row with defaults for every column. */
export function article(id: string, overrides: Partial<Article> = {}): Article {
  return {
    id,
    title: `Article ${id}`,
    status: 'draft',
    active: false,
    priority: 1,
    ...overrides,
  };
}

/** Define the `articles` resource over `store`, with `overrides` applied last. */
export function defineArticleResource(
  store: ArticleStore,
  overrides: Partial<ResourceDefinition> = {},
): Resource {
  return defineResource({
    slug: 'articles',
    label: 'Articles',
    columns: ARTICLE_COLUMNS,
    fields: ARTICLE_FIELDS,
    authorize: allowAll,
    list: async ({ page, pageSize }: ResourceListContext) => {
      store.listCalls.push({ page, pageSize });
      const start = (page - 1) * pageSize;
      return { rows: store.rows.slice(start, start + pageSize), total: store.rows.length };
    },
    get: async ({ id }: ResourceGetContext) => {
      store.getCalls.push({ id });
      return store.rows.find((row) => row.id === id) ?? null;
    },
    save: async ({ id, values }) => {
      store.saves.push({ id, values });
      const record: Article = {
        id: id ?? String(store.nextId++),
        title: values['title'] as string,
        description: values['description'] as string | undefined,
        status: values['status'] as string,
        active: values['active'] as boolean,
        priority: values['priority'] as number,
      };
      if (id === null) {
        store.rows.push(record);
      } else {
        const index = store.rows.findIndex((row) => row.id === id);
        if (index >= 0) store.rows[index] = record;
      }
    },
    ...overrides,
  });
}

/** A one-paragraph rich-text document in canonical form. */
export const RICH_TEXT_DOCUMENT = {
  version: 2,
  blocks: [{ type: 'paragraph', content: [{ text: 'Hello rich text' }] }],
} as const;

/** Define the `bodies` resource with one `richText` field unless overridden. */
export function defineBodyResource(
  overrides: { fields?: readonly ResourceField[]; get?: Resource['get'] } = {},
): Resource {
  return defineResource({
    slug: 'bodies',
    label: 'Bodies',
    columns: [{ name: 'id', label: 'ID' }],
    fields: overrides.fields ?? [{ name: 'body', label: 'Body', type: 'richText' }],
    authorize: allowAll,
    list: async () => ({ rows: [], total: 0 }),
    ...(overrides.get === undefined ? {} : { get: overrides.get }),
    save: async () => {},
  });
}
