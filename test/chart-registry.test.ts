// test/chart-registry.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ChartRegistry,
  chartResource,
  registerChartProvider, registerChartRoutes,
  serveUrl,
  type ChartRecord
} from '../src/charts/chart-registry.js'
import type { ResourceProvider } from '@signalk/server-api'

function record (fileName: string): ChartRecord {
  return {
    identifier: fileName.replace('.pmtiles', '-pmtiles'),
    fileName,
    filePath: `/charts/${fileName}`,
    name: fileName.replace('.pmtiles', ''),
    description: '',
    type: 'tilelayer',
    scale: 250000,
    decoded: { minzoom: 0, maxzoom: 14, bounds: [-122, 37, -121, 38], format: 'mvt', vectorLayers: ['water'] }
  }
}

test('chartResource points url and tilemapUrl at the serve route and carries the decoded metadata', () => {
  const r = chartResource(record('sf.pmtiles'))
  assert.equal(r.identifier, 'sf-pmtiles')
  assert.equal(r.url, serveUrl('sf.pmtiles'))
  assert.equal(r.tilemapUrl, serveUrl('sf.pmtiles'))
  assert.deepEqual(r.bounds, [-122, 37, -121, 38])
  assert.equal(r.format, 'mvt')
  assert.deepEqual(r.layers, ['water'])
})

test('the registry resolves a file path by id and lists resources', () => {
  const registry = new ChartRegistry()
  registry.set(record('sf.pmtiles'))
  assert.equal(registry.filePathFor('sf-pmtiles'), '/charts/sf.pmtiles')
  assert.equal(registry.filePathFor('missing-pmtiles'), undefined)
  assert.equal(registry.list().length, 1)
  registry.clear()
  assert.equal(registry.list().length, 0)
})

test('registerChartProvider exposes the live registry through the v2 provider and the v1 route', async () => {
  const registry = new ChartRegistry()
  let provider: ResourceProvider | undefined
  const routes: Record<string, (req: { params: Record<string, string> }, res: FakeRes) => void> = {}
  const app = {
    get (path: string, handler: (req: { params: Record<string, string> }, res: FakeRes) => void) { routes[path] = handler },
    registerResourceProvider (p: ResourceProvider) { provider = p }
  }
  registerChartProvider(app as never, registry)
  registerChartRoutes(app as never, registry, () => true)
  registry.set(record('sf.pmtiles'))

  const list = await provider!.methods.listResources({})
  assert.equal(Object.keys(list).length, 1)
  const got = await provider!.methods.getResource('sf-pmtiles')
  assert.equal((got as { identifier: string }).identifier, 'sf-pmtiles')
  await assert.rejects(() => provider!.methods.getResource('nope'))

  const res = new FakeRes()
  routes['/resources/charts']({ params: {} }, res)
  assert.equal(Object.keys(res.body as object).length, 1)
})

test('the v1 single-chart route returns an existing chart resource by identifier', () => {
  const registry = new ChartRegistry()
  const routes: Record<string, (req: { params: Record<string, string> }, res: FakeRes) => void> = {}
  const app = {
    get (path: string, handler: (req: { params: Record<string, string> }, res: FakeRes) => void) { routes[path] = handler },
    registerResourceProvider () {}
  }
  registerChartProvider(app as never, registry)
  registerChartRoutes(app as never, registry, () => true)
  registry.set(record('sf.pmtiles'))

  const res = new FakeRes()
  routes['/resources/charts/:identifier']({ params: { identifier: 'sf-pmtiles' } }, res)
  assert.equal(res.statusCode, 200)
  assert.equal((res.body as { identifier: string }).identifier, 'sf-pmtiles')
})

test('the v1 single-chart route defers an unknown chart identifier', () => {
  const registry = new ChartRegistry()
  const routes: Record<string, (req: { params: Record<string, string> }, res: FakeRes) => void> = {}
  const app = {
    get (path: string, handler: (req: { params: Record<string, string> }, res: FakeRes) => void) { routes[path] = handler },
    registerResourceProvider () {}
  }
  registerChartProvider(app as never, registry)
  registerChartRoutes(app as never, registry, () => true)

  const res = new FakeRes()
  let deferred = false
  const handler = routes['/resources/charts/:identifier'] as (req: unknown, res: FakeRes, next: () => void) => void
  handler({ params: { identifier: 'nope' } }, res, () => { deferred = true })
  assert.equal(deferred, true)
  assert.equal(res.body, undefined)
})

test('every start registers the v2 provider again, and the v1 routes only once', () => {
  // The server drops a plugin's resource providers when it stops the plugin, but it keeps the
  // Express routes, which have no unregister call.
  const registry = new ChartRegistry()
  let providers = 0
  const routes: string[] = []
  const app = { get (path: string) { routes.push(path) }, registerResourceProvider () { providers++ } }
  registerChartProvider(app as never, registry)
  registerChartRoutes(app as never, registry, () => true)
  registerChartProvider(app as never, registry)
  registerChartRoutes(app as never, registry, () => true)
  assert.equal(providers, 2)
  assert.deepEqual(routes, ['/resources/charts/:identifier', '/resources/charts'])
})

test('getResource returns one property as a value, and rejects a property the chart lacks', async () => {
  const registry = new ChartRegistry()
  registry.set(record('sf.pmtiles'))
  let provider: ResourceProvider | undefined
  const app = { get () {}, registerResourceProvider (value: ResourceProvider) { provider = value } }
  registerChartProvider(app as never, registry)
  assert.deepEqual(await provider!.methods.getResource('sf-pmtiles', 'identifier'), { value: 'sf-pmtiles' })
  await assert.rejects(() => provider!.methods.getResource('sf-pmtiles', 'nope.deeper'), /not found/i)
  await assert.rejects(() => provider!.methods.getResource('sf-pmtiles', 'constructor'), /not found/i)
})

test('a failed provider registration remains retryable', () => {
  const registry = new ChartRegistry()
  let attempts = 0
  const app = {
    get () {},
    registerResourceProvider () {
      attempts++
      if (attempts === 1) throw new Error('temporary registration failure')
    }
  }
  assert.throws(() => { registerChartProvider(app as never, registry) }, /temporary registration/)
  assert.doesNotThrow(() => { registerChartProvider(app as never, registry) })
  assert.equal(attempts, 2)
})

test('a repeated registration rebinds permanent provider methods to the new registry', async () => {
  let provider: ResourceProvider | undefined
  const app = {
    get () {},
    registerResourceProvider (value: ResourceProvider) { provider = value }
  }
  const first = new ChartRegistry()
  first.set(record('first.pmtiles'))
  registerChartProvider(app as never, first)
  assert.deepEqual(Object.keys(await provider!.methods.listResources({})), ['first-pmtiles'])

  const second = new ChartRegistry()
  second.set(record('second.pmtiles'))
  registerChartProvider(app as never, second)
  assert.deepEqual(Object.keys(await provider!.methods.listResources({})), ['second-pmtiles'])
})

test('the v1 routes defer to the next handler while the provider is not active', () => {
  // Express runs the v1 handlers in registration order. A stopped or conflicted Chart Locker that
  // answered anyway would shadow signalk-pmtiles-plugin's own handlers at the same paths.
  const registry = new ChartRegistry()
  registry.set(record('sf.pmtiles'))
  let active = false
  const routes: Record<string, (req: { params: Record<string, string> }, res: FakeRes, next: () => void) => void> = {}
  const app = {
    get (path: string, handler: (req: { params: Record<string, string> }, res: FakeRes, next: () => void) => void) { routes[path] = handler },
    registerResourceProvider () {}
  }
  registerChartRoutes(app as never, registry, () => active)
  let deferred = 0
  const list = new FakeRes()
  routes['/resources/charts']!({ params: {} }, list, () => { deferred++ })
  const one = new FakeRes()
  routes['/resources/charts/:identifier']!({ params: { identifier: 'sf-pmtiles' } }, one, () => { deferred++ })
  assert.equal(deferred, 2)
  assert.equal(list.body, undefined)
  assert.equal(one.body, undefined)

  active = true
  const served = new FakeRes()
  routes['/resources/charts']!({ params: {} }, served, () => { deferred++ })
  assert.equal(deferred, 2)
  assert.equal(Object.keys(served.body as object).length, 1)
})

class FakeRes {
  body: unknown
  statusCode = 200
  json (b: unknown): void { this.body = b }
  status (c: number): this { this.statusCode = c; return this }
  send (b: string): void { this.body = b }
}
