<script>
import { defineComponent, h, reactive, watchEffect } from 'vue'

import { loadPluginElement } from '@/helpers/plugins'

import { useSiteStore } from '@/stores/site'

/**
 * A place in the interface where the site's plugins draw their elements.
 *
 * Draws, for every plugin the site runs that declares an element for `place` (or only `plugin`'s,
 * where given), that element -- once its module has loaded -- with each of `props` set as a property,
 * the way a content block is handed its props. Nothing of its own: no box around the elements -- the
 * place spaces them (`elementClass`) and each one sets `hidden` on itself while it has nothing to show,
 * so that a place with nothing in it takes no room at all. See `dev/specs/plugins.md`.
 */
export default defineComponent({
  name: 'PluginMount',
  props: {
    /** The place: `page:aboveArticle`, `nav:itemDecoration`, `sidebar:body`. */
    place: {
      type: String,
      required: true
    },
    /** Set on every element here, one property each: the place's props, as the spec lists them. */
    props: {
      type: Object,
      default: () => ({})
    },
    /** Only this plugin's element -- a decoration belongs to the plugin that put it there. */
    plugin: {
      type: String,
      default: null
    },
    /** Classes put on every element here: how the place spaces what is in it. */
    elementClass: {
      type: String,
      default: null
    }
  },
  setup(props) {
    const siteStore = useSiteStore()

    /** Each plugin's tag once its module has loaded, by key and hash; null where it failed to. */
    const tags = reactive({})
    const keyOf = (plugin) => `${plugin.key}@${plugin.elements[props.place].hash ?? ''}`

    const entries = () =>
      siteStore.plugins.filter(
        (plugin) => plugin.elements?.[props.place] && (!props.plugin || plugin.key === props.plugin)
      )

    watchEffect(() => {
      for (const plugin of entries()) {
        const key = keyOf(plugin)
        if (!(key in tags)) {
          tags[key] = undefined
          loadPluginElement(plugin, plugin.elements[props.place]).then((tag) => {
            tags[key] = tag
          })
        }
      }
    })

    return () =>
      entries()
        .filter((plugin) => tags[keyOf(plugin)])
        .map((plugin) =>
          h(tags[keyOf(plugin)], {
            key: plugin.key,
            class: props.elementClass,
            ...Object.fromEntries(
              Object.entries(props.props).map(([name, value]) => [`.${name}`, value])
            )
          })
        )
  }
})
</script>
