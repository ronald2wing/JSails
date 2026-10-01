/**
 * Starter document shell.
 *
 * A pure Preact component that renders the full `<html>` document shared by
 * every page: the `<head>` (title, the client bundle's content-hashed files, the
 * pre-paint theme script) and the top-level navigation. It imports only `preact` types
 * and the `jsails` request-context type — no Node built-ins, no CSS, no
 * framework runtime — so the same module renders on the server and can be
 * bundled for the browser.
 *
 * Theme handling: `<html>` carries `data-theme="aqua"` as the deterministic
 * SSR default (the ocean/sea daisyUI theme for the JSails brand). A tiny inline
 * script in `<head>` runs before first paint and swaps in `night` when the user
 * previously chose dark or the OS prefers it, so there is no flash of the wrong
 * theme. The `theme-toggle` island (see `client/main.tsx`) then owns the
 * attribute and persists the choice. The `themeCss` asset, when supplied by a
 * page that resolved it via `server/theme.ts`, is inlined as a `<style>` in
 * `<head>` so the persisted/built-in theme's CSS custom properties reach the
 * document; the aqua/night toggle is orthogonal.
 *
 * Asset tags carry Turbo Drive markers:
 * - `data-turbo-track="reload"` on both the stylesheet and the module script
 *   asks Turbo to compare the asset URL across navigations and reload when it
 *   changes. A file's name holds the hash of its content, so a deploy reloads
 *   exactly when a file changed.
 * - `data-turbo-eval="false"` on the module script stops Turbo from
 *   re-evaluating the client entry on every navigation.
 *
 * `loadLayout` is the app-owned helper that reads the bundle's files for one
 * request from `context.clientAssets` (wired by the HTTP layer and static
 * export). Without it the document links no bundle, so browser-free SSR still
 * renders.
 */

import type { ComponentChildren } from 'preact';
import type { ClientAssets, RequestContext } from 'jsails';

/** The client bundle and computed theme CSS every starter page loads. */
export interface LayoutAssets extends Pick<ClientAssets, 'scripts' | 'styles' | 'preloads'> {
  /** Active theme's serialized CSS custom properties, inlined in `<head>`. */
  readonly themeCss?: string;
}

/** What a render without a request context links. */
const NO_ASSETS: LayoutAssets = { scripts: [], styles: [], preloads: [] };

/** The daisyUI theme names declared in `ui/styles.css`. */
const LIGHT_THEME = 'aqua';
const DARK_THEME = 'night';

/**
 * Runs before first paint to apply the persisted/OS theme. Kept as a string so
 * it can be inlined into `<head>`; it must never throw, so every storage and
 * matchMedia access is guarded.
 */
const THEME_BOOT_SCRIPT = `(function(){try{var k='jsails-starter-theme';var s=localStorage.getItem(k);var d=s==='dark'||(s!=='light'&&window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches);document.documentElement.setAttribute('data-theme',d?'${DARK_THEME}':'${LIGHT_THEME}');}catch(e){}})();`;

/** Top-level navigation, in reading order. */
const NAV_LINKS: readonly { readonly href: string; readonly label: string }[] = [
  { href: '/', label: 'Home' },
  { href: '/tasks', label: 'Tasks' },
  { href: '/about', label: 'About' },
];

export interface UiLayoutProps {
  /** Document title. Rendered as text, so it is escaped by Preact. */
  title: string;
  /** Page body content. */
  children: ComponentChildren;
  /**
   * The client bundle from `loadLayout`. Optional so direct SSR (unit tests,
   * rendering without a request context) links none.
   */
  assets?: LayoutAssets;
  /**
   * The current request path, used to mark the active nav link. Optional so
   * direct SSR without a request context still renders (no link is active).
   */
  path?: string;
  /** Pre-rendered theme header HTML, when the page uses a blog theme. */
  themeHeader?: string;
  /** Pre-rendered theme footer HTML, when the page uses a blog theme. */
  themeFooter?: string;
}

/**
 * The files of the client bundle one request's document loads.
 *
 * App-owned, not framework code: it reads `context.clientAssets` when the host
 * wired one in (the HTTP layer and static export both do). Call this from a
 * page's `load` and hand the result to {@link UiLayout}. An app that sends a
 * Content-Security-Policy with nonces also carries `clientAssets().nonce` here
 * and puts it on the tags.
 */
export function loadLayout(context: RequestContext): LayoutAssets {
  const assets = context.clientAssets?.();
  if (assets === undefined) return NO_ASSETS;
  return { scripts: assets.scripts, styles: assets.styles, preloads: assets.preloads };
}

/** True when `href` is the active nav target for `path`. */
function isActive(href: string, path: string | undefined): boolean {
  if (path === undefined) return false;
  if (href === '/') return path === '/';
  return path === href || path.startsWith(`${href}/`);
}

/**
 * Render the shared document shell around `children`.
 *
 * The navigation uses ordinary `<a href>` links: the browser client owns
 * navigation, so no click handler, `history` call, or router is installed here.
 */
export function UiLayout({
  title,
  children,
  assets,
  path,
  themeHeader,
  themeFooter,
}: UiLayoutProps) {
  const { scripts, styles, preloads, themeCss } = assets ?? NO_ASSETS;
  return (
    <html lang="en" data-theme={LIGHT_THEME}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title}</title>
        {/* Pre-paint theme application: no flash of the wrong theme. */}
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
        {/* Active theme's CSS custom properties (persisted `theme.active` or the
            registry default). Inlined before the stylesheet so tokens are set
            for the first paint without a render-blocking fetch. */}
        {themeCss !== undefined && <style dangerouslySetInnerHTML={{ __html: themeCss }} />}
        {styles.map((href) => (
          <link key={href} rel="stylesheet" href={href} data-turbo-track="reload" />
        ))}
        {preloads.map((href) => (
          <link key={href} rel="modulepreload" href={href} />
        ))}
        {scripts.map((src) => (
          <script
            key={src}
            type="module"
            src={src}
            data-turbo-track="reload"
            data-turbo-eval="false"
          />
        ))}
      </head>
      <body class="flex min-h-screen flex-col bg-base-100 text-base-content antialiased">
        {themeHeader !== undefined ? (
          <div dangerouslySetInnerHTML={{ __html: themeHeader }} />
        ) : (
          <header class="sticky top-0 z-30 border-b border-base-300/70 bg-base-100/80 backdrop-blur-md">
            <div class="mx-auto flex w-full max-w-5xl items-center justify-between gap-4 px-6 py-3">
              <a class="flex items-center gap-2.5 font-semibold tracking-tight" href="/">
                <span class="brand-mark" aria-hidden="true">
                  J
                </span>
                <span>JSails</span>
              </a>

              <nav class="flex items-center gap-1 text-sm" aria-label="Primary">
                {NAV_LINKS.map((link) => (
                  <a
                    class={
                      isActive(link.href, path)
                        ? 'rounded-lg bg-base-200 px-3 py-1.5 font-medium text-base-content'
                        : 'rounded-lg px-3 py-1.5 text-base-content/60 transition-colors hover:bg-base-200 hover:text-base-content'
                    }
                    key={link.href}
                    href={link.href}
                    aria-current={isActive(link.href, path) ? 'page' : undefined}
                  >
                    {link.label}
                  </a>
                ))}
              </nav>

              <div class="flex items-center gap-2">
                <a class="btn btn-ghost btn-sm hidden sm:inline-flex" href="/dashboard">
                  Dashboard
                </a>
                <a class="btn btn-primary btn-sm" href="/login">
                  Sign in
                </a>
                <div
                  id="theme-toggle-root"
                  data-jsails-island="theme-toggle"
                  data-jsails-props="{}"
                />
              </div>
            </div>
          </header>
        )}

        <main class="mx-auto w-full max-w-5xl flex-1 px-6 py-10 sm:py-14">{children}</main>

        {themeFooter !== undefined ? (
          <div dangerouslySetInnerHTML={{ __html: themeFooter }} />
        ) : (
          <footer class="border-t border-base-300/70">
            <div class="mx-auto flex w-full max-w-5xl flex-col gap-2 px-6 py-8 text-sm text-base-content/55 sm:flex-row sm:items-center sm:justify-between">
              <p>JSails Starter — a Preact island, a server component, and a local sign-in flow.</p>
              <p class="font-mono text-xs">Built with JSails</p>
            </div>
          </footer>
        )}
      </body>
    </html>
  );
}
