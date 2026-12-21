<template>
  <!--
    A navigation entry's label as it always was -- bare text -- unless the site's plugins hang something
    on the entry (`decorations`, see `helpers/plugins.js`): then their `nav:itemDecoration` elements
    follow the words, in the label's own flow, so that they wrap with the label on a narrow row rather
    than claiming a column of their own.
  -->
  <template v-if="!props.decorations?.length">{{ props.label }}</template>
  <span v-else class="nav-item-label"
    ><span class="nav-item-label__text">{{ props.label }}</span
    ><template v-for="(decoration, idx) of props.decorations" :key="idx"
      ><span class="nav-item-label__gap">{{ ' ' }}</span
      ><plugin-mount
        place="nav:itemDecoration"
        :plugin="decoration.plugin"
        :props="decoration.data ?? {}"
        element-class="nav-item-label__decoration" /></template
  ></span>
</template>

<script setup>
import PluginMount from '@/components/PluginMount.vue'

/**
 * The label of a navigation entry -- in the sidebar, the Browse menu and the folder listings -- with
 * whatever the site's plugins hang on it.
 */
const props = defineProps({
  label: {
    type: String,
    default: ''
  },
  /** `[{ plugin, data }]`, as the server answers them on an item. */
  decorations: {
    type: Array,
    default: null
  }
})
</script>

<style lang="scss">
/*
  A decoration a space and a half after the words -- a real space, not a margin, so that where the
  label wraps and the decoration goes onto a line of its own the space is left at the end of the line
  above and the decoration starts flush with the words -- and lifted a pixel so its box sits on the
  middle of the lowercase letters rather than on the baseline.
*/
.nav-item-label__gap {
  word-spacing: 3px;
}

.nav-item-label__decoration {
  vertical-align: 1px;
}

/*
  Where the site cuts every label to one line, the words are cut and the decorations are not: the label
  is the part that gives way. A row of its own then, so that the ellipsis has a box to be drawn in.
*/
.sidebar-nav--truncate .nav-item-label {
  display: flex;
  align-items: center;
  /* -> The space between them is collapsed away in a flex row, so it is made here */
  gap: 6px;
  min-width: 0;

  .nav-item-label__gap {
    display: none;
  }

  &__text {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    min-width: 0;
  }
}
</style>
