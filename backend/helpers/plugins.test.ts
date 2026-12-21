/**
 * The plugin registry's rules: which definitions load.
 *
 * `npm test` from `backend/`.
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { checkDefinition } from './plugins.ts'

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
