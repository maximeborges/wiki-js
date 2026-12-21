# Plugins — format and API

**Status:** prototype, plugin API version 1.
**Implemented by:** [`backend/helpers/plugins.ts`](../../backend/helpers/plugins.ts) (rules),
[`backend/models/plugins.ts`](../../backend/models/plugins.ts) (loading, reload, events),
[`backend/api/plugins.ts`](../../backend/api/plugins.ts) (context, re-reading, routes) and
[`frontend/src/components/PluginMount.vue`](../../frontend/src/components/PluginMount.vue) (places).

A plugin is a feature that lives outside the core: a folder an operator puts on the server, enabled
per site, and loaded without a restart. It can adjust what a reader is shown, refuse an action, hear
that something happened, and draw custom elements at a few named places in the interface.

> **This document is the API.** A plugin and the core are two independent implementations of what is
> written here — a plugin is built in its own repository and imports nothing from the core. If an
> implementation disagrees with this document, **the implementation is wrong**, with the single
> exception that a rule found to be unsafe is tightened in code first and written down immediately
> after. See [Changing the API](#10-changing-the-api).

---

## 1. What it is for

- **Everything that can be the core's convention is.** Settings are declared as every module declares
  them and edited by the same form; observers are the webhook events, by the same names and payloads;
  elements are written as content blocks are and reach the app the way blocks do; a reload is the
  `reloadBlocks` mechanism with another name. What is new is kept to what had no precedent: the
  display-read marker, the reference vocabulary of transformers, queries, and the mount places.
- **A plugin can only narrow what a reader sees to what that reader may see.** Transformers return
  references; the core reads every one again as the requester. See [§6](#6-security-invariants).
- **A plugin that fails is a plugin that is off** — never a broken page, never a refused save.

---

## 2. Layout

`pluginsPath` in config.yml (default `/wiki/plugins`, where a container mounts it) holds one folder per
plugin. A folder with no `definition.yml` is not a plugin and is passed over.

```
<pluginsPath>/<key>/
  definition.yml        what it is — §3
  server.js             optional: its server half, ONE bundled ES module — §4
  client/<name>.js      optional: its custom elements, ES modules for the browser — §7
  client/*.js           whatever those import (chunks), served beside them
  locales/<code>.json   optional: its interface strings — §8
```

The folder is a build output. Its source — TypeScript with tests, built with rollup the way
`blocks/rollup.config.mjs` builds the content blocks — lives wherever its author keeps it.

---

## 3. `definition.yml`

```yaml
key: locale-fallback          # = the folder name: [a-z][a-z0-9-]{1,48}[a-z0-9]
title: Locale Fallback
description: …
author: …
version: 1.1.0                # the plugin's own version, shown in the admin area
apiVersion: 1                 # the version of THIS document the plugin is written against
props:                        # settings: exactly a module's `props` (parseModuleProps)
  fallbackInNavigation:
    type: Boolean             # String | Number | Boolean; enum, enumDisplay, multiline,
    title: …                  # sensitive, readOnly, if, icon, order, default, hint —
    hint: …                   # the same keys, meaning and admin form as authentication,
    default: false            # storage, comments and analytics modules
    order: 1
events: [page:create]         # webhook events its observers subscribe to (HOOK_EVENTS)
elements:                     # custom elements, by place — §7
  page:aboveArticle: { tag: locale-fallback-notice, module: notice.js }
  nav:itemDecoration: { tag: locale-fallback-badge, module: badge.js }
```

- A tag must start with `<key>-`, so that two plugins cannot collide; a module is a path inside
  `client/`, ending in `.js`, without `..`.
- An `apiVersion` the core does not support is not an error: the plugin is **listed** in Admin →
  Plugins with the reason, and cannot be enabled. Anything else wrong is listed as invalid.

---

## 4. Server half

`server.js` is imported by the core as an ES module. **It must be one file**: on a reload it is
imported again under its URL plus `?h=<hash of its bytes>`, which is what gets past Node's module
cache — a tree of relative imports would keep its old members. It may export:

```ts
export const transformers = { 'page:resolve'?, 'navigation:items'?, 'tree:browse'?, 'tree:pages'? }
export const validators   = { 'page:create'?, 'page:edit'? }
export const events       = { '<HOOK_EVENTS name>'?: … }   // called only if listed in `events:`
export const queries      = { '<name>'?: … }
```

Every handler is `(input, ctx) => value | Promise<value>`, runs with a **2 s timeout**, and one that
throws or times out is logged and treated as if that plugin were not enabled.

### 4.1 Naming

Hook names are `resource:action`, the style of the webhook events (`page:create`) — and places use
the same style (`page:aboveArticle`). Settings keys and element props are camelCase, as everywhere in
site config.

### 4.2 Transformers — display reads only

Run in the site's plugin order, each handed the previous one's result, **only for a display read**
(§5). The order only matters where two plugins have the same hook: the transformers of both run, the
one above first, and for `page:resolve` the first answer wins. Validators and observers run in the
same order. They return references; §6 says what the core does with them.

| Hook | Input | Returns |
| ---- | ----- | ------- |
| `page:resolve` | `{ locale, path }` — a page view at a path where the requester can see nothing | `{ locale, path, data? }` (another page to show), or `null`. First non-null wins. |
| `navigation:items` | `{ navId, owner: { locale, path, isRoot }, items }` — a menu read for the sidebar, never `full` | `MenuItemRef[]`, or `undefined` for unchanged |
| `tree:browse` | `{ locale, path, level }` — one level of the Browse listing; `level` null where the locale has none | `[{ path, from: [locale…], decoration? }]` |
| `tree:pages` | `{ locale, query, pages }` — the In This Folder listing | `[{ path, from: locale, decoration? }]`, cut to `query.limit` |

```ts
interface MenuItemRef {
  ref: { navId?: string; itemId: string } // an item of the menu handed in, or of another menu
  target?: { locale: string; path: string } // the same page, at another active locale's address
  labelFrom?: { locale: string; path: string } // the label of the same page in another locale
  targetNavId?: string // the menu another locale has at the same location
  children?: MenuItemRef[] // a group's children, by their own ids
  decoration?: object // handed to this plugin's nav:itemDecoration element
}
```

A page answered by `page:resolve` reaches the page view with `pluginResolution: { plugin, locale,
data }` (`locale` being the one asked for). A decoration reaches the interface as `decorations:
[{ plugin, data }]` on the item, row or listed page.

### 4.3 Validators

`page:create` and `page:edit`, called before the action with the payload the webhook of the same name
is sent after it (`{ id?, path, locale, siteId, authorId, metadata: { title, description, editor? } }`,
as the page would stand). A non-empty string refuses the action with that message (400); anything
else lets it through, a failing validator included. Each gets its own copy of the payload.

### 4.4 Observers

Subscribed by listing the events under `events:` — the same names a webhook picks from
(`HOOK_EVENTS` in `models/hooks.ts`) — and called from `hooks.emit` with the same payload a webhook is
sent (metadata and content included). In process, never awaited by the action, each on its own copy;
answers ignored. Only the plugins of the event's site (`siteId`), or, for an event naming none, every
plugin enabled on some site, once.

### 4.5 Queries

`GET /_api/sites/:siteId/plugins/:key/queries/:name?…` runs `queries[name](query, ctx)` for the
plugin's own element: a display read only, a site that runs the plugin only, the query string handed
over as it is, `{ result }` back (502 where the handler failed). Read-only by contract.

### 4.6 Context

Transformers, validators and queries get a context bound to the requester; every helper answers only
what that requester may be told of:

```ts
{
  plugin: { key, config },            // its settings, over its defaults
  site: { id, primaryLocale, activeLocales, navigation: { addPagesPlacement } },
  readerLocale,                       // the locale the reader is browsing in, or null
  log: { info, warn },
  urlFor(locale, path), linkedPage(href, locale),
  pages: { findMany(locale, paths), mayWrite(locale, path) },
  access: { mayRead(locale, path) },
  menus: { read(navId), display(navId), owners(navIds), ownedAt(locale, path) },
  tree: { browse(locale, path), listPages(locale, query) }
}
```

`menus.read` is a menu untouched by any plugin; `menus.display` is what the sidebar gets, every
plugin's `navigation:items` applied. Nothing creates or writes. Observers get `{ plugin, site, log }`.

**In process this is a contract, not a sandbox.** A plugin is code the operator put on the server,
and is trusted as such: what the context guarantees is that a plugin keeping to it cannot show a
reader something the reader may not see.

---

## 5. Display reads

A request is a display read when it carries **`X-Wiki-Display: 1`** (the style of the core's
`X-Wiki-Maintenance`). The page view, the sidebar, the Browse menu and the folder listings send it,
and so does a plugin's element reading what those read. Nothing else does — an editor, the navigation
editor (`full=true` is never transformed), an export, the MCP server, an integration — so every other
caller gets exactly what it got before plugins existed.

---

## 6. Security invariants

1. **References, never content.** A transformer cannot hand the core a title, a link or a row of its
   own making: only references to pages, menu items and listing rows that exist.
2. **Read again as the requester.** The page named by `page:resolve` is read with the page view's own
   rules (`read:pages`, the publishing rule, the password); a borrowed menu item's page must be one the
   requester may be told of, a borrowed folder one they may read; a listing row is taken from a listing
   the core read as the requester. Whatever fails is dropped — **so a hidden page is answered exactly
   as a missing one**, the same status and the same bytes.
3. **Changes stay "the same thing, elsewhere".** `target` and `labelFrom` keep the page's path and only
   change the locale (an active one); `targetNavId` must be a menu at the same location.
4. **`page:resolve` is only asked where nothing visible is there**, and never where `read:pages` is
   refused at the path itself (that stays a 403).
5. **Settings are the server's.** The bootstrap sends a plugin's elements and strings, never its
   settings; sensitive props read back masked, and the mask posted back means unchanged.

---

## 7. Interface elements

Written **as content blocks are** (`blocks/CLAUDE.md`): a Lit element with a shadow root, styled off
`:host` and the site's CSS variables (`var(--q-primary)`), dark mode through a `dark` attribute kept by
a `DarkMode` controller (a copy of `blocks/shared/theme.js` — never `:host-context()`), and reaching
the app through the globals a block uses: `WIKI_STATE` (the page, site and user stores), `WIKI_ROUTER`
and `API_CLIENT`. The app's reset (Tailwind's preflight) does not reach into a shadow root, and outranks
`:host` rules on the host: draw boxes inside, and set `box-sizing: border-box` there.

The core imports an element's module from `/_plugins/<key>/<module>?h=<hash>` the first time its place
is drawn, and sets the place's props on it as properties:

| Place | Where | Props |
| ----- | ----- | ----- |
| `page:aboveArticle` | first in the article (`.page-measure`); at the top of the column for a base or a locked page | `pageId`, `resolution` (`pluginResolution`) |
| `nav:itemDecoration` | after a navigation entry's label — sidebar, Browse menu, folder listings | the keys of the decoration's `data` |
| `sidebar:body` | in place of the sidebar's menu | `navigationId`, `routePath` |

The place spaces its elements; **an element with nothing to show sets `hidden`** on itself. A
`sidebar:body` element draws other plugins' decorations with
`WIKI_STATE.site.pluginElement(plugin, 'nav:itemDecoration')` (the tag, once loaded). Actions go
through the app: `WIKI_ROUTER.push(path)`; `WIKI_STATE.page.pageDuplicateInto({ pageId, locale, path,
title })` opens the editor on a copy of a page in a locale, joined to its translations where the reader
may edit it. Requests a reader's display would make carry `X-Wiki-Display: 1`.

---

## 8. Strings

`locales/<code>.json`: one flat object of strings per locale — the shape of the core's
`backend/locales/<code>.json` — `{name}` placeholders. An element words itself with
`WIKI_STATE.site.pluginString(key, name, vars)`: the interface locale, then its language, then `en`,
then the name. The settings' `title`/`hint` are English in `definition.yml`, as every module's are.

---

## 9. Lifecycle

- **Enable and order.** Admin → Plugins (`manage:sites`): per site, enabled or not, the settings, and
  the order — the cards are dragged into it, as Admin → Login orders its providers, and each plugin's
  position is saved as `order` (0 first; ties by key). All kept under `plugins.<key>` in the site's
  config. No per-plugin migration: defaults come from the props.
- **Reload.** Admin → Plugins → Reload, or `POST /_api/plugins/reload` (`manage:system`): the plugins
  directory is read again on this instance and, through the `reloadPlugins` event (registered with the
  events replayed on reconnect, handled in `core/maintenance.ts`, exactly as `reloadBlocks`), on every
  other. The new set is loaded completely and swapped in at once; **a plugin that was running and fails
  to load again keeps running as it was**, with the error on `reloadError`. Server handlers change at
  once. Elements change on the next full page load — a document cannot redefine a custom element — and
  their URLs carry a hash of their bytes, so no browser keeps an old one. No file watcher.
- **Remove.** Delete the folder and reload. Its settings stay in site config, unused.

---

## 10. Changing the API

`apiVersion` is the version of this document. A change a version-1 plugin keeps working with (a new
hook, place, context helper or optional field) keeps the version and is written here. A change that
would break one — a renamed hook, a changed shape, a context helper removed — raises it; the core then
lists version-1 plugins as unsupported until it supports both. A plugin keeps its rules in pure
functions and its use of this API in thin glue, so that a new version is an adapter, not a rewrite.

---

## 11. Known gaps

- No packaged format and no upload: the folder is the distribution. A `.wkplugin` would follow
  [`.wkblock`](./wkblock.md) if wanted.
- No sandbox (§4.6).
- No hook for the crawler's document (`helpers/appShell.ts`): a page a plugin resolves is a page view
  only, and a crawler still gets 404 there.
- A `sidebar:body` element draws the sidebar's rows itself and has to follow the core's sidebar look by
  hand; a shared row stylesheet would remove that duplication.
