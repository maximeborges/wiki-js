/**
 * Plugins: features that live outside the core, loaded from a directory on disk at startup.
 *
 * **`dev/specs/plugins.md` is the contract**: the folder layout, `definition.yml`, the hooks and their
 * exact shapes, the mount places, the security rules and the reload semantics. This file holds the
 * rules that can be stated without the database or `WIKI`, so that they can be tested alone:
 * checking a definition, and choosing and ordering a site's plugins. `models/plugins.ts` reads the
 * disk.
 */

/** The plugin API versions this core can load. A definition naming another is listed, not loaded. */
export const SUPPORTED_PLUGIN_API_VERSIONS = [1]

/** The interface places a plugin can put an element in. */
export const PLUGIN_MOUNT_POINTS = [
  'page:aboveArticle',
  'nav:itemDecoration',
  'sidebar:body'
] as const
export type PluginMountPoint = (typeof PLUGIN_MOUNT_POINTS)[number]

/** The transformers the core runs, and what each is handed — see the routes that run them. */
export const PLUGIN_TRANSFORMERS = [
  'page:resolve',
  'navigation:items',
  'tree:browse',
  'tree:pages'
] as const
export type PluginTransformer = (typeof PLUGIN_TRANSFORMERS)[number]

/**
 * The actions a validator may refuse: the webhook events (`HOOK_EVENTS` in `models/hooks.ts`) that
 * have one to refuse, by the same names, and asked with the same payload the webhook is sent.
 */
export const PLUGIN_VALIDATORS = ['page:create', 'page:edit'] as const
export type PluginValidator = (typeof PLUGIN_VALIDATORS)[number]

/** One interface element a plugin brings, as `definition.yml` declares it. */
export interface PluginElement {
  /** The custom element's tag. Must start with the plugin's key, so two plugins cannot collide. */
  tag: string
  /** The module defining it, relative to the plugin's `client/` folder. */
  module: string
  /** A hash of the module's bytes, filled in when it is loaded: what its URL is cache-busted by. */
  hash?: string
}

/** A plugin's `definition.yml`, as read and checked. */
export interface PluginDefinition {
  key: string
  title: string
  description: string
  author: string
  version: string
  apiVersion: number
  /** Settings, in the shape every module's `props` are declared in. */
  props: Record<string, unknown>
  elements: Partial<Record<PluginMountPoint, PluginElement>>
  /** The webhook events its observers subscribe to, as a webhook lists them (`HOOK_EVENTS`). */
  events: string[]
}

/** What a plugin's built `server.js` exports. Every member is optional. */
export interface PluginModule {
  transformers?: Partial<Record<PluginTransformer, (input: any, ctx: any) => unknown>>
  validators?: Partial<Record<PluginValidator, (input: any, ctx: any) => unknown>>
  /** Observers, by webhook event name; only those `definition.yml` lists under `events` are called. */
  events?: Record<string, (input: any, ctx: any) => unknown>
  queries?: Record<string, (input: any, ctx: any) => unknown>
}

/** A plugin as the core holds it after startup. */
export interface LoadedPlugin {
  key: string
  definition: PluginDefinition | null
  /** Null where the plugin was not loaded — see `status`. */
  module: PluginModule | null
  /** `loaded`, or why not: `unsupported` (its `apiVersion`) or `invalid` (anything else). */
  status: 'loaded' | 'unsupported' | 'invalid'
  reason: string
  /** Where it was found on disk. */
  path: string
  /** Its settings, as `parseModuleProps` reads them from the definition's `props`. */
  props: Record<string, unknown>
  /** Its interface strings, by locale code, from its `locales/<code>.json`. */
  strings: Record<string, Record<string, string>>
  /** A hash of its `server.js`, which the module was imported under. Empty for one without. */
  hash: string
}

/** A site's settings for one plugin, as stored under `plugins.<key>` in its config. */
export interface PluginSiteSettings {
  isEnabled?: boolean
  order?: number
  config?: Record<string, unknown>
}

const KEY_PATTERN = /^[a-z][a-z0-9-]{1,48}[a-z0-9]$/

/**
 * Check a parsed `definition.yml` against the folder it was found in.
 *
 * @returns The definition, or why it cannot be loaded. `unsupported` is kept apart from `invalid` so
 *   that the admin area can say "written for another version of Wiki.js" rather than "broken".
 */
export function checkDefinition(
  raw: unknown,
  folderName: string,
  knownEvents: readonly string[] = []
):
  | { status: 'loaded'; definition: PluginDefinition }
  | { status: 'unsupported' | 'invalid'; reason: string; definition: PluginDefinition | null } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'invalid', reason: 'definition.yml is not a mapping.', definition: null }
  }
  const def = raw as Record<string, any>
  if (def.key !== folderName || !KEY_PATTERN.test(def.key)) {
    return {
      status: 'invalid',
      reason: `The key must be the folder's name, in lowercase letters, digits and hyphens (got "${def.key}").`,
      definition: null
    }
  }
  const elements: PluginDefinition['elements'] = {}
  for (const [place, el] of Object.entries(def.elements ?? {})) {
    const element = el as Record<string, any>
    if (!(PLUGIN_MOUNT_POINTS as readonly string[]).includes(place)) {
      return { status: 'invalid', reason: `Unknown interface place "${place}".`, definition: null }
    }
    if (
      typeof element?.tag !== 'string' ||
      !element.tag.startsWith(`${def.key}-`) ||
      typeof element?.module !== 'string' ||
      !/^[\w./-]+\.js$/.test(element.module) ||
      element.module.includes('..')
    ) {
      return {
        status: 'invalid',
        reason: `The element for "${place}" needs a tag starting with "${def.key}-" and a .js module inside client/.`,
        definition: null
      }
    }
    elements[place as PluginMountPoint] = { tag: element.tag, module: element.module }
  }
  const events: string[] = Array.isArray(def.events) ? def.events.map(String) : []
  const unknownEvent = events.find((event) => !knownEvents.includes(event))
  if (unknownEvent) {
    return { status: 'invalid', reason: `Unknown event "${unknownEvent}".`, definition: null }
  }
  const definition: PluginDefinition = {
    key: def.key,
    title: String(def.title ?? def.key),
    description: String(def.description ?? ''),
    author: String(def.author ?? ''),
    version: String(def.version ?? ''),
    apiVersion: Number(def.apiVersion),
    props: def.props && typeof def.props === 'object' ? def.props : {},
    elements,
    events
  }
  if (!SUPPORTED_PLUGIN_API_VERSIONS.includes(definition.apiVersion)) {
    return {
      status: 'unsupported',
      reason: `Written for plugin API version ${def.apiVersion ?? '(none)'}; this version of Wiki.js supports ${SUPPORTED_PLUGIN_API_VERSIONS.join(', ')}.`,
      definition
    }
  }
  return { status: 'loaded', definition }
}

/** A plugin enabled on a site, with its settings over the defaults its definition declares. */
export interface ActivePlugin {
  plugin: LoadedPlugin
  config: Record<string, unknown>
}

/**
 * The plugins a site has enabled, in the order it runs them: by `order`, then by key.
 *
 * @param defaults The default value of each setting, by plugin key.
 */
export function activePlugins(
  plugins: LoadedPlugin[],
  settings: Record<string, PluginSiteSettings> | undefined,
  defaults: (plugin: LoadedPlugin) => Record<string, unknown>
): ActivePlugin[] {
  return plugins
    .filter((plugin) => plugin.status === 'loaded' && settings?.[plugin.key]?.isEnabled === true)
    .sort(
      (a, b) =>
        (settings?.[a.key]?.order ?? 0) - (settings?.[b.key]?.order ?? 0) ||
        a.key.localeCompare(b.key)
    )
    .map((plugin) => ({
      plugin,
      config: { ...defaults(plugin), ...settings?.[plugin.key]?.config }
    }))
}
