---
paths:
  - "backend/helpers/plugins.ts"
  - "backend/models/plugins.ts"
  - "backend/api/plugins.ts"
  - "backend/controllers/plugins.ts"
  - "frontend/src/helpers/plugins.js"
  - "frontend/src/components/PluginMount.vue"
  - "frontend/src/components/NavItemLabel.vue"
  - "frontend/src/pages/AdminPlugins.vue"
  - "backend/core/maintenance.ts"
  - "backend/models/hooks.ts"
  - "dev/specs/plugins.md"
---

# Plugins

Features that live outside the core, loaded from `pluginsPath` (config.yml, `/wiki/plugins` by
default). **[`dev/specs/plugins.md`](../../dev/specs/plugins.md) is the contract** — read it first;
what follows is what is easy to get wrong when touching the core around it.

- **Reuse the core's conventions before inventing one.** Settings are module `props`
  (`parseModuleProps`, the admin form of the other module screens); observers are the webhook events
  (`hooks.emit` calls `plugins.notify`); a reload is `reloadBlocks`' mechanism (`reloadPlugins`,
  registered with the replayed events in `core/db.ts`, handled in `core/maintenance.ts`); elements are
  written as content blocks are and reach the app through `WIKI_STATE`, `WIKI_ROUTER`, `API_CLIENT`.
  A new hook, place or context helper is added to the spec in the same change.
- **Transformers run for display reads only** -- `X-Wiki-Display: 1` (`DISPLAY_READ` in
  `frontend/src/helpers/plugins.js`) -- and never for a `full` menu read. A new request that draws
  something for a reader sends the header; one that edits, exports or answers an integration must not.
- **Transformers return references, and the core reads them again as the requester**
  (`resolveMissingPage`, `materializeMenu`, `transformBrowse`, `transformListedPages` in
  `backend/api/plugins.ts`). Never accept content a plugin made up; extend the reference vocabulary
  instead, keeping every change it allows "the same thing, elsewhere".
- **A failing plugin is an absent plugin** (`runHandler`), and a reload never takes a running plugin
  away (`keepOnFailure`). The set is replaced whole, never edited in place.
- **The context is the whole server API**, bound to the requester and never `WIKI`, a model or the
  request. In process this is a contract, not a sandbox.
- **Places**: `page:aboveArticle` (Index.vue), `nav:itemDecoration` (`NavItemLabel.vue`, the Browse
  menu, the folder listing), `sidebar:body` (NavSidebar.vue). `PluginMount.vue` sets the place's props
  on the element; the place spaces it (`elementClass`); an element with nothing to show sets `hidden`.
