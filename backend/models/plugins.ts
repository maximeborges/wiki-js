import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { load } from 'js-yaml'
import { and, eq, inArray, sql } from 'drizzle-orm'

import { pages as pagesTable } from '../db/schema.ts'
import { liveCondition } from '../helpers/publishing.ts'

import { parseModuleProps, type ModuleProp } from '../helpers/common.ts'
import { HOOK_EVENTS } from './hooks.ts'
import {
  activePlugins,
  checkDefinition,
  keepOnFailure,
  runObservers,
  type ActivePlugin,
  type LoadedPlugin,
  type PluginModule,
  type PluginSiteSettings
} from '../helpers/plugins.ts'

/** A short hash of some bytes: what a module's URL carries, so that a new version is a new URL. */
function hashOf(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16)
}

/**
 * A plugin's interface strings, from `locales/<code>.json` -- one flat object of strings per locale,
 * the shape of the wiki's own `backend/locales/<code>.json`. Absent, none.
 */
async function readStrings(dir: string): Promise<Record<string, Record<string, string>>> {
  const out: Record<string, Record<string, string>> = {}
  const files = await fs.readdir(dir).catch(() => [] as string[])
  for (const file of files.filter((name) => name.endsWith('.json'))) {
    const table = JSON.parse(await fs.readFile(path.join(dir, file), 'utf8'))
    out[file.slice(0, -'.json'.length)] = Object.fromEntries(
      Object.entries(table ?? {}).filter(([, value]) => typeof value === 'string')
    ) as Record<string, string>
  }
  return out
}

/**
 * Plugins model
 *
 * Reads the plugins directory (`pluginsPath` in config.yml, `/wiki/plugins` by default — where a
 * container mounts it) at startup and on a reload, and answers which plugins a site has enabled. The rules —
 * what a definition must say, how handlers are run, what a failure means — are in
 * `helpers/plugins.ts`.
 */
class Plugins {
  /**
   * Every plugin found, loaded or not, by key -- replaced whole by a reload, never edited in place,
   * so that a request in flight sees one set from start to end.
   */
  private plugins = new Map<string, LoadedPlugin>()

  /** Where plugins are read from, absolute. */
  get root(): string {
    return path.resolve(WIKI.ROOTPATH, WIKI.config.pluginsPath || '/wiki/plugins')
  }

  /** Read the plugins directory, at boot. */
  async refreshFromDisk(): Promise<void> {
    this.plugins = await this.readFromDisk()
    this.logSet()
  }

  /**
   * Read the plugins directory again, without a restart: Admin → Plugins → Reload, and the
   * `reloadPlugins` event on every other instance (see `core/maintenance.ts`), as content blocks do.
   *
   * The new set is loaded completely before anything changes, then swapped in at once. A plugin that
   * was running and fails to load again keeps running as it was, with the error kept for the admin
   * area (`keepOnFailure`); a new server half is imported under a hash of its bytes, which is what
   * gets past Node's module cache.
   *
   * @param emit Tell the other instances -- false when this IS the event from another instance.
   */
  async reload({ emit = true }: { emit?: boolean } = {}): Promise<LoadedPlugin[]> {
    this.plugins = keepOnFailure(this.plugins, await this.readFromDisk())
    this.logSet()
    if (emit) {
      WIKI.events.outbound.emit('reloadPlugins')
    }
    return this.list()
  }

  private logSet() {
    for (const plugin of this.plugins.values()) {
      if (plugin.reloadError) {
        WIKI.logger.warn(
          `Plugin ${plugin.key}: reload failed, previous version kept: ${plugin.reloadError}`
        )
      } else if (plugin.status === 'loaded') {
        WIKI.logger.info(`Plugin ${plugin.key}: [ LOADED ]`)
      } else {
        WIKI.logger.warn(`Plugin ${plugin.key}: not loaded (${plugin.status}): ${plugin.reason}`)
      }
    }
  }

  /**
   * Every plugin in the plugins directory, each loaded on its own: a folder that cannot be read, or
   * whose definition is wrong, is listed with the reason and never stops the others or the wiki. A
   * missing plugins directory is no plugins; a folder with no `definition.yml` is not a plugin.
   */
  private async readFromDisk(): Promise<Map<string, LoadedPlugin>> {
    const found = new Map<string, LoadedPlugin>()
    let folders: string[] = []
    try {
      folders = (await fs.readdir(this.root, { withFileTypes: true }))
        // -> A link to a folder is a folder here: a plugin is often a link to a build output
        .filter(
          (entry) => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith('.')
        )
        .map((entry) => entry.name)
        .sort()
    } catch {
      WIKI.logger.info(`No plugins directory at ${this.root}: no plugins loaded.`)
      return found
    }
    for (const folder of folders) {
      const dir = path.join(this.root, folder)
      const definitionFile = path.join(dir, 'definition.yml')
      if (!(await fs.stat(definitionFile).catch(() => null))?.isFile()) {
        continue
      }
      found.set(folder, await this.readPlugin(folder, dir, definitionFile))
    }
    return found
  }

  private async readPlugin(
    key: string,
    dir: string,
    definitionFile: string
  ): Promise<LoadedPlugin> {
    const plugin: LoadedPlugin = {
      key,
      definition: null,
      module: null,
      status: 'invalid',
      reason: '',
      path: dir,
      props: {},
      strings: {},
      hash: '',
      reloadError: null
    }
    try {
      const checked = checkDefinition(
        load(await fs.readFile(definitionFile, 'utf8')),
        key,
        HOOK_EVENTS
      )
      plugin.definition = checked.definition
      if (checked.status !== 'loaded') {
        plugin.status = checked.status
        plugin.reason = checked.reason
        return plugin
      }
      // -> Each element's module is hashed for its URL, so that a browser never keeps an old one
      for (const element of Object.values(checked.definition.elements)) {
        element.hash = hashOf(await fs.readFile(path.join(dir, 'client', element.module)))
      }
      plugin.strings = await readStrings(path.join(dir, 'locales'))
      // -> In declared order, as every other module kind lists its props
      plugin.props = Object.fromEntries(
        Object.entries(parseModuleProps(checked.definition.props as any)).sort(
          ([, a], [, b]) => a.order - b.order
        )
      )
      const server = path.join(dir, 'server.js')
      const bytes = await fs.readFile(server).catch(() => null)
      if (bytes) {
        plugin.hash = hashOf(bytes)
        plugin.module = (await import(
          `${pathToFileURL(server).href}?h=${plugin.hash}`
        )) as PluginModule
      } else {
        plugin.module = {}
      }
      plugin.status = 'loaded'
    } catch (err: any) {
      plugin.status = 'invalid'
      plugin.reason = err?.message ?? String(err)
    }
    return plugin
  }

  /** Every plugin found, loaded or not, for the admin area. */
  list(): LoadedPlugin[] {
    return [...this.plugins.values()]
  }

  get(key: string): LoadedPlugin | null {
    return this.plugins.get(key) ?? null
  }

  /** A loaded plugin's settings, parsed as every module's props are. Empty for one not loaded. */
  propsOf(key: string): Record<string, ModuleProp> {
    return (this.plugins.get(key)?.props ?? {}) as Record<string, ModuleProp>
  }

  /** A loaded plugin's settings' defaults. */
  defaultsOf(key: string): Record<string, unknown> {
    return Object.fromEntries(
      Object.entries(this.propsOf(key)).map(([name, prop]) => [name, prop.default])
    )
  }

  /** A site's stored settings for its plugins. */
  settingsFor(siteId: string): Record<string, PluginSiteSettings> {
    return WIKI.sites[siteId]?.config?.plugins ?? {}
  }

  /** The plugins a site has enabled, in the order it runs them, each with its settings. */
  activeFor(siteId: string): ActivePlugin[] {
    return activePlugins(this.list(), this.settingsFor(siteId), (plugin) =>
      this.defaultsOf(plugin.key)
    )
  }

  /**
   * Hand a webhook event to the observers subscribed to it (`events` in their definition), as
   * `hooks.emit` queues it for the webhooks: the same name, the same payload, with its metadata and
   * content. In-process and never awaited by the action that raised it -- an observer cannot slow it
   * down or fail it. Only the plugins of the event's site, and, for an event that names no site, every
   * plugin enabled on some site, once.
   *
   * Observers get a context without a requester -- the site, their own settings and a log -- since
   * the event is about something that already happened, not about somebody reading.
   */
  notify(event: string, data: Record<string, any>): void {
    const siteIds = typeof data?.siteId === 'string' ? [data.siteId] : Object.keys(WIKI.sites ?? {})
    const seen = new Set<string>()
    for (const siteId of siteIds) {
      const active = this.activeFor(siteId).filter((entry) => !seen.has(entry.plugin.key))
      active.forEach((entry) => seen.add(entry.plugin.key))
      const locales = WIKI.sites[siteId]?.config?.locales ?? {}
      runObservers(
        event,
        active,
        data,
        (entry) =>
          Object.freeze({
            plugin: { key: entry.plugin.key, config: structuredClone(entry.config) },
            site: {
              id: siteId,
              primaryLocale: locales.primary ?? 'en',
              activeLocales: [...(locales.active ?? [])]
            },
            log: {
              info: (message: string) => WIKI.logger.info(`Plugin ${entry.plugin.key}: ${message}`),
              warn: (message: string) => WIKI.logger.warn(`Plugin ${entry.plugin.key}: ${message}`)
            }
          }),
        { warn: (message: string) => WIKI.logger.warn(message) }
      ).catch(() => {})
    }
  }

  /**
   * The pages at some paths in a locale, by path, with what the page rules and the publishing rule are
   * asked about -- for the plugin context's `pages` helpers, which hand a plugin only the ones the
   * requester may be told of. One query, however many paths a menu names.
   */
  async pagesAt(
    siteId: string,
    locale: string,
    paths: string[]
  ): Promise<
    Map<string, { id: string; path: string; title: string; tags: string[]; isLive: boolean }>
  > {
    if (paths.length < 1) {
      return new Map()
    }
    const rows = await WIKI.db
      .select({
        id: pagesTable.id,
        path: pagesTable.path,
        title: pagesTable.title,
        tags: pagesTable.tags,
        isLive: sql<boolean>`${liveCondition(pagesTable)}`.mapWith(Boolean)
      })
      .from(pagesTable)
      .where(
        and(
          eq(pagesTable.siteId, siteId),
          eq(pagesTable.locale, locale),
          inArray(pagesTable.path, paths)
        )
      )
    return new Map(
      rows.map((row) => [
        row.path,
        {
          id: row.id,
          path: row.path,
          title: row.title,
          tags: (row.tags ?? []) as string[],
          isLive: Boolean(row.isLive)
        }
      ])
    )
  }

  /**
   * What the interface needs of a site's enabled plugins: their elements and strings. Never their
   * settings, which are the server's: a plugin's element is handed what it needs as data by the core.
   */
  publicListFor(siteId: string) {
    return this.activeFor(siteId).map(({ plugin }) => ({
      key: plugin.key,
      version: plugin.definition!.version,
      elements: plugin.definition!.elements,
      strings: plugin.strings
    }))
  }
}

export const plugins = new Plugins()
