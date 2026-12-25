import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bindAdminRouter, ensureApiAdminGate } from '../src/shared/admin-gate.js'
import type { ServerAPI } from '@signalk/server-api'

test('the host root authorizes management on both server generations', () => {
  const app = {} as ServerAPI
  assert.equal(ensureApiAdminGate(app), false)
  bindAdminRouter(app, { use () {}, route () {} })
  assert.equal(ensureApiAdminGate(app), true)
  bindAdminRouter(app, { access () {} })
  assert.equal(ensureApiAdminGate(app), true)
  bindAdminRouter(app, { get () {} })
  assert.equal(ensureApiAdminGate(app), false)
})
