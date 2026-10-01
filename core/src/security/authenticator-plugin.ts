/**
 * `authenticatorPlugin`: the plugin that provides an app's authenticator
 * under `authenticatorToken`, for an app whose credential is its own (an API
 * key, a header its proxy sets) rather than a package's, and for a test app
 * assembled from a config. Its options are the authenticator's definition
 * (what `defineAuthenticator` takes), so an authenticator is itself one:
 * `authenticatorPlugin(apiKeyAuthenticator)`. Setup only provides the
 * service; the authenticator runs when a request carries one of its names.
 *
 * It is on `jsails/kernel` beside `definePlugin`, so a config that lists it
 * loads no database, queue or HTTP runtime.
 */

import { z } from 'zod';

import { definePlugin, type PluginFactory } from '../plugins/contract/define-plugin.js';
import { fn } from '../plugins/contract/option-schemas.js';
import {
  authenticatorToken,
  defineAuthenticator,
  type AuthenticatorOptions,
} from './authenticator.js';

const AUTHENTICATOR_PLUGIN_OPTIONS: z.ZodType<AuthenticatorOptions> = z
  .object({
    cookieNames: z.array(z.string()).readonly().optional(),
    headerNames: z.array(z.string()).readonly().optional(),
    authenticate: fn<AuthenticatorOptions['authenticate']>(),
  })
  .strict();

/**
 * The plugin providing the authenticator its options define under
 * `authenticatorToken`. An app has exactly one authenticator: listing this
 * beside another provider (the `auth` plugin) fails assembly.
 *
 * @throws `config.invalid_options` for options that are not an
 *   authenticator's definition, and `authenticator.invalid_authenticator` at
 *   setup for one without a valid declared name.
 * @public
 */
export const authenticatorPlugin: PluginFactory<AuthenticatorOptions> = definePlugin({
  name: 'authenticator',
  options: AUTHENTICATOR_PLUGIN_OPTIONS,
  provides: [authenticatorToken],
  setup({ options, services }) {
    services.provide(authenticatorToken, defineAuthenticator(options));
  },
});
