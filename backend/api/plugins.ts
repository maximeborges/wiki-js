import type { FastifyInstance, FastifyRequest } from 'fastify'

import { audit } from '../helpers/audit.ts'
import { isSensitiveMask, maskSensitiveProps, normalizePagePath } from '../helpers/common.ts'
import { resolveLink } from '../helpers/pageLinks.ts'
import {
  coercePluginConfig,
  runHandler,
  runResolvers,
  runValidators,
  type ActivePlugin,
  type PluginValidator
} from '../helpers/plugins.ts'
import type { NavigationItem, NavigationTargetPage } from '../models/navigation.ts'
import type { TreeOrderBy } from '../models/tree.ts'
import { mayKnowOfPage, mayOnPage, pagePermissionsFor, unpublishedFor } from './pages.ts'

/**
 * The request half of plugins: the context a handler is handed, the display-read rule, the
 * re-reading of what a transformer answers, and the routes -- the admin area's list and settings, and
 * a plugin's own read-only queries. The rules themselves are in `helpers/plugins.ts`.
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
      /**
       * A menu as this reader is SHOWN it: every enabled plugin's `navigation:items` transformer
       * applied, as the sidebar gets it -- for a plugin drawing the sidebar itself, which has to walk
       * what the reader sees.
       */
      display: async (navId: string) =>
        transformMenu(
          req,
          siteId,
          navId,
          readerLocale,
          (await WIKI.models.navigation.getNav(
            siteId,
            navId,
            readerMenuOptions(req)
          )) as NavigationItem[]
        ),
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
// navigation.items
// ---------------------------------------------------------------------------------------------------

/**
 * One item of what a `navigation:items` transformer answers: a reference to a menu item the reader
 * can already read -- in the menu it was handed (`navId` left out), or in another menu -- with what
 * may be changed about it. Never an item of its own making.
 */
export interface MenuItemRef {
  ref: { navId?: string; itemId: string }
  /** Lead to the same page at another locale's address: same path, an active locale. */
  target?: { locale: string; path: string }
  /** Take the label from the page at the same path in another locale, where the reader may see it. */
  labelFrom?: { locale: string; path: string }
  /** Open the menu another locale has at the same location instead. */
  targetNavId?: string
  /** A group's children, as references to its own children. Left out, they are kept as they are. */
  children?: MenuItemRef[]
  /** Handed to the plugin's `nav:itemDecoration` element for this item. */
  decoration?: unknown
}

type DecoratedItem = NavigationItem & {
  targetPage?: string
  decorations?: Array<{ plugin: string; data: unknown }>
}

/**
 * A menu as a reader is shown it, after every enabled plugin's `navigation:items` transformer --
 * only for a display read, and never for an editor's `full` read, which the caller does not ask this
 * for. Each plugin is handed the menu as the previous one left it, and what it answers is turned back
 * into items by the core (`materializeMenu`), which drops whatever the reader may not see.
 */
export async function transformMenu(
  req: FastifyRequest,
  siteId: string,
  navId: string,
  readerLocale: string | null,
  items: DecoratedItem[]
): Promise<DecoratedItem[]> {
  const active = WIKI.models.plugins
    .activeFor(siteId)
    .filter((entry) => entry.plugin.module?.transformers?.['navigation:items'])
  if (active.length < 1 || !isDisplayRead(req)) {
    return items
  }
  const owner = (await WIKI.models.navigation.describeNavs(siteId, [navId])).get(navId)
  let value = items
  for (const entry of active) {
    const out = await runHandler(
      entry.plugin.key,
      'navigation:items',
      () =>
        entry.plugin.module!.transformers!['navigation:items']!(
          {
            navId,
            owner: owner ? { locale: owner.locale, path: owner.path, isRoot: owner.isRoot } : null,
            items: structuredClone(value)
          },
          pluginContext(req, siteId, readerLocale, entry)
        ),
      log
    )
    if (Array.isArray(out)) {
      value = await materializeMenu(
        req,
        siteId,
        navId,
        value,
        out as MenuItemRef[],
        entry.plugin.key
      )
    }
  }
  return value
}

/**
 * What a `navigation:items` transformer answered, as items: every reference read again, as this
 * reader, from the menu it names; and every item borrowed from another menu held to the page rules,
 * so that a page the reader may not see -- missing, unreadable or unpublished alike -- is simply not
 * there. The changes a reference may ask for are each checked to keep pointing at the same thing:
 * the same page at another locale's address, the same location's menu in another locale.
 */
export async function materializeMenu(
  req: FastifyRequest,
  siteId: string,
  navId: string,
  current: DecoratedItem[],
  refs: MenuItemRef[],
  pluginKey: string
): Promise<DecoratedItem[]> {
  const options = readerMenuOptions(req)
  const flat = (items: DecoratedItem[]) =>
    new Map(items.flatMap((item) => [item, ...(item.children ?? [])]).map((it) => [it.id, it]))
  const menus = new Map<string, Map<string, DecoratedItem>>([[navId, flat(current)]])
  const wanted = new Set<string>()
  const collect = (list: MenuItemRef[]) => {
    for (const entry of list ?? []) {
      if (entry?.ref?.navId && !menus.has(entry.ref.navId)) {
        wanted.add(entry.ref.navId)
      }
      collect(entry?.children ?? [])
    }
  }
  collect(refs)
  for (const id of wanted) {
    menus.set(
      id,
      flat((await WIKI.models.navigation.getNav(siteId, id, options)) as DecoratedItem[])
    )
  }
  const owners = await WIKI.models.navigation.describeNavs(siteId, [...wanted, navId])
  // -> The locale a menu's relative links are written in
  const localeOf = (id: string) => owners.get(id)?.locale ?? WIKI.models.pages.defaultLocale(siteId)
  const targetOwners = new Map<string, { locale: string | null; path: string | null }>()
  const ownerOfTarget = async (id: string) => {
    if (!targetOwners.has(id)) {
      const found = (await WIKI.models.navigation.describeNavs(siteId, [id])).get(id)
      targetOwners.set(id, { locale: found?.locale ?? null, path: found?.path ?? null })
    }
    return targetOwners.get(id)!
  }
  const knowable = async (locale: string, path: string) => {
    const page = (await WIKI.models.plugins.pagesAt(siteId, locale, [path])).get(path)
    return page && mayKnowOfPage(req, { siteId, locale, ...page }) ? page : null
  }

  const materialize = async (entry: MenuItemRef): Promise<DecoratedItem | null> => {
    const fromNav = entry?.ref?.navId ?? navId
    const source = menus.get(fromNav)?.get(entry?.ref?.itemId)
    if (!source) {
      return null
    }
    const item: DecoratedItem = { ...source }
    const borrowed = fromNav !== navId
    // -> What the item leads to, as the page rules are asked about it
    const linked =
      item.type === 'link' && item.target
        ? resolveLink(item.target, { siteId, locale: localeOf(fromNav), path: '' })
        : null
    const page =
      linked?.kind === 'page' && linked.targetLocale
        ? { locale: linked.targetLocale, path: linked.targetPath || 'home' }
        : null
    if (borrowed) {
      if (page && !(await knowable(page.locale, page.path))) {
        return null
      }
      if (item.type === 'menu') {
        const target = await ownerOfTarget(item.targetNavId ?? '')
        if (
          target.path === null ||
          !target.locale ||
          (target.path !== '' &&
            !mayOnPage(req, 'read:pages', {
              siteId,
              locale: target.locale,
              path: target.path,
              tags: []
            }))
        ) {
          return null
        }
      }
    }
    if (entry.target && page && isActiveLocale(siteId, entry.target.locale)) {
      if (normalizePagePath(entry.target.path ?? '') === page.path) {
        item.target = WIKI.models.pages.urlFor(siteId, entry.target.locale, page.path)
      }
    }
    if (entry.labelFrom && page && isActiveLocale(siteId, entry.labelFrom.locale)) {
      if (normalizePagePath(entry.labelFrom.path ?? '') === page.path) {
        const named = await knowable(entry.labelFrom.locale, page.path)
        if (named) {
          item.label = named.title
        }
      }
    }
    if (entry.targetNavId && item.type === 'menu' && item.targetNavId) {
      const [from, to] = await Promise.all([
        ownerOfTarget(item.targetNavId),
        ownerOfTarget(entry.targetNavId)
      ])
      if (to.path !== null && to.path === from.path && isActiveLocale(siteId, to.locale)) {
        item.targetNavId = entry.targetNavId
      }
    }
    if (Array.isArray(entry.children) && item.children) {
      const kids: DecoratedItem[] = []
      for (const child of entry.children) {
        const kid = await materialize({ ...child, ref: { navId: fromNav, ...child.ref } })
        if (kid) {
          kids.push(kid)
        }
      }
      item.children = kids
    }
    if (entry.decoration !== undefined) {
      item.decorations = [
        ...(item.decorations ?? []),
        { plugin: pluginKey, data: structuredClone(entry.decoration) }
      ]
    }
    return item
  }

  const out: DecoratedItem[] = []
  for (const entry of refs) {
    const item = await materialize(entry)
    if (item) {
      out.push(item)
    }
  }
  return out
}

// ---------------------------------------------------------------------------------------------------
// tree.browse.items and tree.pages.items
// ---------------------------------------------------------------------------------------------------

/** One row of what a `tree:browse` transformer answers: a row taken from listings the core reads. */
export interface BrowseRowRef {
  /** The row's path, the same in every locale it is taken from. */
  path: string
  /** The locales whose listing of the same folder the row is taken from, first one naming it. */
  from: string[]
  decoration?: unknown
}

type BrowseLevel = NonNullable<Awaited<ReturnType<typeof readableBrowseLevel>>>
type BrowseItem = BrowseLevel['items'][number] & {
  decorations?: Array<{ plugin: string; data: unknown }>
}

/**
 * One level of the Browse listing as a reader is shown it, after every enabled plugin's
 * `tree:browse` transformer. A plugin answers which rows, from the listings of which locales;
 * every row is taken from a listing the core read as this requester, so nothing hidden can appear.
 * Null -- the caller's 404 -- where there is no level either way.
 */
export async function transformBrowse(
  req: FastifyRequest,
  siteId: string,
  locale: string,
  path: string | undefined,
  native: BrowseLevel | null
): Promise<BrowseLevel | null> {
  const active = WIKI.models.plugins
    .activeFor(siteId)
    .filter((entry) => entry.plugin.module?.transformers?.['tree:browse'])
  if (active.length < 1 || !isDisplayRead(req)) {
    return native
  }
  const levels = new Map<string, BrowseLevel | null>([[locale, native]])
  const levelOf = async (inLocale: string) => {
    if (!levels.has(inLocale)) {
      levels.set(inLocale, await readableBrowseLevel(req, siteId, inLocale, path))
    }
    return levels.get(inLocale) ?? null
  }
  let value = native
  for (const entry of active) {
    const out = await runHandler(
      entry.plugin.key,
      'tree:browse',
      () =>
        entry.plugin.module!.transformers!['tree:browse']!(
          { locale, path: normalizePagePath(path ?? ''), level: structuredClone(value) },
          pluginContext(req, siteId, locale, entry)
        ),
      log
    )
    if (!Array.isArray(out)) {
      continue
    }
    const items: BrowseItem[] = []
    let title = value?.title ?? ''
    let truncated = value?.truncated ?? false
    let found = Boolean(value)
    for (const row of out as BrowseRowRef[]) {
      let merged = null as BrowseItem | null
      for (const from of row?.from ?? []) {
        if (!isActiveLocale(siteId, from)) {
          continue
        }
        const level = from === locale ? value : await levelOf(from)
        if (!level) {
          continue
        }
        found = true
        title ||= level.title
        truncated ||= level.truncated
        const hit = level.items.find((item) => item.path === row.path) as BrowseItem | undefined
        if (!hit) {
          continue
        }
        const prev: BrowseItem | null = merged
        merged = prev
          ? { ...prev, isPage: prev.isPage || hit.isPage, isFolder: prev.isFolder || hit.isFolder }
          : { ...hit }
      }
      if (merged) {
        if (row.decoration !== undefined) {
          merged.decorations = [
            ...(merged.decorations ?? []),
            { plugin: entry.plugin.key, data: structuredClone(row.decoration) }
          ]
        }
        items.push(merged)
      }
    }
    value = found
      ? { path: value?.path ?? normalizePagePath(path ?? ''), title, truncated, items }
      : null
  }
  return value
}

/** One page of what a `tree:pages` transformer answers: a page from a locale's listing. */
export interface ListedPageRef {
  path: string
  from: string
  decoration?: unknown
}

/**
 * A listing of the pages under a path as a reader is shown it, after every enabled plugin's
 * `tree:pages` transformer. Each page is taken from the listing of its locale, read by the core
 * as this requester with the same query, and the result is cut to the query's limit.
 */
export async function transformListedPages<P extends { path: string }>(
  req: FastifyRequest,
  siteId: string,
  locale: string,
  query: ListedPagesQuery,
  native: P[]
): Promise<Array<P & { decorations?: Array<{ plugin: string; data: unknown }> }>> {
  const active = WIKI.models.plugins
    .activeFor(siteId)
    .filter((entry) => entry.plugin.module?.transformers?.['tree:pages'])
  if (active.length < 1 || !isDisplayRead(req)) {
    return native
  }
  const listings = new Map<string, P[]>()
  const listingOf = async (inLocale: string) => {
    if (!listings.has(inLocale)) {
      listings.set(inLocale, (await readableListedPages(req, siteId, inLocale, query)) as any)
    }
    return listings.get(inLocale)!
  }
  let value: Array<P & { decorations?: Array<{ plugin: string; data: unknown }> }> = native
  for (const entry of active) {
    const out = await runHandler(
      entry.plugin.key,
      'tree:pages',
      () =>
        entry.plugin.module!.transformers!['tree:pages']!(
          { locale, query: structuredClone(query), pages: structuredClone(value) },
          pluginContext(req, siteId, locale, entry)
        ),
      log
    )
    if (!Array.isArray(out)) {
      continue
    }
    const next: typeof value = []
    for (const row of out as ListedPageRef[]) {
      if (!isActiveLocale(siteId, row?.from)) {
        continue
      }
      const source = row.from === locale ? value : await listingOf(row.from)
      const hit = source.find((page) => page.path === row.path)
      if (hit) {
        next.push(
          row.decoration === undefined
            ? hit
            : {
                ...hit,
                decorations: [
                  ...((hit as { decorations?: Array<{ plugin: string; data: unknown }> })
                    .decorations ?? []),
                  { plugin: entry.plugin.key, data: structuredClone(row.decoration) }
                ]
              }
        )
      }
    }
    value = next.slice(0, query.limit ?? 10)
  }
  return value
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

// ---------------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------------

const siteParams = {
  type: 'object',
  properties: { siteId: { type: 'string', format: 'uuid' } },
  required: ['siteId']
}

async function routes(app: FastifyInstance) {
  /**
   * LIST PLUGINS
   */
  app.get<{ Params: { siteId: string } }>(
    '/sites/:siteId/plugins',
    {
      config: {
        permissions: ['manage:sites']
      },
      schema: {
        summary: 'List plugins',
        description:
          "Every plugin found in the plugins directory at startup, loaded or not -- one written for another plugin API version, or whose definition is wrong, is listed with the reason -- with this site's settings for it. Sensitive settings read back masked.",
        tags: ['Plugins'],
        params: siteParams,
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                title: { type: 'string' },
                description: { type: 'string' },
                author: { type: 'string' },
                version: { type: 'string' },
                apiVersion: { type: ['number', 'null'] },
                status: { type: 'string', enum: ['loaded', 'unsupported', 'invalid'] },
                reason: { type: 'string' },
                elements: { type: 'array', items: { type: 'string' } },
                transformers: { type: 'array', items: { type: 'string' } },
                validators: { type: 'array', items: { type: 'string' } },
                events: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'The webhook events its observers subscribe to.'
                },
                queries: { type: 'array', items: { type: 'string' } },
                reloadError: {
                  type: ['string', 'null'],
                  description:
                    'Why the last reload could not load it, where the previous version was kept running.'
                },
                props: { type: 'object', additionalProperties: true },
                isEnabled: { type: 'boolean' },
                order: { type: 'integer' },
                config: { type: 'object', additionalProperties: true }
              }
            }
          }
        }
      }
    },
    async (req, reply) => {
      if (!WIKI.sites[req.params.siteId]) {
        return reply.notFound('This site does not exist.')
      }
      const settings = WIKI.models.plugins.settingsFor(req.params.siteId)
      return WIKI.models.plugins.list().map((plugin) => {
        const props = WIKI.models.plugins.propsOf(plugin.key)
        const own = settings[plugin.key] ?? {}
        const mod = plugin.module ?? {}
        return {
          key: plugin.key,
          title: plugin.definition?.title ?? plugin.key,
          description: plugin.definition?.description ?? '',
          author: plugin.definition?.author ?? '',
          version: plugin.definition?.version ?? '',
          apiVersion: plugin.definition?.apiVersion ?? null,
          status: plugin.status,
          reason: plugin.reason,
          elements: Object.keys(plugin.definition?.elements ?? {}),
          transformers: Object.keys(mod.transformers ?? {}),
          validators: Object.keys(mod.validators ?? {}),
          events: plugin.definition?.events ?? [],
          queries: Object.keys(mod.queries ?? {}),
          reloadError: plugin.reloadError,
          props,
          isEnabled: plugin.status === 'loaded' && own.isEnabled === true,
          order: own.order ?? 0,
          config: maskSensitiveProps(props, {
            ...WIKI.models.plugins.defaultsOf(plugin.key),
            ...own.config
          })
        }
      })
    }
  )

  /**
   * RELOAD PLUGINS
   */
  app.post(
    '/plugins/reload',
    {
      config: {
        permissions: ['manage:system']
      },
      schema: {
        summary: 'Reload plugins',
        description:
          "Reads the plugins directory again without a restart, on this instance and -- through the `reloadPlugins` event -- on every other, as installing a content block does. The new set is loaded completely, then swapped in at once; a plugin that was running and fails to load again keeps running as it was, with the error in `reloadError`. Server handlers change at once; a plugin's interface elements on the next full page load, since a browser cannot redefine a custom element it already has. `manage:system`, since what runs is code from the server's disk.",
        tags: ['Plugins'],
        response: {
          200: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              plugins: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    key: { type: 'string' },
                    status: { type: 'string' },
                    reason: { type: 'string' },
                    reloadError: { type: ['string', 'null'] }
                  }
                }
              }
            }
          }
        }
      }
    },
    async (req) => {
      const plugins = await WIKI.models.plugins.reload()
      await audit(req, 'admin', 'reloadPlugins', {
        plugins: plugins.map(({ key, status, reloadError }) => ({ key, status, reloadError }))
      })
      return {
        ok: true,
        plugins: plugins.map(({ key, status, reason, reloadError }) => ({
          key,
          status,
          reason,
          reloadError
        }))
      }
    }
  )

  /**
   * UPDATE A PLUGIN'S SETTINGS ON A SITE
   */
  app.put<{
    Params: { siteId: string; key: string }
    Body: { isEnabled?: boolean; order?: number; config?: Record<string, unknown> }
  }>(
    '/sites/:siteId/plugins/:key',
    {
      config: {
        permissions: ['manage:sites']
      },
      schema: {
        summary: "Update a plugin's settings on a site",
        description:
          "Turns a loaded plugin on or off for this site, sets the order it runs in among the site's plugins (lowest first), and saves its settings -- only the props its definition declares, each held to its type. A sensitive setting posted back as the mask keeps its stored value.",
        tags: ['Plugins'],
        params: {
          type: 'object',
          properties: {
            siteId: { type: 'string', format: 'uuid' },
            key: { type: 'string', maxLength: 50 }
          },
          required: ['siteId', 'key']
        },
        body: {
          type: 'object',
          properties: {
            isEnabled: { type: 'boolean' },
            order: { type: 'integer', minimum: 0, maximum: 1000 },
            config: { type: 'object', additionalProperties: true }
          }
        },
        response: {
          200: {
            type: 'object',
            properties: { ok: { type: 'boolean' }, message: { type: 'string' } }
          }
        }
      }
    },
    async (req, reply) => {
      const { siteId, key } = req.params
      const plugin = WIKI.models.plugins.get(key)
      if (!WIKI.sites[siteId] || !plugin) {
        return reply.notFound('This plugin does not exist.')
      }
      if (plugin.status !== 'loaded' && req.body.isEnabled) {
        return reply.badRequest(`This plugin cannot be enabled: ${plugin.reason}`)
      }
      const props = WIKI.models.plugins.propsOf(key)
      const stored = WIKI.models.plugins.settingsFor(siteId)[key] ?? {}
      const posted = { ...req.body.config }
      // -> The mask is "unchanged", as for every module's sensitive props
      for (const [name, prop] of Object.entries(props)) {
        if (isSensitiveMask(prop, posted[name])) {
          posted[name] = stored.config?.[name] ?? ''
        }
      }
      const next = {
        isEnabled: req.body.isEnabled ?? stored.isEnabled ?? false,
        order: req.body.order ?? stored.order ?? 0,
        config: req.body.config
          ? { ...stored.config, ...coercePluginConfig(props, posted) }
          : (stored.config ?? {})
      }
      await WIKI.models.sites.updateSite(siteId, { config: { plugins: { [key]: next } } })
      await audit(req, 'admin', 'updatePlugin', { siteId, key, isEnabled: next.isEnabled })
      return { ok: true, message: 'Plugin settings saved.' }
    }
  )

  /**
   * RUN A PLUGIN QUERY
   */
  app.get<{
    Params: { siteId: string; key: string; name: string }
    Querystring: Record<string, string>
  }>(
    '/sites/:siteId/plugins/:key/queries/:name',
    {
      config: {
        scope: 'pages:read'
      },
      schema: {
        summary: 'Run a plugin query',
        description:
          "A read-only question a plugin's own interface element asks its server half -- with the context every handler gets, bound to the requester, and only for a display read (`X-Wiki-Display: 1`). The query string is handed to the query as it is. 404 for a plugin, or a query, the site does not run; 502 where the query failed or timed out.",
        tags: ['Plugins'],
        params: {
          type: 'object',
          properties: {
            siteId: { type: 'string', format: 'uuid' },
            key: { type: 'string', maxLength: 50 },
            name: { type: 'string', maxLength: 50 }
          },
          required: ['siteId', 'key', 'name']
        },
        querystring: { type: 'object', additionalProperties: { type: 'string' } },
        response: {
          200: {
            type: 'object',
            properties: { result: {} },
            additionalProperties: false
          }
        }
      }
    },
    async (req, reply) => {
      const { siteId, key, name } = req.params
      const entry = WIKI.models.plugins.activeFor(siteId).find((it) => it.plugin.key === key)
      const query = entry?.plugin.module?.queries?.[name]
      if (!entry || !query || !isDisplayRead(req)) {
        return reply.notFound('This plugin query does not exist.')
      }
      const locale = isActiveLocale(siteId, req.query.locale) ? req.query.locale : null
      const result = await runHandler(
        key,
        `query:${name}`,
        () => query({ ...req.query }, pluginContext(req, siteId, locale, entry)),
        log
      )
      if (result === undefined) {
        return reply.code(502).send({
          ok: false,
          error: 'pluginQueryFailed',
          statusCode: 502,
          message: 'The plugin query failed.'
        })
      }
      return { result }
    }
  )
}

export default routes
