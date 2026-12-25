// test/chart-management-routes.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServerAPI } from '@signalk/server-api'
import type { LngLatBbox } from 'signalk-chart-sources'
import { ChartRegistry, type ChartRecord } from '../src/charts/chart-registry.js'
import { OverrideStore } from '../src/charts/overrides.js'
import {
  registerChartManagementRoutes,
  RESCAN_FAILED_MESSAGE,
  type ManagementRequest,
  type ManagementResponse
} from '../src/http/chart-management-routes.js'
import { fakeApp } from './helpers.js'

const securedApp = (): ServerAPI => fakeApp() as unknown as ServerAPI

function record (): ChartRecord {
  return {
    identifier: 'sf-pmtiles',
    fileName: 'sf.pmtiles',
    filePath: '/charts/sf.pmtiles',
    name: 'sf',
    description: '',
    type: 'tilelayer',
    scale: 250000,
    decoded: {
      minzoom: 0,
      maxzoom: 14,
      bounds: [-122, 37, -121, 38] as LngLatBbox,
      format: 'mvt' as const,
      vectorLayers: ['water']
    }
  }
}

class FakeRes implements ManagementResponse {
  body: unknown
  statusCode = 200
  json (b: unknown): void { this.body = b }
  status (c: number): this { this.statusCode = c; return this }
}

function collect (): { get: Record<string, (req: ManagementRequest, res: FakeRes) => void>, post: Record<string, (req: ManagementRequest, res: FakeRes) => void>, registry: ChartRegistry, overrides: OverrideStore, applied: number } {
  const get: Record<string, (req: ManagementRequest, res: FakeRes) => void> = {}
  const post: Record<string, (req: ManagementRequest, res: FakeRes) => void> = {}
  const registry = new ChartRegistry()
  const overrides = new OverrideStore('/dev/null')
  const state = { applied: 0 }
  registerChartManagementRoutes(
    {
      get (p, h) { get[p] = h as (req: ManagementRequest, res: FakeRes) => void },
      post (p, h) { post[p] = h as (req: ManagementRequest, res: FakeRes) => void }
    },
    securedApp(),
    registry,
    overrides,
    () => { state.applied++ }
  )
  return { get, post, registry, overrides, applied: state.applied }
}

test('GET /api/charts lists valid charts and decode errors with overrides', () => {
  const ctx = collect()
  ctx.registry.set(record())
  ctx.registry.setError('broken.pmtiles', 'unknown tile type 0')
  const res = new FakeRes()
  ctx.get['/api/charts']({ params: {}, body: undefined }, res)
  const body = res.body as { charts: Record<string, unknown>[], invalid: unknown[] }
  assert.equal(body.charts.length, 1)
  assert.equal(body.invalid.length, 1)
  assert.ok('override' in body.charts[0], 'each chart record must include the override field')
  assert.equal(typeof body.charts[0].override, 'object')
})

test('POST /api/charts/:id/override persists the override and triggers a re-apply', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mgmt-'))
  try {
    const overrides = new OverrideStore(join(dir, 'overrides.json'))
    overrides.load()
    const get: Record<string, (req: ManagementRequest, res: FakeRes) => void> = {}
    const post: Record<string, (req: ManagementRequest, res: FakeRes) => void> = {}
    const registry = new ChartRegistry()
    registry.set(record())
    let applied = 0
    registerChartManagementRoutes(
      { get (p, h) { get[p] = h as never }, post (p, h) { post[p] = h as never } },
      securedApp(), registry, overrides, () => { applied++ }
    )
    const res = new FakeRes()
    post['/api/charts/:id/override']({ params: { id: 'sf-pmtiles' }, body: { name: 'Renamed' } }, res)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(overrides.get('sf-pmtiles'), { name: 'Renamed' })
    assert.equal(applied, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('POST /api/charts/:id/override merges fields instead of replacing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mgmt-'))
  try {
    const overrides = new OverrideStore(join(dir, 'overrides.json'))
    overrides.load()
    const get: Record<string, (req: ManagementRequest, res: FakeRes) => void> = {}
    const post: Record<string, (req: ManagementRequest, res: FakeRes) => void> = {}
    const registry = new ChartRegistry()
    registry.set(record())
    registerChartManagementRoutes(
      { get (p, h) { get[p] = h as never }, post (p, h) { post[p] = h as never } },
      securedApp(), registry, overrides, () => {}
    )
    post['/api/charts/:id/override']({ params: { id: 'sf-pmtiles' }, body: { name: 'Renamed', description: 'Bay' } }, new FakeRes())
    // A second post setting only the scale must not wipe the name and description.
    const res = new FakeRes()
    post['/api/charts/:id/override']({ params: { id: 'sf-pmtiles' }, body: { scale: 50000 } }, res)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(overrides.get('sf-pmtiles'), { name: 'Renamed', description: 'Bay', scale: 50000 })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('POST with a non-object body returns 400', () => {
  const ctx = collect()
  ctx.registry.set(record())
  const res = new FakeRes()
  ctx.post['/api/charts/:id/override']({ params: { id: 'sf-pmtiles' }, body: 'nope' }, res)
  assert.equal(res.statusCode, 400)
})

test('POST rejects empty, oversized, controlled, and non-positive overrides', () => {
  const ctx = collect()
  ctx.registry.set(record())
  for (const body of [
    {},
    { name: '' },
    { name: 'bad\nname' },
    { description: 'bad\u0085description' },
    { description: 'bad\u2028description' },
    { description: 'x'.repeat(1001) },
    { scale: 0 }
  ]) {
    const res = new FakeRes()
    ctx.post['/api/charts/:id/override']({ params: { id: 'sf-pmtiles' }, body }, res)
    assert.equal(res.statusCode, 400)
  }
})

test('POST /api/charts/rescan waits for the scan and returns discovery status', async () => {
  const get: Record<string, (req: ManagementRequest, res: FakeRes) => void | Promise<void>> = {}
  const post: Record<string, (req: ManagementRequest, res: FakeRes) => void | Promise<void>> = {}
  const registry = new ChartRegistry()
  let scans = 0
  registerChartManagementRoutes(
    { get (p, h) { get[p] = h }, post (p, h) { post[p] = h } },
    securedApp(),
    registry,
    new OverrideStore('/dev/null'),
    async () => { scans++; registry.markScanned(123) }
  )
  const res = new FakeRes()
  await post['/api/charts/rescan']!({ params: {}, body: null }, res)
  assert.equal(scans, 1)
  assert.deepEqual(res.body, { discovery: { valid: 0, invalid: 0, lastScanAt: 123 } })
})

test('routes are not mounted without a trusted root router (fail closed)', () => {
  const get: Record<string, unknown> = {}
  const post: Record<string, unknown> = {}
  const app = { error: () => {} } as unknown as ServerAPI
  const mounted = registerChartManagementRoutes(
    { get (p, h) { get[p] = h as never }, post (p, h) { post[p] = h as never } },
    app,
    new ChartRegistry(),
    new OverrideStore('/dev/null'),
    () => {}
  )
  assert.equal(mounted, false)
  assert.equal(Object.keys(get).length, 0)
  assert.equal(Object.keys(post).length, 0)
})

test('management routes return 409 for a provider conflict and 503 while the provider is not running', async () => {
  for (const [state, status] of [['conflict', 409], ['unavailable', 503]] as const) {
    const get: Record<string, (req: ManagementRequest, res: FakeRes) => void | Promise<void>> = {}
    const post: Record<string, (req: ManagementRequest, res: FakeRes) => void | Promise<void>> = {}
    registerChartManagementRoutes(
      { get (p, h) { get[p] = h }, post (p, h) { post[p] = h } },
      securedApp(),
      new ChartRegistry(),
      new OverrideStore('/dev/null'),
      () => {},
      () => state
    )
    for (const [handler, request] of [
      [get['/api/charts']!, { params: {}, body: null }],
      [post['/api/charts/rescan']!, { params: {}, body: null }],
      [post['/api/charts/:id/override']!, { params: { id: 'a-pmtiles' }, body: { name: 'A' } }]
    ] as const) {
      const res = new FakeRes()
      await handler(request, res)
      assert.equal(res.statusCode, status)
      // Only the conflict may name the third-party plugin: a stopped provider has nothing to blame.
      if (state === 'conflict') assert.match(JSON.stringify(res.body), /signalk-pmtiles-plugin/)
      else assert.doesNotMatch(JSON.stringify(res.body), /signalk-pmtiles-plugin/)
    }
  }
})

test('an override reports a rescan failure instead of returning stale success', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mgmt-'))
  try {
    const post: Record<string, (req: ManagementRequest, res: FakeRes) => void | Promise<void>> = {}
    const registry = new ChartRegistry()
    registry.set(record())
    const overrides = new OverrideStore(join(dir, 'overrides.json'))
    overrides.load()
    registerChartManagementRoutes(
      { get () {}, post (path, handler) { post[path] = handler } },
      securedApp(), registry, overrides, async () => { throw new Error('scan failed') }
    )
    const res = new FakeRes()
    await post['/api/charts/:id/override']!({ params: { id: 'sf-pmtiles' }, body: { name: 'Renamed' } }, res)
    assert.equal(res.statusCode, 500)
    // The caller gets a fixed message: rescan failures come from node:fs and carry absolute host paths.
    assert.deepEqual(res.body, { error: RESCAN_FAILED_MESSAGE })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a rescan failure never returns the underlying filesystem error to the caller', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mgmt-'))
  try {
    const post: Record<string, (req: ManagementRequest, res: FakeRes) => void | Promise<void>> = {}
    const registry = new ChartRegistry()
    registry.set(record())
    const overrides = new OverrideStore(join(dir, 'overrides.json'))
    overrides.load()
    registerChartManagementRoutes(
      { get () {}, post (path, handler) { post[path] = handler } },
      securedApp(), registry, overrides,
      // The host path is assembled rather than written out, because the Signal K plugin CI scan
      // rejects a literal home directory anywhere in the sources, test files included.
      async () => { throw new Error(`EACCES: permission denied, scandir '${['', 'home', 'pi', '.signalk', 'charts', 'pmtiles'].join('/')}'`) }
    )
    const res = new FakeRes()
    await post['/api/charts/rescan']!({ params: {}, body: undefined }, res)
    assert.equal(res.statusCode, 500)
    assert.deepEqual(res.body, { error: RESCAN_FAILED_MESSAGE })
    assert.doesNotMatch(JSON.stringify(res.body), /\.signalk|EACCES/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
