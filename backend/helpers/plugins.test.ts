/**
 * The plugin registry's rules: which definitions load, and which plugins a site runs and in what
 * order.
 *
 * `npm test` from `backend/`.
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  activePlugins,
  checkDefinition,
  type LoadedPlugin,
  type PluginDefinition,
  type PluginModule
} from './plugins.ts'

function plugin(
  key: string,
  module: PluginModule,
  status: LoadedPlugin['status'] = 'loaded',
  events: string[] = []
): LoadedPlugin {
  return {
    key,
    definition: { events } as PluginDefinition,
    module,
    status,
    reason: '',
    path: '',
    props: {},
    strings: {},
    hash: ''
  }
}

describe('checkDefinition', () => {
  const good = {
    key: 'locale-fallback',
    title: 'Locale Fallback',
    apiVersion: 1,
    elements: {
      'page:aboveArticle': { tag: 'locale-fallback-notice', module: 'notice.js' }
    }
  }

  test('a definition for this API version loads', () => {
    const checked = checkDefinition(good, 'locale-fallback')
    assert.equal(checked.status, 'loaded')
    assert.equal(checked.definition?.elements['page:aboveArticle']?.tag, 'locale-fallback-notice')
  })

  test('another API version is listed as unsupported, with the reason, and not loaded', () => {
    const checked = checkDefinition({ ...good, apiVersion: 99 }, 'locale-fallback')
    assert.equal(checked.status, 'unsupported')
    assert.match((checked as { reason: string }).reason, /99/)
  })

  test('observers subscribe to known webhook events only', () => {
    assert.equal(
      checkDefinition({ ...good, events: ['page:create'] }, 'locale-fallback', ['page:create'])
        .status,
      'loaded'
    )
    assert.equal(
      checkDefinition({ ...good, events: ['page:saved'] }, 'locale-fallback', ['page:create'])
        .status,
      'invalid'
    )
  })

  test('a key that is not the folder name is invalid', () => {
    assert.equal(checkDefinition(good, 'other').status, 'invalid')
  })

  test('an element must be namespaced by the key, and in client/', () => {
    const foreign = { ...good, elements: { 'sidebar:body': { tag: 'nav-x', module: 'x.js' } } }
    assert.equal(checkDefinition(foreign, 'locale-fallback').status, 'invalid')
    const escaping = {
      ...good,
      elements: { 'sidebar:body': { tag: 'locale-fallback-x', module: '../x.js' } }
    }
    assert.equal(checkDefinition(escaping, 'locale-fallback').status, 'invalid')
    const unknownPlace = {
      ...good,
      elements: { 'page:footer': { tag: 'locale-fallback-x', module: 'x.js' } }
    }
    assert.equal(checkDefinition(unknownPlace, 'locale-fallback').status, 'invalid')
  })
})

describe('activePlugins', () => {
  const a = plugin('alpha', {})
  const b = plugin('beta', {})
  const broken = plugin('broken', {}, 'unsupported')

  test('only enabled, loaded plugins, by order then key, with settings over defaults', () => {
    const active = activePlugins(
      [a, b, broken],
      {
        alpha: { isEnabled: true, order: 2, config: { x: 1 } },
        beta: { isEnabled: true, order: 1 },
        broken: { isEnabled: true }
      },
      () => ({ x: 0, y: 'default' })
    )
    assert.deepEqual(
      active.map((entry) => [entry.plugin.key, entry.config]),
      [
        ['beta', { x: 0, y: 'default' }],
        ['alpha', { x: 1, y: 'default' }]
      ]
    )
  })

  test('a site that enabled nothing runs nothing', () => {
    assert.deepEqual(
      activePlugins([a, b], undefined, () => ({})),
      []
    )
    assert.deepEqual(
      activePlugins([a, b], { alpha: { isEnabled: false } }, () => ({})),
      []
    )
  })
})
