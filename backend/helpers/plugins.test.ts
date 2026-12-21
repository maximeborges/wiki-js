/**
 * The plugin registry's rules: which definitions load, which plugins a site runs and in what order,
 * and what happens when a handler fails -- it is skipped, as if the plugin were off.
 *
 * `npm test` from `backend/`.
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  activePlugins,
  checkDefinition,
  coercePluginConfig,
  runHandler,
  runObservers,
  runResolvers,
  runTransformers,
  runValidators,
  keepOnFailure,
  type LoadedPlugin,
  type PluginDefinition,
  type PluginModule
} from './plugins.ts'

const quiet = { warn: () => {} }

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
    hash: '',
    reloadError: null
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

describe('runHandler', () => {
  test('a handler that throws is skipped and logged', async () => {
    const logged: string[] = []
    const out = await runHandler(
      'faulty',
      'navigation:items',
      () => {
        throw new Error('boom')
      },
      { warn: (m) => logged.push(m) }
    )
    assert.equal(out, undefined)
    assert.match(logged[0], /faulty.*navigation:items.*boom/)
  })

  test('a handler that does not answer in time is skipped', async () => {
    const out = await runHandler('slow', 'page:resolve', () => new Promise(() => {}), quiet, 20)
    assert.equal(out, undefined)
  })
})

describe('runTransformers', () => {
  const ctx = () => ({})
  const active = (...modules: Array<[string, PluginModule]>) =>
    modules.map(([key, module]) => ({ plugin: plugin(key, module), config: {} }))

  test('each plugin is handed what the one before it answered', async () => {
    const out = await runTransformers(
      'tree:pages',
      active(
        ['one', { transformers: { 'tree:pages': (v: number[]) => [...v, 1] } }],
        ['two', { transformers: { 'tree:pages': (v: number[]) => [...v, 2] } }]
      ),
      [0],
      ctx,
      quiet
    )
    assert.deepEqual(out, { value: [0, 1, 2], by: ['one', 'two'] })
  })

  test('a failing plugin leaves the value as it was, and the others still run', async () => {
    const out = await runTransformers(
      'tree:pages',
      active(
        [
          'faulty',
          {
            transformers: {
              'tree:pages': () => {
                throw new Error('boom')
              }
            }
          }
        ],
        ['two', { transformers: { 'tree:pages': (v: number[]) => [...v, 2] } }]
      ),
      [0],
      ctx,
      quiet
    )
    assert.deepEqual(out, { value: [0, 2], by: ['two'] })
  })

  test('no plugin with the hook is the value unchanged', async () => {
    const out = await runTransformers('tree:pages', active(['idle', {}]), [0], ctx, quiet)
    assert.deepEqual(out, { value: [0], by: [] })
  })
})

describe('runResolvers', () => {
  test('the first plugin to answer wins; a failing one is passed over', async () => {
    const found = await runResolvers(
      'page:resolve',
      [
        {
          plugin: plugin('faulty', {
            transformers: {
              'page:resolve': () => {
                throw new Error('boom')
              }
            }
          }),
          config: {}
        },
        { plugin: plugin('none', { transformers: { 'page:resolve': () => null } }), config: {} },
        {
          plugin: plugin('first', {
            transformers: { 'page:resolve': () => ({ locale: 'fr-FR', path: 'a' }) }
          }),
          config: {}
        },
        {
          plugin: plugin('second', {
            transformers: { 'page:resolve': () => ({ locale: 'de', path: 'b' }) }
          }),
          config: {}
        }
      ],
      { locale: 'en', path: 'a' },
      () => ({}),
      quiet
    )
    assert.deepEqual(found, { value: { locale: 'fr-FR', path: 'a' }, by: 'first' })
  })
})

describe('validators and observers', () => {
  test('the first refusal stops the action; a failing validator lets it through', async () => {
    const refusal = await runValidators(
      'page:create',
      [
        {
          plugin: plugin('faulty', {
            validators: {
              'page:create': () => {
                throw new Error('boom')
              }
            }
          }),
          config: {}
        },
        {
          plugin: plugin('strict', {
            validators: {
              'page:create': (input: { page: { title: string } }) =>
                input.page.title === 'Forbidden' ? 'Not that title.' : null
            }
          }),
          config: {}
        }
      ],
      { page: { title: 'Forbidden' } },
      () => ({}),
      quiet
    )
    assert.deepEqual(refusal, { plugin: 'strict', message: 'Not that title.' })
  })

  test('a validator cannot change the input it is handed', async () => {
    const input = { page: { title: 'Kept' } }
    await runValidators(
      'page:create',
      [
        {
          plugin: plugin('meddler', {
            validators: {
              'page:create': (v: { page: { title: string } }) => {
                v.page.title = 'Changed'
                return null
              }
            }
          }),
          config: {}
        }
      ],
      input,
      () => ({}),
      quiet
    )
    assert.equal(input.page.title, 'Kept')
  })

  test('every subscribed observer hears the webhook event, on its own copy', async () => {
    const heard: string[] = []
    const event = { path: 'a' }
    const observer = (key: string) => (e: { path: string }) => {
      heard.push(`${key}:${e.path}`)
      e.path = 'changed'
    }
    await runObservers(
      'page:create',
      [
        {
          plugin: plugin('one', { events: { 'page:create': observer('one') } }, 'loaded', [
            'page:create'
          ]),
          config: {}
        },
        {
          plugin: plugin('two', { events: { 'page:create': observer('two') } }, 'loaded', [
            'page:create'
          ]),
          config: {}
        },
        // -> Has the handler but does not list the event: not subscribed
        { plugin: plugin('three', { events: { 'page:create': observer('three') } }), config: {} }
      ],
      event,
      () => ({}),
      quiet
    )
    assert.deepEqual(heard, ['one:a', 'two:a'])
    assert.equal(event.path, 'a')
  })
})

describe('keepOnFailure', () => {
  test('a running plugin that fails to reload keeps running, with the error; others take the new set', () => {
    const old = plugin('kept', { transformers: {} })
    const before = new Map([
      ['kept', old],
      ['updated', plugin('updated', {})]
    ])
    const broken = { ...plugin('kept', {}), status: 'invalid' as const, reason: 'SyntaxError' }
    const newer = { ...plugin('updated', {}), hash: 'new' }
    const fresh = { ...plugin('fresh', {}), status: 'invalid' as const, reason: 'bad yaml' }
    const after = keepOnFailure(
      before,
      new Map([
        ['kept', broken],
        ['updated', newer],
        ['fresh', fresh]
      ])
    )
    assert.equal(after.get('kept')?.module, old.module)
    assert.equal(after.get('kept')?.status, 'loaded')
    assert.equal(after.get('kept')?.reloadError, 'SyntaxError')
    assert.equal(after.get('updated')?.hash, 'new')
    assert.equal(after.get('fresh')?.status, 'invalid')
  })

  test('a plugin no longer on disk is gone', () => {
    const after = keepOnFailure(new Map([['gone', plugin('gone', {})]]), new Map())
    assert.equal(after.size, 0)
  })
})

describe('coercePluginConfig', () => {
  test('only declared settings, each held to its type', () => {
    assert.deepEqual(
      coercePluginConfig(
        {
          on: { type: 'boolean', default: false },
          count: { type: 'number', default: 3 },
          name: { type: 'string', default: '' }
        },
        { on: 'true', count: 'x', name: 5, extra: 'dropped' }
      ),
      { on: true, count: 3, name: '5' }
    )
  })
})
