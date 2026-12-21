import type { FastifyRequest } from 'fastify'

import { resolveLink } from '../helpers/pageLinks.ts'
import { runValidators, type ActivePlugin, type PluginValidator } from '../helpers/plugins.ts'
import type { NavigationItem, NavigationTargetPage } from '../models/navigation.ts'
import type { TreeOrderBy } from '../models/tree.ts'
import { mayKnowOfPage, mayOnPage, pagePermissionsFor, unpublishedFor } from './pages.ts'

/**
 * The request half of plugins: the context a handler is handed, and asking the site's validators
 * before an action. The rules themselves are in `helpers/plugins.ts`.
 */

const log = { warn: (message: string) => WIKI.logger.warn(message) }

/** What a menu read for a reader is filtered by, as `GET …/navigation/:navId` filters it. */
function readerMenuOptions(req: FastifyRequest) {
  const unpublished = unpublishedFor(req)
  return {
    userGroups: req.apiKey
      ? req.apiKey.groupIds
      : req.session?.authenticated
        ? (req.session.groups ?? [])
        : [],
    mayOpenPage: (page: NavigationTargetPage) =>
      mayOnPage(req, 'read:pages', page) &&
      (page.isLive || (unpublished !== false && unpublished(page)))
  }
}

/** One level of the Browse listing as this requester may see it -- `GET …/tree/browse`'s answer. */
export async function readableBrowseLevel(
  req: FastifyRequest,
  siteId: string,
  locale: string,
  path: string | undefined
) {
  const level = await WIKI.models.tree.browse({
    siteId,
    path,
    locale,
    unpublished: unpublishedFor(req)
  })
  if (!level) {
    return null
  }
  const actor = WIKI.models.groups.actorForRequest(req)
  return {
    ...level,
    items: level.items.filter((item) =>
      WIKI.models.groups.checkAccess(actor, 'read:pages', {
        siteId,
        path: item.path,
        locale,
        tags: item.tags
      })
    )
  }
}

/** The query `GET …/tree/pages` lists by. */
export interface ListedPagesQuery {
  path?: string
  tags?: string[] | null
  limit?: number
  orderBy?: TreeOrderBy
  orderByDirection?: 'asc' | 'desc'
  depth?: number
}

/** The pages under a path as this requester may see them -- `GET …/tree/pages`'s answer. */
export function readableListedPages(
  req: FastifyRequest,
  siteId: string,
  locale: string,
  query: ListedPagesQuery
) {
  return WIKI.models.tree.listPages({
    siteId,
    locale,
    ...query,
    unpublished: unpublishedFor(req),
    actor: WIKI.models.groups.actorForRequest(req)
  })
}

/**
 * The context a plugin's handler is handed: the site, the plugin's own settings, the reader's
 * locale, and read helpers already bound to the requester -- every one of them answers only what
 * this requester may be told of. Never the database, a model or the request: a plugin reads the wiki
 * through this and nothing else. In-process that is a contract and not a sandbox.
 */
export function pluginContext(
  req: FastifyRequest,
  siteId: string,
  readerLocale: string | null,
  active: ActivePlugin
) {
  const locales = WIKI.sites[siteId]?.config?.locales ?? {}
  const knowable = (
    locale: string,
    page: { path: string; tags: string[]; isLive: boolean } | undefined
  ) => Boolean(page && mayKnowOfPage(req, { siteId, locale, ...page }))
  return Object.freeze({
    plugin: { key: active.plugin.key, config: structuredClone(active.config) },
    site: {
      id: siteId,
      primaryLocale: (locales.primary ?? 'en') as string,
      activeLocales: [...(locales.active ?? [])] as string[],
      navigation: {
        addPagesPlacement: WIKI.sites[siteId]?.config?.navigation?.addPagesPlacement ?? 'end'
      }
    },
    /** The locale the reader is browsing in, where the request says. */
    readerLocale,
    log: {
      info: (message: string) => WIKI.logger.info(`Plugin ${active.plugin.key}: ${message}`),
      warn: (message: string) => WIKI.logger.warn(`Plugin ${active.plugin.key}: ${message}`)
    },
    /** A page's address: `/fr/notes/one`, or unprefixed for the primary locale on a site that allows it. */
    urlFor: (locale: string, path: string) => WIKI.models.pages.urlFor(siteId, locale, path),
    /** The page a menu link's target addresses, read in `locale` -- or null for anything else. */
    linkedPage: (href: string, locale: string) => {
      const link = resolveLink(href ?? '', { siteId, locale, path: '' })
      return link?.kind === 'page' && link.targetLocale
        ? { locale: link.targetLocale, path: link.targetPath || 'home' }
        : null
    },
    pages: {
      /** The pages at some paths in a locale that this reader may be told of, by path. */
      findMany: async (locale: string, paths: string[]) => {
        const rows = await WIKI.models.plugins.pagesAt(siteId, locale, paths)
        return new Map(
          [...rows]
            .filter(([, page]) => knowable(locale, page))
            .map(([path, page]) => [path, { id: page.id, locale, path, title: page.title }])
        )
      },
      /** Whether this reader holds `write:pages` at a path -- what writing a page there needs. */
      mayWrite: (locale: string, path: string) =>
        pagePermissionsFor(req, { siteId, locale, path, tags: [] }).includes('write:pages')
    },
    access: {
      /** Whether this reader holds `read:pages` at a path, as a folder is asked. */
      mayRead: (locale: string, path: string) =>
        mayOnPage(req, 'read:pages', { siteId, locale, path, tags: [] })
    },
    menus: {
      /** A menu as this reader sees it, untouched by any plugin. */
      read: (navId: string) =>
        WIKI.models.navigation.getNav(siteId, navId, readerMenuOptions(req)) as Promise<
          NavigationItem[]
        >,
      /** Where the entry owning each of some menus sits: `{ locale, path, isRoot }`, by menu id. */
      owners: async (navIds: string[]) =>
        new Map(
          [...(await WIKI.models.navigation.describeNavs(siteId, navIds))].map(([id, owner]) => [
            id,
            { locale: owner.locale, path: owner.path, isRoot: owner.isRoot }
          ])
        ),
      /** The menu a locale has of its own at a location, or null. Never creates one. */
      ownedAt: (locale: string, path: string) =>
        WIKI.models.navigation.ownedNavAt(siteId, locale, path)
    },
    tree: {
      /** One level of the Browse listing in a locale, as this reader may see it. */
      browse: (locale: string, path: string) => readableBrowseLevel(req, siteId, locale, path),
      /** The pages under a path in a locale, as this reader may see them. */
      listPages: (locale: string, query: ListedPagesQuery) =>
        readableListedPages(req, siteId, locale, query)
    }
  })
}

// ---------------------------------------------------------------------------------------------------
// Validators and observers
// ---------------------------------------------------------------------------------------------------

/** Ask the site's enabled plugins whether an action may go ahead: their refusal, or null. */
export function validateWithPlugins(
  req: FastifyRequest,
  siteId: string,
  name: PluginValidator,
  input: unknown
) {
  return runValidators(
    name,
    WIKI.models.plugins.activeFor(siteId),
    input,
    (entry) => pluginContext(req, siteId, null, entry),
    log
  )
}
