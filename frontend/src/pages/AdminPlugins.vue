<template>
  <w-page class="admin-plugins">
    <div class="flex flex-wrap p-4 items-center">
      <div class="flex-none">
        <img class="admin-icon animated fadeInLeft" src="/_assets/icons/fluent-plugin.svg" />
      </div>
      <div class="min-w-0 flex-1 pl-4">
        <div class="text-h5 admin-page-title animated fadeInLeft">
          {{ t('admin.plugins.title') }}
        </div>
        <div class="text-subtitle1 text-grey animated fadeInLeft wait-p2s">
          {{ t('admin.plugins.subtitle') }}
        </div>
      </div>
      <div class="flex-none flex items-center">
        <!-- -> Code from the server's disk, so the system's to reload, as a content block is installed -->
        <template v-if="userStore.can(`manage:system`)">
          <w-btn
            unelevated
            icon="la:sync"
            :label="t(`admin.plugins.reload`)"
            color="secondary"
            :loading="state.reloading"
            @click="reload">
            <w-tooltip>{{ t('admin.plugins.reloadHint') }}</w-tooltip>
          </w-btn>
          <w-separator class="mx-4" vertical />
        </template>
        <w-btn
          class="mr-4"
          unelevated
          icon="mdi:check"
          :label="t(`common.actions.apply`)"
          color="secondary"
          :loading="state.saving"
          :disabled="state.loading > 0"
          @click="save" />
        <w-separator class="mr-4" vertical />
        <w-btn
          class="acrylic-btn"
          icon="la:redo-alt"
          flat
          color="secondary"
          :aria-label="t(`common.actions.refresh`)"
          @click="load"
          :loading="state.loading > 0">
          <w-tooltip>{{ t(`common.actions.refresh`) }}</w-tooltip>
        </w-btn>
      </div>
    </div>
    <w-separator inset />
    <div class="p-4 flex flex-col gap-4">
      <!-- -> Nothing found: say where the wiki looked, which is the one thing to check -->
      <w-card v-if="!state.loading && state.plugins.length < 1">
        <w-card-section>
          <w-banner :class="dark.isActive ? `bg-dark-4 text-grey-5` : `bg-grey-2 text-grey-7`">
            <em>{{ t('admin.plugins.none') }}</em>
          </w-banner>
        </w-card-section>
      </w-card>
      <!--
        The order the site runs its plugins in, as the Login screen orders its providers: by dragging,
        and saved as each one's position in the list.
      -->
      <div v-if="state.plugins.length > 1" class="text-caption text-grey px-4">
        {{ t('admin.plugins.orderHint') }}
      </div>
      <sortable
        class="admin-plugins-list flex flex-col gap-4"
        :list="state.plugins"
        item-key="key"
        :options="sortableOptions"
        @end="updatePosition">
        <template #item="{ element: plugin }">
          <w-card class="pb-2">
            <w-card-header>
              <w-icon
                class="handle"
                name="mdi:drag-horizontal"
                :aria-label="t('admin.plugins.drag')" />
              {{ plugin.title }}
              <span class="text-caption text-grey ml-2 font-robotomono">{{ plugin.key }}</span>
              <span v-if="plugin.version" class="text-caption text-grey ml-2">{{
                plugin.version
              }}</span>
              <template #hint>{{ plugin.description }}</template>
            </w-card-header>
            <!-- -> Not loaded: why, in place of every control, since none of them can do anything -->
            <w-card-section v-if="plugin.status !== `loaded`">
              <w-banner class="bg-warning text-white">
                {{
                  t(
                    plugin.status === `unsupported`
                      ? `admin.plugins.unsupported`
                      : `admin.plugins.invalid`,
                    { reason: plugin.reason }
                  )
                }}
              </w-banner>
            </w-card-section>
            <template v-else>
              <!-- -> Still running, but as it was before the last reload, which could not load it again -->
              <w-card-section v-if="plugin.reloadError">
                <w-banner class="bg-warning text-white">
                  {{ t('admin.plugins.reloadError', { reason: plugin.reloadError }) }}
                </w-banner>
              </w-card-section>
              <w-item tag="label">
                <blueprint-icon icon="shutdown" />
                <w-item-section>
                  <w-item-label>{{ t('admin.plugins.enabled') }}</w-item-label>
                  <w-item-label caption>{{ t('admin.plugins.enabledHint') }}</w-item-label>
                </w-item-section>
                <w-item-section avatar>
                  <w-toggle v-model="plugin.isEnabled" :aria-label="t('admin.plugins.enabled')" />
                </w-item-section>
              </w-item>
              <!--
            The plugin's own settings, declared as every module's props are and drawn as the other module
            screens draw them (Admin → Authentication): `if` conditions, read-only props, enums as a
            select or as buttons, multiline and sensitive text.
          -->
              <template v-for="(cfg, cfgKey) in plugin.form" :key="cfgKey">
                <template v-if="configIfCheck(plugin, cfg.if)">
                  <w-separator class="my-2" inset />
                  <w-item v-if="cfg.type === `boolean`" :tag="cfg.readOnly ? `div` : `label`">
                    <blueprint-icon :icon="cfg.icon" :hue-rotate="cfg.readOnly ? -45 : 0" />
                    <w-item-section>
                      <w-item-label>{{ cfg.title }}</w-item-label>
                      <w-item-label :class="cfg.readOnly ? `text-orange` : ``" caption>{{
                        cfg.hint
                      }}</w-item-label>
                    </w-item-section>
                    <w-item-section avatar>
                      <w-toggle
                        v-model="cfg.value"
                        :aria-label="cfg.title"
                        :disable="cfg.readOnly" />
                    </w-item-section>
                  </w-item>
                  <w-item v-else>
                    <blueprint-icon :icon="cfg.icon" :hue-rotate="cfg.readOnly ? -45 : 0" />
                    <w-item-section>
                      <w-item-label>{{ cfg.title }}</w-item-label>
                      <w-item-label :class="cfg.readOnly ? `text-orange` : ``" caption>{{
                        cfg.hint
                      }}</w-item-label>
                    </w-item-section>
                    <w-item-section
                      :style="cfg.type === `number` ? `flex: 0 0 150px;` : ``"
                      :class="{ 'col-auto': cfg.enum && cfg.enumDisplay === `buttons` }">
                      <w-btn-toggle
                        v-if="cfg.enum && cfg.enumDisplay === `buttons`"
                        v-model="cfg.value"
                        depth
                        no-caps
                        toggle-color="primary"
                        :options="cfg.enum"
                        :disable="cfg.readOnly" />
                      <w-select
                        v-else-if="cfg.enum"
                        v-model="cfg.value"
                        :options="cfg.enum"
                        emit-value
                        map-options
                        dense
                        options-dense
                        :aria-label="cfg.title"
                        :disable="cfg.readOnly" />
                      <w-input
                        v-else
                        v-model="cfg.value"
                        dense
                        no-autofill
                        :type="inputTypeFor(cfg)"
                        :min="cfg.min"
                        :aria-label="cfg.title"
                        :disable="cfg.readOnly" />
                    </w-item-section>
                  </w-item>
                </template>
              </template>
            </template>
          </w-card>
        </template>
      </sortable>
    </div>
  </w-page>
</template>

<script setup>
import { useI18n } from 'vue-i18n'
import { onMounted, reactive, watch } from 'vue'
import { Sortable } from 'sortablejs-vue3'

import { useDark } from '@/composables/dark'
import { useMeta } from '@/composables/meta'
import { notify } from '@/composables/notify'
import { apiErrorMessage } from '@/helpers/apiError'

import { useAdminStore } from '@/stores/admin'
import { useUserStore } from '@/stores/user'

/**
 * Admin -- Plugins: what was found in the plugins directory at startup, and which of it this site runs.
 *
 * A plugin is installed by putting its folder on the server (see `helpers/plugins.ts` in the backend),
 * never from here: this page turns plugins on and off per site, orders them -- by dragging their cards,
 * as the Login screen orders its providers -- and edits their settings, all saved by Apply.
 * One a version of Wiki.js cannot load is listed with the reason. Turning one on or off takes effect
 * for readers on their next page load, which is when the interface reads the site's plugins.
 */

const adminStore = useAdminStore()
const userStore = useUserStore()
const dark = useDark()

const { t } = useI18n()

useMeta(() => ({
  title: t('admin.plugins.title')
}))

const state = reactive({
  loading: 0,
  saving: false,
  reloading: false,
  plugins: []
})

const sortableOptions = {
  handle: '.handle',
  animation: 150
}

/** A card dropped in a new place: the list follows, and its order is saved with the rest. */
function updatePosition(ev) {
  const item = state.plugins.splice(ev.oldIndex, 1)[0]
  state.plugins.splice(ev.newIndex, 0, item)
}

/**
 * A plugin's settings as the form edits them: each prop with its value, enums split into
 * `value|label` options -- exactly as the other module screens build theirs (`buildConfigEditor` in
 * `AdminAuth.vue`).
 */
function buildConfigEditor(props, values) {
  const form = {}
  for (const [key, prop] of Object.entries(props ?? {})) {
    form[key] = {
      ...prop,
      value: values?.[key] ?? prop.default,
      ...(prop.enum && {
        enum: prop.enum.map((entry) => {
          const [value, label] = entry.split('|')
          return { value, label: label ?? value }
        })
      })
    }
  }
  return form
}

/** Whether a prop's `if` conditions hold, which is whether it is shown at all. */
function configIfCheck(plugin, ifs) {
  if (!ifs || ifs.length < 1) {
    return true
  }
  return ifs.every((cond) => plugin.form[cond.key]?.value === cond.eq)
}

/** The field a text prop is typed into, as the other module screens pick it. */
function inputTypeFor(cfg) {
  if (cfg.multiline) {
    return 'textarea'
  }
  if (cfg.sensitive) {
    return 'password'
  }
  return cfg.type === 'number' ? 'number' : 'text'
}

/** The settings as the API takes them: read-only props left out, numbers as numbers. */
function configPayload(plugin) {
  const config = {}
  for (const [key, cfg] of Object.entries(plugin.form ?? {})) {
    if (!cfg.readOnly) {
      config[key] = cfg.type === 'number' ? Number(cfg.value) : cfg.value
    }
  }
  return config
}

async function load() {
  if (!adminStore.currentSiteId) {
    return
  }
  state.loading++
  try {
    const plugins = await API_CLIENT.get(`sites/${adminStore.currentSiteId}/plugins`).json()
    // -> In the order the site runs them, which is what the list is dragged into
    state.plugins = plugins
      .map((plugin) => ({ ...plugin, form: buildConfigEditor(plugin.props, plugin.config) }))
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.key.localeCompare(b.key))
  } catch (err) {
    notify({ type: 'negative', message: t('admin.plugins.loadFailed'), caption: err.message })
  }
  state.loading--
}

async function save() {
  state.saving = true
  try {
    // -> Order comes from the current position in the drag-sortable list, as on the Login screen
    for (const [index, plugin] of state.plugins.entries()) {
      const resp = await API_CLIENT.put(`sites/${adminStore.currentSiteId}/plugins/${plugin.key}`, {
        json:
          plugin.status === 'loaded'
            ? { isEnabled: plugin.isEnabled, order: index, config: configPayload(plugin) }
            : { order: index }
      }).json()
      if (!resp?.ok) {
        throw new Error(resp?.message || 'An unexpected error occured.')
      }
    }
    notify({ type: 'positive', message: t('admin.plugins.saveSuccess') })
  } catch (err) {
    notify({
      type: 'negative',
      message: t('admin.plugins.saveFailed'),
      caption: apiErrorMessage(err)
    })
  }
  state.saving = false
}

/**
 * Read the plugins directory again, on every instance. A plugin that fails keeps running as it was,
 * which the list then says on its card.
 */
async function reload() {
  state.reloading = true
  try {
    const resp = await API_CLIENT.post('plugins/reload').json()
    if (!resp?.ok) {
      throw new Error(resp?.message || 'An unexpected error occured.')
    }
    notify({ type: 'positive', message: t('admin.plugins.reloadSuccess') })
  } catch (err) {
    notify({
      type: 'negative',
      message: t('admin.plugins.reloadFailed'),
      caption: apiErrorMessage(err)
    })
  }
  state.reloading = false
  await load()
}

watch(() => adminStore.currentSiteId, load)

onMounted(load)
</script>

<style lang="scss">
/*
  The Login screen's provider handle, put at the start of each card's heading: the same icon, at the
  size and in the dimmed colour of the side section it sits in there.
*/
.admin-plugins-list .handle {
  cursor: ns-resize;
  font-size: 24px;
  margin-inline-end: 8px;
  vertical-align: middle;
  color: rgb(0 0 0 / 0.54);

  @at-root .body--dark & {
    color: rgb(255 255 255 / 0.7);
  }
}
</style>
