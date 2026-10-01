/**
 * The `jsails/i18n/server` subpath: the ambient `I18n` translator and its bare helpers (server-only).
 *
 * `I18n` resolves the {@link I18nService} of the application the code runs for
 * on every call, so it holds no service and serves any number of
 * concurrently-live applications.
 *
 * `t` / `l` / `choice` are the Laravel `__()`-style terse forms. They are
 * plain named exports and never bare names: `t` collides with `node:test` and
 * i18next.
 */

import { currentServices } from '../context/app-scope.js';
import { i18nToken, type I18nService } from './token.js';

const service = (): I18nService => currentServices().get(i18nToken);

function translate(key: string, arg?: Parameters<I18nService['t']>[1]): string;
function translate(keys: readonly string[], options?: Parameters<I18nService['t']>[1]): string[];
function translate(
  key: string | readonly string[],
  arg?: Parameters<I18nService['t']>[1],
): string | string[] {
  return typeof key === 'string' ? service().t(key, arg) : service().t(key, arg);
}

/** The ambient translator: `I18n.t('nav.home')`. */
export const I18n: I18nService = Object.freeze<I18nService>({
  t: translate,
  tChoice: (key, count, arg) => service().tChoice(key, count, arg),
  exists: (key, options) => service().exists(key, options),
  localize: (value, options) => service().localize(value, options),
  l: (value, options) => service().l(value, options),
  locale: () => service().locale(),
  fallbackLocale: () => service().fallbackLocale(),
  withLocale: (locale) => service().withLocale(locale),
  availableLocales: () => service().availableLocales(),
  resolveRequestLocale: (request, context) => service().resolveRequestLocale(request, context),
});

/** Bare `t` helper: the same ambient-locale resolution as `I18n.t`, module-scoped. */
export function t(key: string, options?: Parameters<I18nService['t']>[1]): string {
  return service().t(key, options);
}

/** Bare `l` (localize) helper: alias of `I18n.l`. */
export function l(value: Date | number, options?: Parameters<I18nService['l']>[1]): string {
  return I18n.l(value, options);
}

/**
 * Bare `choice` helper: alias of `I18n.tChoice`.
 */
export function choice(
  key: string,
  count: number,
  options?: Parameters<I18nService['tChoice']>[2],
): string {
  return I18n.tChoice(key, count, options);
}
