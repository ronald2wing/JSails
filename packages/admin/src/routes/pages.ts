/**
 * Panel routes: the dashboard, the global search page, every contributed page,
 * and the catch-all 404.
 *
 * `registerAdminRoutes(registrar, contributions)` registers the dashboard, the
 * global search page, and every page's `GET`/`POST` under `panel.path`;
 * `registerAdminNotFound(registrar)` registers the catch-all 404 that must
 * come last. Resource CRUD, action, and relation routes are registered
 * separately by `registerResourceRoutes` (`./resources/index.ts`), so the
 * caller wires the full sequence — dashboard, search, pages, then resources,
 * then the catch-all — in that order.
 *
 * Every route's access is the panel's default-deny actor gate
 * (`panel-registrar.ts`): a user signed in through the session cookie and
 * allowed by the `authorize` callback with exactly `true`. A page's routes also need
 * its own `authorize`, on `GET` and `POST` alike, and the dashboard lists only
 * the pages the actor may open. A failing callback denies and is reported
 * through the panel's `onError` hook.
 * Pages are server-rendered through Preact; every dynamic value is emitted as a
 * text child or attribute so Preact owns escaping.
 */

import type { UserPrincipal } from 'jsails/security';
import type { RouteContext } from 'jsails/kernel';
import { h, type ComponentChild } from 'preact';

import type { AdminNavigationItem } from '../admin-plugin.js';
import {
  adminHtmlResponse,
  documentPanel,
  panelDocumentOptions,
  renderAdminDocumentWithTheme,
  type DocumentPanel,
} from '../document.js';
import { reportAdminError } from '../error-report.js';
import { renderGlobalSearch } from '../global-search.js';
import { admittedActor, readRouteForm, type UploadedFilePart } from '../guards.js';
import { readNotice, renderNotice } from '../notices.js';
import type { AdminPage, AdminPagePostContext, AdminPageRenderContext } from '../page.js';
import type { AdminPanel } from '../panel.js';
import { resourceAllowed } from '../resource/access.js';
import type { Resource } from '../resource/index.js';
import { adminMethodNotAllowedResponse, adminServerErrorResponse } from '../responses.js';
import { pageAllowed, type PanelRegistrar } from './panel-registrar.js';

/** Every contribution mounted under the panel path, collected once at setup. */
export interface Contributions {
  readonly pages: readonly AdminPage[];
  readonly resources: readonly Resource[];
  readonly navItems: readonly AdminNavigationItem[];
}

/** A normalized navigation entry (group keyed as `''` for top-level). */
interface NavItem {
  readonly label: string;
  readonly href: string;
  readonly group: string;
  readonly sort: number;
  readonly badge?: string;
}

/** Register the dashboard, page, and search routes under the panel path. */
export function registerAdminRoutes(registrar: PanelRegistrar, contributions: Contributions): void {
  const panel = registrar.panel;
  const base = panel.path;
  registrar.get(base, (context) => handleDashboard(panel, contributions, context));
  registrar.get(`${base}/_search`, (context) => handleGlobalSearch(panel, contributions, context));
  for (const page of contributions.pages) {
    // A page's own `authorize` joins its routes' access, and a page with its
    // own deadline or form cap states it on its routes.
    const options = {
      page,
      ...(page.timeoutMs === undefined ? {} : { timeoutMs: page.timeoutMs }),
      ...(page.maxBodyBytes === undefined ? {} : { maxBodyBytes: page.maxBodyBytes }),
    };
    registrar.get(
      `${base}/${page.slug}`,
      (context) => handlePageGet(panel, page, context),
      options,
    );
    registrar.post(
      `${base}/${page.slug}`,
      (context) => handlePagePost(panel, page, context),
      options,
    );
  }
}

/** Register the catch-all 404, which must come after every other route. */
export function registerAdminNotFound(registrar: PanelRegistrar): void {
  const panel = registrar.panel;
  registrar.get(`${panel.path}/*`, async (context) =>
    adminHtmlResponse(renderNotFound(documentPanel(panel, context)), 404),
  );
}

/** GET <slug>: run the page's `handleGet` (if any), else render its HTML. */
async function handlePageGet(
  panel: AdminPanel,
  page: AdminPage,
  context: RouteContext,
): Promise<Response> {
  const actor = await admittedActor(panel, context);
  if (page.handleGet !== undefined) {
    let handled: Response | undefined;
    try {
      handled = (await page.handleGet(pageRenderContext(panel, actor, context))) ?? undefined;
    } catch (error) {
      reportAdminError(panel, error, { surface: 'page', slug: page.slug, operation: 'get' });
      return adminServerErrorResponse();
    }
    if (handled !== undefined) {
      return handled;
    }
  }
  let html: unknown;
  try {
    html = await page.render(pageRenderContext(panel, actor, context));
  } catch (error) {
    reportAdminError(panel, error, { surface: 'page', slug: page.slug, operation: 'render' });
    return adminServerErrorResponse();
  }
  if (typeof html !== 'string') {
    return adminServerErrorResponse();
  }
  return adminHtmlResponse(html, 200);
}

/** POST <slug>: delegate to the page's `handlePost` with the parsed form. */
async function handlePagePost(
  panel: AdminPanel,
  page: AdminPage,
  context: RouteContext,
): Promise<Response> {
  const actor = await admittedActor(panel, context);
  const handlePost = page.handlePost;
  if (handlePost === undefined) {
    return adminMethodNotAllowedResponse('This page does not accept mutations.');
  }
  const parsed = await readRouteForm(context);
  try {
    return await handlePost(pagePostContext(panel, actor, context, parsed.values, parsed.files));
  } catch (error) {
    reportAdminError(panel, error, { surface: 'page', slug: page.slug, operation: 'post' });
    return adminServerErrorResponse();
  }
}

/** Build the read-only `GET` context for a page, carrying the panel's theme. */
function pageRenderContext(
  panel: AdminPanel,
  actor: UserPrincipal,
  context: RouteContext,
): AdminPageRenderContext {
  return {
    actor,
    path: panel.path,
    request: context.request,
    url: context.url,
    ...panelDocumentOptions(documentPanel(panel, context), panel.title),
  };
}

/** Build the `POST` context for a page, carrying the parsed form body. */
function pagePostContext(
  panel: AdminPanel,
  actor: UserPrincipal,
  context: RouteContext,
  body: Record<string, string>,
  files: ReadonlyMap<string, UploadedFilePart>,
): AdminPagePostContext {
  return { ...pageRenderContext(panel, actor, context), body, files };
}

/** GET <path>: render the dashboard with widgets and any mapped notice. */
async function handleDashboard(
  panel: AdminPanel,
  contributions: Contributions,
  context: RouteContext,
): Promise<Response> {
  const actor = await admittedActor(panel, context);
  const notice = readNotice(context.url, panel);
  return adminHtmlResponse(
    await renderDashboard(documentPanel(panel, context), contributions, actor, notice),
    200,
  );
}

/** GET <path>/_search: the global search page over searchable resources. */
async function handleGlobalSearch(
  panel: AdminPanel,
  contributions: Contributions,
  context: RouteContext,
): Promise<Response> {
  const actor = await admittedActor(panel, context);
  const term = context.url.searchParams.get('q') ?? '';
  let html: string;
  try {
    html = await renderGlobalSearch(
      documentPanel(panel, context),
      contributions.resources,
      actor,
      term,
    );
  } catch (error) {
    reportAdminError(panel, error, { surface: 'search' });
    return adminServerErrorResponse();
  }
  return adminHtmlResponse(html, 200);
}

/** Build the flat, normalized navigation over the visible pages, resources, and links. */
async function buildNavigation(
  panel: AdminPanel,
  contributions: Contributions,
  actor: UserPrincipal,
): Promise<readonly NavItem[]> {
  const items: NavItem[] = [];
  const visible = await Promise.all(
    contributions.pages.map((page) => pageAllowed(panel, page, actor)),
  );
  for (const [index, page] of contributions.pages.entries()) {
    if (visible[index] !== true) continue;
    items.push({
      label: page.label,
      href: `${panel.path}/${page.slug}`,
      group: page.group ?? '',
      sort: page.sort ?? 0,
      ...(page.badge === undefined ? {} : { badge: page.badge }),
    });
  }
  // A resource the actor may not list gets no link, like a denied page.
  const listable = await Promise.all(
    contributions.resources.map((resource) =>
      resourceAllowed(resource, actor, 'list', undefined, { report: panel }),
    ),
  );
  for (const [index, resource] of contributions.resources.entries()) {
    if (listable[index] !== true) continue;
    items.push({
      label: resource.label,
      href: `${panel.path}/${resource.slug}`,
      group: '',
      sort: 0,
    });
  }
  for (const item of contributions.navItems) {
    items.push({
      label: item.label,
      href: item.href,
      group: item.group ?? '',
      sort: item.sort ?? 0,
    });
  }
  return items;
}

/** The dashboard: a title, widgets, and the grouped, sorted navigation. */
async function renderDashboard(
  panel: DocumentPanel,
  contributions: Contributions,
  actor: UserPrincipal,
  notice: string | undefined,
): Promise<string> {
  const children: ComponentChild[] = [h('h1', null, panel.title)];
  if (notice !== undefined) {
    children.push(renderNotice(notice));
  }
  children.push(await renderWidgets(panel, actor));
  children.push(await renderCharts(panel, actor));
  children.push(renderNavigation(await buildNavigation(panel, contributions, actor)));
  return renderAdminDocumentWithTheme(panelDocumentOptions(panel, panel.title), ...children);
}

/** Render the panel's widgets as stat cards (label plus escaped value). */
async function renderWidgets(
  panel: AdminPanel,
  actor: UserPrincipal,
): Promise<ComponentChild | null> {
  const widgets = panel.widgets ?? [];
  if (widgets.length === 0) return null;
  // Widgets are independent aggregate queries; render them concurrently and
  // keep each one's fail-closed empty value.
  const values = await Promise.all(
    widgets.map(async (widget): Promise<unknown> => {
      try {
        return await widget.render({ actor, path: panel.path });
      } catch (error) {
        reportAdminError(panel, error, { surface: 'widget', slug: widget.name });
        return '';
      }
    }),
  );
  const cards = widgets.map((widget, index) => {
    const value = values[index];
    const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value : '';
    return h(
      'div',
      { class: 'admin-widget' },
      h('span', { class: 'admin-widget-value' }, text),
      h('span', { class: 'admin-widget-label' }, widget.label),
    );
  });
  return h('div', { class: 'admin-widgets' }, ...cards);
}

/** Render the panel's charts as cards, each carrying its trusted SVG markup. */
async function renderCharts(
  panel: AdminPanel,
  actor: UserPrincipal,
): Promise<ComponentChild | null> {
  const charts = panel.charts ?? [];
  if (charts.length === 0) return null;
  const svgs = await Promise.all(
    charts.map(async (chart): Promise<string> => {
      try {
        const svg: unknown = await chart.render({ actor, path: panel.path });
        return typeof svg === 'string' ? svg : '';
      } catch (error) {
        reportAdminError(panel, error, { surface: 'chart', slug: chart.name });
        return '';
      }
    }),
  );
  const cards = charts.map((chart, index) =>
    h(
      'div',
      { class: 'admin-chart-card' },
      h('span', { class: 'admin-chart-label' }, chart.label),
      // The chart renderer is trusted code that owns its output escaping.
      h('div', {
        class: 'admin-chart-body',
        dangerouslySetInnerHTML: { __html: svgs[index] ?? '' },
      }),
    ),
  );
  return h('div', { class: 'admin-charts' }, ...cards);
}

/** Render the grouped, sorted navigation (top-level first, then group name). */
function renderNavigation(items: readonly NavItem[]): ComponentChild {
  const byGroup = new Map<string, NavItem[]>();
  for (const item of items) {
    const list = byGroup.get(item.group) ?? [];
    list.push(item);
    byGroup.set(item.group, list);
  }

  const groups = [...byGroup.keys()].sort(compareGroup);
  const children: ComponentChild[] = [];
  for (const group of groups) {
    const list = byGroup.get(group)!;
    list.sort(compareItem);
    if (group !== '') {
      children.push(h('h2', null, group));
    }
    children.push(h('ul', null, ...list.map(renderNavItem)));
  }
  return h('nav', null, ...children);
}

/** A single navigation link, with an optional trailing badge. */
function renderNavItem(item: NavItem): ComponentChild {
  return h(
    'li',
    null,
    h('a', { href: item.href }, item.label),
    ...(item.badge === undefined ? [] : [' ', h('span', null, item.badge)]),
  );
}

/** Order groups: top-level first, then alphabetically by name. */
function compareGroup(a: string, b: string): number {
  if (a === '') return -1;
  if (b === '') return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Order items: sort weight ascending, then label ascending. */
function compareItem(a: NavItem, b: NavItem): number {
  if (a.sort !== b.sort) return a.sort - b.sort;
  return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
}

/** The catch-all 404 for unknown admin paths. */
function renderNotFound(panel: DocumentPanel): string {
  return renderAdminDocumentWithTheme(
    panelDocumentOptions(panel, `${panel.title} - Not Found`),
    h('h1', null, 'Not Found'),
  );
}
