/**
 * The interface half of plugins: loading a plugin's custom elements. See `dev/specs/plugins.md` for
 * the contract, and `helpers/plugins.ts` in the backend for the rest.
 *
 * A plugin's elements are written the way content blocks are: Lit components with a shadow root,
 * themed through the site's CSS variables and the `dark` attribute, reaching the app through the same
 * globals a block does -- `WIKI_STATE` (the page, site and user stores), `WIKI_ROUTER` and
 * `API_CLIENT`. The core imports an element's module the first time a place it is declared for is
 * drawn (`PluginMount.vue`), and hands it that place's props as properties.
 */

/**
 * What marks a request as a DISPLAY read: the interface drawing something for a reader. Only such a
 * request runs the site's plugins' transformers (see `isDisplayRead` in the backend's
 * `api/plugins.ts`), so it is sent by the page view, the sidebar and the listings beside it -- and by
 * a plugin's own element reading what the sidebar reads -- and by nothing else.
 */
export const DISPLAY_READ = { 'x-wiki-display': '1' }

/** The module of each element, by URL, imported once however many places draw it. */
const modules = new Map()

/**
 * Make sure a plugin element's module has run, and so that its tag is defined.
 *
 * The URL carries a hash of the module's bytes, so that a plugin reloaded on the server is fetched
 * anew on the next page load rather than served from the browser's cache -- the same document cannot
 * take a new version, since a custom element is defined once per document.
 *
 * @returns The tag, or null where the module failed to load -- logged, and the place drawn without it.
 */
export async function loadPluginElement(plugin, element) {
  const url = `/_plugins/${encodeURIComponent(plugin.key)}/${element.module}?h=${encodeURIComponent(element.hash ?? '')}`
  if (!modules.has(url)) {
    modules.set(
      url,
      import(/* @vite-ignore */ url).then(
        () => customElements.whenDefined(element.tag).then(() => true),
        (err) => {
          console.warn(`Plugin ${plugin.key}: could not load ${element.module}: ${err.message}`)
          return false
        }
      )
    )
  }
  return (await modules.get(url)) ? element.tag : null
}

/**
 * A plugin's string, in the interface's language: the exact locale, then its language, then English,
 * then the key itself. `{name}` placeholders are filled from `vars`, as the app's own strings are.
 */
export function pluginString(plugin, locale, key, vars = {}) {
  const strings = plugin.strings ?? {}
  const table = strings[locale] ?? strings[String(locale).split('-')[0]] ?? strings.en ?? {}
  const text = table[key] ?? strings.en?.[key] ?? key
  return text.replace(/\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match))
}
