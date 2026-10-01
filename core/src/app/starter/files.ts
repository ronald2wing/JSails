/**
 * Starter file-map assembly.
 *
 * `createStarterFiles` produces the complete file set for a fresh JSails
 * starter application as an in-memory map of portable relative paths to file
 * contents. It reads a fixed allowlist of bundled text templates from the
 * package root (resolved relative to this compiled module, never the process
 * working directory), strips the `.template` suffix, and rewrites the
 * `package.json` `name` and `jsails` dependency in place. It never writes to
 * disk, never installs dependencies, and never spawns a subprocess — the
 * caller owns every filesystem effect.
 *
 * The starter ships five shapes. The default (`starter`) is a static-site
 * build:
 * templates from `templates/starter/` with a real `jsails.app.js`
 * (`plugins.use: []`, no marketplace/DB), pages + a Preact island + Vite, and
 * no auth, API, server components, or Jamal. `admin: true`, `blog: true`, and
 * `saas: true` share the server-rendered web templates from
 * `templates/starter-web/`: admin adds the admin panel, while blog adds the
 * first-party blog plugin, media library, and site config to the admin panel
 * plus the blog post page (the plugin's routes serve `/blog`); saas adds the
 * admin panel plus multi-tenancy and feature flags.
 * The web shapes also get the production `Dockerfile` and `.dockerignore`
 * that `jamal deploy` builds, rendered by the generator behind
 * `jsails make:dockerfile` rather than copied from a template.
 * `cli: true` is a separate,
 * Laravel-Zero-style CLI-only shape from `templates/starter-cli/` with a real
 * `jsails.app.js` (the same extension seam as the web starter, with
 * `plugins.use: []`), no web surface (`pages/`, `api/`, `public/`, `client/`,
 * auth, admin, blog, or Vite), and a trimmed `tsconfig.json`. `starter: true` is
 * an explicit spelling of the default shape; `cli` and `starter` are mutually
 * exclusive with `admin`/`blog`/`saas` and with each other.
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { isPlainObject } from '../../json/shape.js';
import { renderCliGuide, renderStaticGuide, renderWebGuide } from './guides.js';
import { buildPackageJson, EXTRA_SCRIPTS } from './package-json.js';
import {
  resolveStarterFeatures,
  resolveStarterPreset,
  type StarterFeature,
  type WebStarterVariant,
} from './presets.js';
import { CONTROL_CHARS } from '../../support/strings.js';
import { JsailsError } from '../../errors/jsails-error.js';

export type { WebStarterVariant } from './presets.js';

/** Absolute path of the package root, resolved from this compiled module. */
const PACKAGE_ROOT = resolve(import.meta.dirname, '../../../../');

/** Stable failure code carried by {@link StarterError}. */
export type StarterErrorCode = 'invalid_options' | 'invalid_template' | 'missing_version';

/** Raised for any invalid starter option or unreadable bundled file. */
export class StarterError extends JsailsError {
  constructor(
    readonly code: StarterErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Options for {@link createStarterFiles}. */
export interface StarterOptions {
  /** npm package name for the generated project. Defaults to `"jsails-app"`. */
  readonly name?: string;
  /**
   * Value of the `jsails` entry in the generated `package.json`. Defaults to
   * the framework's own package version; when supplied it must be a non-empty
   * `file:` specifier (e.g. `"file:../jsails"`) or an npm semver range
   * (e.g. `"^1.0.0"`).
   */
  readonly jsailsDependency?: string;
  /**
   * Package dependency overrides merged over the variant's default plugin
   * dependency map (e.g. `@jsails/admin`, `@jsails/auth`, ...). An override
   * replaces a feature's spec for the same package; an undeclared package is
   * added to `dependencies`. Each key is a
   * valid npm package name and each value a `file:` specifier (e.g.
   * `"file:/tmp/jsails-blog-1.0.0.tgz"`) or an npm semver range. This lets a
   * checked-out workspace install its plugins from local tarballs
   * (`jsails create --package-dependency @jsails/blog=file:...`) instead of
   * unpublished npm versions.
   */
  readonly packageDependencies?: Readonly<Record<string, string>>;
  /**
   * Include the admin panel (`@jsails/admin`) in the generated app config.
   * Defaults to `false`; the default starter is a static site with no auth.
   */
  readonly admin?: boolean;
  /**
   * Include the first-party blog plugin (`@jsails/blog`), the media library,
   * and the blog post page. Enables the admin panel as part of the blog shape.
   * Defaults to `false`.
   */
  readonly blog?: boolean;
  /**
   * Include multi-tenancy (`@jsails/tenancy`) and feature flags
   * (`@jsails/flags`) alongside the admin panel. Enables the admin panel as part
   * of the saas shape but ships no blog, editor, or media.
   * Defaults to `false`. Mutually exclusive with {@link StarterOptions.admin},
   * {@link StarterOptions.blog}, {@link StarterOptions.starter}, and
   * {@link StarterOptions.cli}.
   */
  readonly saas?: boolean;
  /**
   * Generate the CLI-only starter (a Laravel-Zero-style command project with no
   * web surface) instead of a web or default starter. Defaults to `false`. Mutually
   * exclusive with {@link StarterOptions.admin}, {@link StarterOptions.blog},
   * and {@link StarterOptions.starter}.
   */
  readonly cli?: boolean;
  /**
   * Generate the default static-site starter explicitly. This is the
   * default shape when no shape flag is supplied, so the flag exists mainly to
   * reject an ambiguous combination with `admin`/`blog`/`cli`. Mutually
   * exclusive with {@link StarterOptions.admin}, {@link StarterOptions.blog},
   * and {@link StarterOptions.cli}.
   */
  readonly starter?: boolean;
  /**
   * `AGENTS.md` content for the generated project. Defaults to the framework's
   * own bundled guide; when supplied it replaces that guide, with the
   * app-specific starter instructions always prepended.
   */
  readonly guide?: string;
}

/** The generated file set: portable relative path -> file contents. */
export interface StarterFiles {
  readonly files: Readonly<Record<string, string>>;
}

/** Default npm name of the generated project. */
const DEFAULT_NAME = 'jsails-app';

/** C0 controls plus DEL — never valid in a single-token option value. */

/** C0 controls except tab/LF/CR, plus DEL — never valid in free-form text. */
const TEXT_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/**
 * Conservative npm package name: lowercase, URL-safe, no leading "." or "_",
 * with an optional leading `@scope/`. This accepts the subset of names npm
 * allows for new packages.
 */
const NPM_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

/** Maximum length npm accepts for a package name. */
const MAX_NAME_LENGTH = 214;

/** Validate the generated project name. Errors never echo the raw value. */
function assertName(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new StarterError('invalid_options', 'options.name must be a non-empty string');
  }
  if (CONTROL_CHARS.test(value)) {
    throw new StarterError('invalid_options', 'options.name must not contain control characters');
  }
  if (value.length > MAX_NAME_LENGTH) {
    throw new StarterError('invalid_options', 'options.name must not exceed 214 characters');
  }
  if (!NPM_NAME_PATTERN.test(value)) {
    throw new StarterError(
      'invalid_options',
      'options.name must be a valid npm package name (lowercase, URL-safe, no leading "." or "_")',
    );
  }
  return value;
}

/** Validate a supplied `jsails` dependency specifier. Accepts either a
 *  `file:` specifier (a packed tarball / local path — the framework-checkout
 *  workflow) or a bare npm semver range (`^1.0.0`, `1.0.0`, `>=1.0.0 <2.0.0`)
 *  resolved from the registry — the public-release path. */
function assertDependency(value: unknown): string {
  return assertFileOrRangeSpec(value, 'options.jsailsDependency');
}

/** Validate a dependency spec as a `file:` specifier or an npm semver range. */
function assertFileOrRangeSpec(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new StarterError('invalid_options', `${label} must be a non-empty string`);
  }
  if (CONTROL_CHARS.test(value)) {
    throw new StarterError('invalid_options', `${label} must not contain control characters`);
  }
  if (value.startsWith('file:')) {
    if (value.length <= 'file:'.length) {
      throw new StarterError('invalid_options', `${label} file: specifier must name a path`);
    }
    return value;
  }
  if (!isSemverRange(value)) {
    throw new StarterError(
      'invalid_options',
      `${label} must be a "file:" specifier or an npm semver range`,
    );
  }
  return value;
}

/** A loose-but-safe npm semver range check: digits/dots plus range operators and
 *  whitespace separators. Deliberately not a full semver parser — it only guards
 *  against shell-syntax/control injection; npm's own resolver does the real parse. */
const SEMVER_RANGE_PATTERN =
  /^(?:[~^><=]?\s*\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?)(?:\s*(?:[~^><=]?\s*\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?))*$/;

function isSemverRange(value: string): boolean {
  return SEMVER_RANGE_PATTERN.test(value);
}

/** Validate an overriding guide. Newlines/tabs are allowed; other controls are not. */
function assertGuide(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new StarterError('invalid_options', 'options.guide must be a non-empty string');
  }
  if (TEXT_CONTROL_CHARS.test(value)) {
    throw new StarterError('invalid_options', 'options.guide must not contain control characters');
  }
  return value;
}

/** Validate an `admin`/`blog` flag as a boolean (or undefined). */
function assertFlag(value: unknown, label: string): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw new StarterError('invalid_options', `options.${label} must be a boolean`);
  }
  return value;
}

/**
 * Validate the package-dependency override map: a plain object keyed by valid
 * npm package names, each value a `file:` specifier or an npm semver range.
 * Returns a frozen, prototype-free copy; errors never echo the raw key/value.
 */
function assertPackageDependencies(value: unknown): Readonly<Record<string, string>> {
  if (value === undefined) {
    return Object.freeze(Object.create(null) as Record<string, string>);
  }
  if (!isPlainObject(value)) {
    throw new StarterError('invalid_options', 'options.packageDependencies must be a plain object');
  }
  const out: Record<string, string> = Object.create(null);
  for (const [name, spec] of Object.entries(value)) {
    if (!NPM_NAME_PATTERN.test(name)) {
      throw new StarterError(
        'invalid_options',
        'options.packageDependencies keys must be valid npm package names',
      );
    }
    out[name] = assertFileOrRangeSpec(spec, 'options.packageDependencies value');
  }
  return Object.freeze(out);
}

/** The framework's own version, read from the bundled package manifest. */
async function readPackageVersion(): Promise<string> {
  const text = await readFile(join(PACKAGE_ROOT, 'package.json'), 'utf8');
  const pkg = JSON.parse(text) as { version?: unknown };
  if (typeof pkg.version !== 'string' || pkg.version.length === 0) {
    throw new StarterError(
      'missing_version',
      'the jsails package must declare a non-empty version',
    );
  }
  return pkg.version;
}

/** The framework's own reader guide, bundled at the package root. */
async function readBundledGuide(): Promise<string> {
  return readFile(join(PACKAGE_ROOT, 'AGENTS.md'), 'utf8');
}

/** Strip the `.template` suffix from a bundled template path, if present. */
function toOutputPath(template: string): string {
  return template.endsWith('.template') ? template.slice(0, -'.template'.length) : template;
}

/** The token in `jamal.config.ts.template` that becomes the app's Jamal service name. */
const JAMAL_SERVICE_PLACEHOLDER = '__JSAILS_JAMAL_SERVICE__';

/** Longest Jamal service name the jamal config accepts (Docker's project-name bound). */
const MAX_JAMAL_SERVICE_LENGTH = 63;

/** Hex digits of the name's digest a shortened service name ends with. */
const JAMAL_SERVICE_DIGEST_LENGTH = 8;

/**
 * The Jamal service name of an app called `name` (a name {@link assertName}
 * accepted, so it starts with a lowercase letter or digit): every run of
 * characters outside `[a-z0-9]` (a scope's `@` and `/`, `.`, `_`, `-`) becomes
 * one `-`, with no `-` at either end. Jamal names the local Compose project,
 * the production containers, and their volumes after it, so it must be unique
 * to the app and stable, which the name the developer chose at create time
 * is. A slug longer than 63 characters is cut and ends with a digest of the
 * whole name, so two long names that share their first 63 characters still
 * get different projects. The result satisfies both Docker's project-name
 * rule and its image-name rule, since the starter uses it for `image` too.
 */
function jamalServiceName(name: string): string {
  const slug = name.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (slug.length <= MAX_JAMAL_SERVICE_LENGTH) return slug;
  const digest = createHash('sha256')
    .update(name)
    .digest('hex')
    .slice(0, JAMAL_SERVICE_DIGEST_LENGTH);
  const head = slug
    .slice(0, MAX_JAMAL_SERVICE_LENGTH - JAMAL_SERVICE_DIGEST_LENGTH - 1)
    .replace(/-$/, '');
  return `${head}-${digest}`;
}

/** The whole line in `jamal.config.ts.template` that the preset's deploy env replaces. */
const DEPLOY_ENV_PLACEHOLDER = '    // __JSAILS_PRESET_DEPLOY_ENV__\n';

const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/**
 * The `env` entries the selected features add to `jamal.config.ts`, one line
 * each, or the empty string. The names are spliced into JavaScript source, so
 * anything but a plain upper-case variable name is refused.
 */
function deployEnvLines(features: readonly StarterFeature[]): string {
  const names = new Set<string>();
  for (const feature of features) {
    for (const envName of feature.deployEnv ?? []) {
      if (!ENV_NAME_PATTERN.test(envName)) {
        throw new StarterError('invalid_template', 'starter feature deploy env name is invalid');
      }
      names.add(envName);
    }
  }
  return [...names]
    .map((envName) => `    ${envName}: { value: secret('${envName}'), clear: true },\n`)
    .join('');
}

/**
 * Generate the starter file set. Reads only the bundled templates and, when no
 * override is given, the bundled package version and guide; performs no writes,
 * installs, or subprocesses; and returns a frozen, prototype-free file map.
 */
export async function createStarterFiles(options: StarterOptions = {}): Promise<StarterFiles> {
  if (!isPlainObject(options)) {
    throw new StarterError('invalid_options', 'options must be a plain object');
  }

  const name = assertName(options.name ?? DEFAULT_NAME);
  const dependency =
    options.jsailsDependency === undefined
      ? await readPackageVersion()
      : assertDependency(options.jsailsDependency);
  const admin = assertFlag(options.admin, 'admin');
  const blog = assertFlag(options.blog, 'blog');
  const saas = assertFlag(options.saas, 'saas');
  const cli = assertFlag(options.cli, 'cli');
  const starter = assertFlag(options.starter, 'starter');
  if (cli === true && (admin === true || blog === true || saas === true || starter === true)) {
    throw new StarterError(
      'invalid_options',
      'options.cli cannot be combined with options.admin, options.blog, options.saas, or options.starter',
    );
  }
  if (starter === true && (admin === true || blog === true || saas === true)) {
    throw new StarterError(
      'invalid_options',
      'options.starter cannot be combined with options.admin, options.blog, or options.saas',
    );
  }
  if (saas === true && (admin === true || blog === true)) {
    throw new StarterError(
      'invalid_options',
      'options.saas cannot be combined with options.admin or options.blog',
    );
  }
  const resolution = resolveStarterPreset({ admin, blog, saas, cli, starter });
  if (!resolution.ok) {
    // The conflict validation above already throws for any flag combination
    // `resolveStarterPreset` would reject, so this is a defensive guard.
    throw new StarterError('invalid_options', resolution.message);
  }
  const preset = resolution.preset;
  const features = resolveStarterFeatures(preset);
  const guide = options.guide === undefined ? await readBundledGuide() : assertGuide(options.guide);
  const packageDependencies = assertPackageDependencies(options.packageDependencies);

  // Feature modules own their package dependencies. A caller's explicit
  // `--package-dependency` override wins over every feature module, in the
  // field the feature declared the package in (a build tool stays a
  // development dependency).
  const extraDependencies: Record<string, string> = Object.create(null);
  const extraDevDependencies: Record<string, string> = Object.create(null);
  const collect = (
    target: Record<string, string>,
    entries: Readonly<Record<string, string>> | undefined,
  ): void => {
    for (const [packageName, spec] of Object.entries(entries ?? {})) {
      const existing = target[packageName];
      if (existing !== undefined && existing !== spec) {
        throw new StarterError(
          'invalid_template',
          'starter feature modules disagree on a package dependency',
        );
      }
      target[packageName] = spec;
    }
  };
  for (const feature of features) {
    collect(extraDependencies, feature.dependencies);
    collect(extraDevDependencies, feature.devDependencies);
  }
  for (const [packageName, spec] of Object.entries(packageDependencies)) {
    if (Object.hasOwn(extraDevDependencies, packageName)) {
      extraDevDependencies[packageName] = spec;
    } else {
      extraDependencies[packageName] = spec;
    }
  }

  const files: Record<string, string> = Object.create(null);
  const addTemplate = async (
    template: string,
    outputPath: string,
    baseDir: 'starter' | 'starter-web' | 'starter-cli',
  ): Promise<void> => {
    const text = await readFile(join(PACKAGE_ROOT, 'templates', baseDir, template), 'utf8');
    if (outputPath === 'package.json') {
      files[outputPath] = buildPackageJson(
        text,
        name,
        dependency,
        baseDir === 'starter-web' ? EXTRA_SCRIPTS : {},
        extraDependencies,
        extraDevDependencies,
      );
    } else if (outputPath === 'jamal.config.ts' && baseDir === 'starter-web') {
      if (!text.includes(DEPLOY_ENV_PLACEHOLDER) || !text.includes(JAMAL_SERVICE_PLACEHOLDER)) {
        throw new StarterError(
          'invalid_template',
          'starter deploy config template is missing a placeholder',
        );
      }
      files[outputPath] = text
        .replace(DEPLOY_ENV_PLACEHOLDER, deployEnvLines(features))
        .replaceAll(JAMAL_SERVICE_PLACEHOLDER, jamalServiceName(name));
    } else {
      files[outputPath] = text;
    }
  };

  const seenOutputs = new Set<string>();
  for (const feature of features) {
    if (feature.templates === undefined) continue;
    for (const template of feature.templates.files) {
      const outputPath = toOutputPath(template);
      if (seenOutputs.has(outputPath)) {
        throw new StarterError(
          'invalid_template',
          'starter feature modules contribute the same output file',
        );
      }
      seenOutputs.add(outputPath);
      await addTemplate(template, outputPath, feature.templates.base);
    }
  }

  const selectProvider = (
    key: 'appConfig' | 'databaseConfig',
  ):
    | NonNullable<StarterFeature['appConfig']>
    | NonNullable<StarterFeature['databaseConfig']>
    | undefined => {
    let selected:
      | NonNullable<StarterFeature['appConfig']>
      | NonNullable<StarterFeature['databaseConfig']>
      | undefined;
    for (const feature of features) {
      const provider = feature[key];
      if (provider === undefined) continue;
      if (selected === undefined || provider.priority > selected.priority) {
        selected = provider;
      }
    }
    return selected;
  };

  if (features.some((feature) => feature.productionImage === true)) {
    if (seenOutputs.has('Dockerfile') || seenOutputs.has('.dockerignore')) {
      throw new StarterError(
        'invalid_template',
        'a starter template collides with the generated production image files',
      );
    }
    // Loaded on demand: `jsails/app` re-exports this module, and every app that
    // imports it would otherwise load the image generator it never calls.
    const { renderAppDockerfile, renderAppDockerignore } = await import('../dockerfile.js');
    files['Dockerfile'] = renderAppDockerfile();
    files['.dockerignore'] = renderAppDockerignore();
  }

  const appConfig = selectProvider('appConfig');
  if (appConfig === undefined) {
    throw new StarterError('invalid_template', 'starter preset has no app config provider');
  }
  await addTemplate(appConfig.template, 'jsails.app.js', appConfig.base);

  const databaseConfig = selectProvider('databaseConfig');
  if (databaseConfig !== undefined) {
    await addTemplate(databaseConfig.template, 'jsails.database.js', databaseConfig.base);
  }

  if (preset.kind === 'cli') {
    files['AGENTS.md'] = renderCliGuide(guide);
  } else if (preset.kind === 'static') {
    files['AGENTS.md'] = renderStaticGuide(guide);
  } else {
    files['AGENTS.md'] = renderWebGuide(guide, { variant: preset.id as WebStarterVariant });
  }

  return Object.freeze({ files: Object.freeze(files) });
}
