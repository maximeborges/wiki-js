import type { FastifyRequest } from 'fastify'

import { normalizePagePath } from '../helpers/common.ts'
import { resolveLink } from '../helpers/pageLinks.ts'
import {
  runResolvers,
  runValidators,
  type ActivePlugin,
  type PluginValidator
} from '../helpers/plugins.ts'
import type { NavigationItem, NavigationTargetPage } from '../models/navigation.ts'
import type { TreeOrderBy } from '../models/tree.ts'
import { mayKnowOfPage, mayOnPage, pagePermissionsFor, unpublishedFor } from './pages.ts'

/**
 * The request half of plugins: the context a handler is handed, the display-read rule, and the
 * re-reading of what a transformer answers. The rules themselves are in `helpers/plugins.ts`.
 */

/**
 * Whether a request is a DISPLAY read: the interface drawing something for a reader -- a page view,
 * the sidebar, the Browse menu -- which is the only kind of request transformers and queries run for.
 *
 * Said by the interface itself, with the `X-Wiki-Display: 1` header, rather than guessed from the
 * route: the same route answers an editor, an export, the MCP server and every other API caller,
 * and none of them may be handed anything a plugin changed. A caller sending the header gets exactly
 * what a reader with its permissions would see, and nothing more -- everything a transformer answers
 * is read again as that requester.
 */
export function isDisplayRead(req: FastifyRequest): boolean {
  return req.headers['x-wiki-display'] === '1'
}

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

/** Whether a locale is one the site offers, which every locale a plugin answers with must be. */
function isActiveLocale(siteId: string, locale: unknown): locale is string {
  return (
    typeof locale === 'string' &&
    (WIKI.sites[siteId]?.config?.locales?.active ?? []).includes(locale)
  )
}

// ---------------------------------------------------------------------------------------------------
// page:resolve
// ---------------------------------------------------------------------------------------------------

/**
 * A page asked for in a display read that the requester may see nothing at: which page a plugin says
 * to show instead, and what it says about it -- or null.
 *
 * The answer is a reference, `{ locale, path, data }`, which the caller reads exactly as it reads the
 * page asked for: through `loadPage`, the publishing rule and `read:pages`. A plugin pointing at a page
 * this requester may not see is answered as no plugin -- the same 404, the same bytes.
 */
export async function resolveMissingPage<P extends { path: string; locale: string }>(
  req: FastifyRequest,
  siteId: string,
  asked: { locale: string; path: string },
  loadPage: (locale: string, path: string) => Promise<P | null>,
  visible: (page: P) => boolean
): Promise<{ page: P; resolution: { plugin: string; locale: string; data: unknown } } | null> {
  const active = WIKI.models.plugins.activeFor(siteId)
  if (active.length < 1 || !isDisplayRead(req)) {
    return null
  }
  const found = await runResolvers<{ locale: string; path: string; data?: unknown }>(
    'page:resolve',
    active,
    { ...asked },
    (entry) => pluginContext(req, siteId, asked.locale, entry),
    log
  )
  if (!found || !isActiveLocale(siteId, found.value.locale)) {
    return null
  }
  const page = await loadPage(found.value.locale, normalizePagePath(found.value.path ?? ''))
  if (!page || !visible(page)) {
    return null
  }
  return {
    page,
    resolution: { plugin: found.by, locale: asked.locale, data: found.value.data ?? null }
  }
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
