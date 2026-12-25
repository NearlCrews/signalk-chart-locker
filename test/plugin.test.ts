import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import type { Plugin } from '@signalk/server-api'
import { createPlugin } from '../src/plugin/plugin.js'
import { PLUGIN_ID, PLUGIN_NAME } from '../src/shared/plugin-id.js'
import { TILECACHE_CONTAINER_NAME, DEFAULT_TILECACHE_IMAGE, DEFAULT_TILECACHE_TAG } from '../src/runtime/tilecache-container.js'
import type { RegionsRouter } from '../src/http/regions-routes.js'
import { fakeApp, fakeManager, fakeRegionsRes, makeRegionsRouter, managerRecord, readinessRouter, statusSlot, updatesRecord, setContainerManager, clearGlobals, waitUntil, type ManagerRecord, type Recorder } from './helpers.js'

/** The uniform three-endpoint tilecache fetch stub the warm-adoption tests share. */
function tilecacheFetch (configured: boolean): (input: string | URL | Request) => Promise<Response> {
  return async (input) => {
    const url = String(input)
    if (url.endsWith('/health')) return Response.json({ status: 'ok', configured })
    if (url.endsWith('/config')) return new Response(null, { status: 204 })
    if (url.endsWith('/cache/regions')) return Response.json({ regions: {} })
    throw new Error(`unexpected fetch ${url}`)
  }
}

/**
 * The tilecache stub for a host-side recovery: the first two health probes (warm adoption and the
 * startup probe) pass and every later one fails, so host monitoring recovers on its first check.
 */
function recoveryFetch (): (input: string | URL | Request) => Promise<Response> {
  let healthCalls = 0
  const healthy = tilecacheFetch(true)
  return async (input) => {
    if (String(input).endsWith('/health') && ++healthCalls > 2) return Response.json({}, { status: 503 })
    return await healthy(input)
  }
}

/** Host monitoring that probes every 5 ms and recovers on the first failure with no cooldown. */
const FAST_RECOVERY = {
  hostHealthMonitorIntervalMs: 5,
  hostHealthFailureThreshold: 1,
  hostHealthRecoveryCooldownMs: 0
} as const

/** Gates the fake manager's ensureRunning behind the returned release; 'fail' throws on release. */
function gateEnsureRunning (manager: ReturnType<typeof fakeManager>, record: ManagerRecord, behavior: 'complete' | 'fail'): () => void {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  manager.ensureRunning = async (name, config) => {
    await gate
    if (behavior === 'fail') throw new Error('image pull failed')
    record.ensured.push({ name, config })
  }
  return release
}

test.afterEach(() => {
  clearGlobals()
})

interface LifecycleOptions {
  /** The address the fake manager resolves for the tilecache container. */
  address?: string
  /** Whether the stubbed container reports itself configured. Ignored when `fetch` is supplied. */
  configured?: boolean
  /** Replaces the three-endpoint stub, for a test that has to park inside the health probe. */
  fetch?: (input: string | URL | Request) => Promise<Response>
  /** Holds ensureRunning until `release` is called, then completes or throws. */
  gate?: 'complete' | 'fail'
  /** Extra plugin dependencies, for a test that has to reach inside a registrar. */
  deps?: Parameters<typeof createPlugin>[1]
}

/**
 * The setup every warm-adoption lifecycle test shares: a fake container manager with a resolvable
 * address, the tilecache fetch stub, and a plugin registered on a readiness router. Without it a
 * change to the plugin's construction is an edit in each of these tests rather than one here.
 */
function lifecyclePlugin (t: TestContext, options: LifecycleOptions = {}): {
  record: ManagerRecord
  app: Recorder
  plugin: Plugin
  ready: () => number
  release: () => void
} {
  const record = managerRecord()
  const manager = fakeManager({ record, address: options.address ?? '127.0.0.1:8080' })
  const release = options.gate === undefined
    ? (): void => {}
    : gateEnsureRunning(manager, record, options.gate)
  setContainerManager(manager)
  t.mock.method(globalThis, 'fetch', options.fetch ?? tilecacheFetch(options.configured ?? true))
  const app = fakeApp()
  const plugin = createPlugin(app as never, options.deps)
  const { router, ready } = readinessRouter()
  plugin.registerWithRouter?.(router as never)
  return { record, app, plugin, ready, release }
}

test('the plugin exposes id, name, and a schema', () => {
  const plugin = createPlugin(fakeApp() as never)
  assert.equal(plugin.id, PLUGIN_ID)
  assert.equal(plugin.name, PLUGIN_NAME)
  const schema = typeof plugin.schema === 'function' ? plugin.schema() : plugin.schema
  assert.equal((schema as { type: string }).type, 'object')
})

test('createPlugin does not call getDataDirPath at construction', () => {
  // The Signal K server (interfaces/plugins.js) calls the plugin factory, then assigns
  // appCopy.getDataDirPath afterward, so getDataDirPath is absent while the factory runs. The plugin
  // must defer every getDataDirPath call to start or registerWithRouter, never the constructor.
  const appWithoutDataDir = {
    debug () {},
    setPluginStatus () {},
    setPluginError () {}
  }
  assert.doesNotThrow(() => createPlugin(appWithoutDataDir as never))
})

test('start sets a plugin error and does nothing when the container manager is missing', async () => {
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  await plugin.start({}, () => {})
  // Restated rather than counted: the error is now written once when it is raised and again by every
  // later status update, and no other message may reach the slot.
  assert.ok(app.errors.length > 0)
  assert.ok(app.errors.every((message) => message.includes('signalk-container plugin is required')))
  // The server holds one status slot, so the actionable diagnosis has to be the last thing written.
  const slot = statusSlot(app)
  assert.equal(slot?.type, 'error')
  assert.match(slot!.message, /signalk-container plugin is required but was not found\. Install and enable it\./)
  await plugin.stop()
})

test('a missing container runtime keeps its remedy in the status slot', async () => {
  setContainerManager(fakeManager({ runtime: null }))
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  await plugin.start({}, () => {})
  const slot = statusSlot(app)
  assert.equal(slot?.type, 'error')
  assert.match(slot!.message, /No container runtime was detected\. Install Docker or Podman/)
  await plugin.stop()
})

test('start rejects malformed configuration that bypasses the panel validation', async () => {
  setContainerManager(fakeManager())
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  await plugin.start({ tileCache: { cacheCapGiB: 3.5, regionsBudgetGiB: 0 } }, () => {})
  assert.ok(app.errors.some((message) => message.includes('cacheCapGiB')))
})

test('start rejects a malformed configuration root and image tag with field-specific errors', async () => {
  for (const { config, error } of [
    { config: null, error: 'configuration must be an object' },
    { config: { advanced: { imageTag: 7 } }, error: 'imageTag must be a string' }
  ]) {
    const app = fakeApp()
    const plugin = createPlugin(app as never)
    await plugin.start(config as never, () => {})
    assert.ok(app.errors.some((message) => message.includes(error)), error)
    await plugin.stop()
  }
})

test('start rejects oversized and control-bearing filesystem paths before manager access', async () => {
  const cases: Array<{ config: unknown, field: string }> = [
    { config: { charts: { path: 'charts/\u0000bad' } }, field: 'charts.path' },
    { config: { charts: { path: 'charts/\u0085bad' } }, field: 'charts.path' },
    { config: { advanced: { cacheVolumeSource: '/media/\u2028bad' } }, field: 'cacheVolumeSource' },
    { config: { advanced: { cacheVolumeSource: '/media/\u2029bad' } }, field: 'cacheVolumeSource' },
    { config: { charts: { path: 'x'.repeat(4097) } }, field: 'charts.path' },
    { config: { advanced: { cacheVolumeSource: `/${'x'.repeat(4096)}` } }, field: 'cacheVolumeSource' }
  ]

  for (const { config, field } of cases) {
    const record = managerRecord()
    setContainerManager(fakeManager({ record }))
    const app = fakeApp()
    const plugin = createPlugin(app as never)
    await plugin.start(config as never, () => {})
    assert.ok(app.errors.some((message) => message.includes(field)), field)
    assert.deepEqual(record.ensured, [], field)
    await plugin.stop()
  }
})

test('start preserves a legitimate absolute external-drive path', async () => {
  const record = managerRecord()
  setContainerManager(fakeManager({ record, address: null }))
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  await plugin.start({ advanced: { cacheVolumeSource: ' /media/Chart Locker SSD ' } }, () => {})
  assert.deepEqual(app.errors, [])
  assert.deepEqual(record.ensured[0]?.config.volumes?.['/signalk-data/chart-locker-tilecache'], {
    source: '/media/Chart Locker SSD',
    ifMissing: 'abort'
  })
  await plugin.stop()
})

test('start reports an unavailable configured external cache path without silently falling back', async () => {
  const record = managerRecord()
  const manager = fakeManager({ record })
  manager.ensureRunning = async (_name, _config, options) => {
    await options?.onVolumeIssue?.({
      containerPath: '/signalk-data/chart-locker-tilecache',
      source: '/media/offline-drive/cache',
      action: 'aborted',
      reason: 'required host path is missing'
    })
    throw new Error('required host path is missing')
  }
  setContainerManager(manager)
  const app = fakeApp()
  const plugin = createPlugin(app as never)

  await plugin.start({ advanced: { cacheVolumeSource: '/media/offline-drive/cache' } }, () => {})

  assert.ok(app.errors.some((message) => message.includes('/media/offline-drive/cache')))
  // The remedy is physical, so the generic unavailable line must not replace it in the status slot.
  const slot = statusSlot(app)
  assert.equal(slot?.type, 'error')
  assert.match(slot!.message, /External tile cache path is unavailable: \/media\/offline-drive\/cache/)
  // The manager says which case it is: a path that does not exist, or one a containerized Signal K
  // could not see. The remedy differs, so its reason reaches the operator.
  assert.match(slot!.message, /required host path is missing/)
  assert.doesNotMatch(slot!.message, /Tilecache container unavailable/)
  assert.deepEqual(record.stopped, [TILECACHE_CONTAINER_NAME])
  await plugin.stop()
})

test('start migrates legacy cache limits accepted before 0.4.3', async () => {
  for (const [storedCap, storedBudget, expectedCap] of [[2, 9, 4], [100, 50, 32]]) {
    const record = managerRecord()
    setContainerManager(fakeManager({ record, address: null }))
    const app = fakeApp()
    const plugin = createPlugin(app as never)

    await plugin.start({ tileCache: { cacheCapGiB: storedCap, regionsBudgetGiB: storedBudget } }, () => {})

    assert.deepEqual(app.errors, [])
    assert.equal(record.ensured.length, 1)
    assert.equal(record.ensured[0]?.config.env?.TILECACHE_CAP_BYTES, String(expectedCap * 1024 ** 3))
    await plugin.stop()
  }
})

test('stop with no prior start and a manager present is a clean no-op', async () => {
  const record = managerRecord()
  setContainerManager(fakeManager({ record }))
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  await assert.doesNotReject(async () => { await plugin.stop() })
  assert.deepEqual(record.stopped, [])
})

test('schema() cap field is integer with fixed maximum 32, minimum 4, and default >= 4', () => {
  const plugin = createPlugin(fakeApp() as never)
  const schema = typeof plugin.schema === 'function' ? plugin.schema() : plugin.schema
  const props = (schema as { properties: Record<string, { properties: Record<string, unknown> }> }).properties
  const cap = props.tileCache.properties.cacheCapGiB as {
    type: string
    maximum: number
    minimum: number
    default: number
    multipleOf: number
  }
  assert.equal(cap.type, 'integer')
  assert.equal(cap.maximum, 32)
  assert.equal(cap.minimum, 4)
  assert.ok(cap.default >= 4, 'default must be at least 4')
  assert.equal(cap.default % 4, 0, 'default must be a multiple of 4')
  assert.equal(cap.multipleOf, 1)
})

test('plugin exposes uiSchema with a range widget on the cap field', () => {
  const plugin = createPlugin(fakeApp() as never)
  const ui = (plugin as unknown as { uiSchema: Record<string, Record<string, { 'ui:widget': string }>> }).uiSchema
  assert.ok(ui != null, 'uiSchema must be present')
  assert.equal(ui.tileCache.cacheCapGiB['ui:widget'], 'range')
})

test('stop calls the navigation.position unsubscribe returned by streambundle', async () => {
  setContainerManager(fakeManager())
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  await plugin.start({}, () => {})
  assert.equal(app.positionUnsubCalled, false)
  await plugin.stop()
  assert.equal(app.positionUnsubCalled, true)
})

test('start registers the tilecache with the update service exactly once', async () => {
  const updates = updatesRecord()
  setContainerManager(fakeManager({ updates }))
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  await plugin.start({}, () => {})
  assert.equal(updates.registered.length, 1)
  const reg = updates.registered[0]
  assert.equal(reg.pluginId, PLUGIN_ID)
  assert.equal(reg.containerName, TILECACHE_CONTAINER_NAME)
  assert.equal(reg.image, DEFAULT_TILECACHE_IMAGE)
  assert.equal(reg.currentTag(), DEFAULT_TILECACHE_TAG)
  // The version source must be the exact sentinel built for this plugin's public repo, and the
  // GitHub source factory must be asked for that repo and no other.
  assert.deepEqual([...updates.sentinels.keys()], ['NearlCrews/signalk-chart-locker'])
  assert.strictEqual(reg.versionSource, updates.sentinels.get('NearlCrews/signalk-chart-locker'))
  // The detached initial check runs so the badge populates without waiting for the scheduled check.
  assert.deepEqual(updates.checked, [PLUGIN_ID])
  await plugin.stop()
})

test('the registration currentTag reflects a trimmed configured image tag', async () => {
  const updates = updatesRecord()
  setContainerManager(fakeManager({ updates }))
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  await plugin.start({ advanced: { imageTag: ' v9.9.9 ' } }, () => {})
  assert.equal(updates.registered.length, 1)
  assert.equal(updates.registered[0].currentTag(), 'v9.9.9')
  await plugin.stop()
})

test('start migrates a skipped-release schema default to the current container image', async () => {
  const updates = updatesRecord()
  const record = managerRecord()
  setContainerManager(fakeManager({ updates, record, address: null }))
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  await plugin.start({ advanced: { imageTag: ' v0.1.0 ' } }, () => {})
  assert.equal(record.ensured[0]?.config.tag, DEFAULT_TILECACHE_TAG)
  assert.equal(updates.registered[0]?.currentTag(), DEFAULT_TILECACHE_TAG)
  await plugin.stop()
})

test('start completes against an older manager with no update service', async () => {
  setContainerManager(fakeManager())
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  await assert.doesNotReject(async () => { await plugin.start({}, () => {}) })
  await plugin.stop()
})

test('stop cancels startup when the container manager never becomes ready', async () => {
  const manager = fakeManager()
  manager.whenReady = async () => await new Promise<void>(() => {})
  setContainerManager(manager)
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  const starting = plugin.start({}, () => {})
  await new Promise((resolve) => setImmediate(resolve))
  const stopping = plugin.stop()
  await Promise.all([starting, stopping])
  assert.equal(app.errors.some((message) => message.includes('startup timeout')), false)
})

test('stop aborts an in-flight startup container fetch instead of waiting for its timeout', async (t) => {
  setContainerManager(fakeManager({ address: '127.0.0.1:8080' }))
  const app = fakeApp()
  let started: (() => void) | undefined
  const healthStarted = new Promise<void>((resolve) => { started = resolve })
  let aborted = false
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (!url.endsWith('/health')) throw new Error(`unexpected fetch ${url}`)
    started?.()
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true
        reject(new DOMException('Aborted', 'AbortError'))
      }, { once: true })
    })
  })
  const plugin = createPlugin(app as never)
  const starting = plugin.start({}, () => {})
  await healthStarted
  const beganStopping = Date.now()
  const stopping = plugin.stop()
  await Promise.all([starting, stopping])
  assert.equal(aborted, true)
  assert.ok(Date.now() - beganStopping < 1000)
})

test('a throwing update-service register does not break start', async () => {
  // The real update service never throws on validation: it logs and returns, so this exercises only
  // the plugin's defensive try/catch around register. The container still launches, and doStart
  // completes to its final status.
  const updates = updatesRecord()
  setContainerManager(fakeManager({ updates, throwsOn: ['register'] }))
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  await assert.doesNotReject(async () => { await plugin.start({}, () => {}) })
  assert.deepEqual(updates.registered, [])
  assert.deepEqual(updates.checked, [])
  assert.ok(app.status.some(s => s.startsWith('Tilecache container unavailable')), 'doStart must reach its final tilecache status')
  await plugin.stop()
})

test('stop after start unregisters the update service', async () => {
  const updates = updatesRecord()
  setContainerManager(fakeManager({ updates }))
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  await plugin.start({}, () => {})
  await plugin.stop()
  assert.deepEqual(updates.unregistered, [PLUGIN_ID])
})

test('a failed container launch skips update-service registration', async () => {
  const updates = updatesRecord()
  setContainerManager(fakeManager({ updates, throwsOn: ['ensureRunning'] }))
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  await plugin.start({}, () => {})
  assert.deepEqual(updates.registered, [])
  await plugin.stop()
})

test('stop without a prior start does not unregister', async () => {
  const updates = updatesRecord()
  setContainerManager(fakeManager({ updates }))
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  await plugin.stop()
  assert.deepEqual(updates.unregistered, [])
})

test('startup marks a saved region for re-download when its cache pins disappeared', async (t) => {
  setContainerManager(fakeManager({ address: '127.0.0.1:8080' }))
  const app = fakeApp()
  const { addRegion, loadRegionsStore } = await import('../src/runtime/regions-store.js')
  addRegion(app.getDataDirPath(), {
    id: 'region-1',
    name: 'Offline area',
    bbox: [-1, -1, 1, 1],
    sourceIds: ['source'],
    minzoom: 1,
    maxzoom: 2,
    createdAt: 1,
    lastDownloadedAt: 2,
    bytes: 100,
    status: 'ready'
  })
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input)
    if (url.endsWith('/health')) return new Response(JSON.stringify({ status: 'ok' }), { status: 200 })
    if (url.endsWith('/config')) return new Response(null, { status: 204 })
    if (url.endsWith('/cache/regions')) return new Response(JSON.stringify({ regions: {} }), { status: 200 })
    throw new Error(`unexpected fetch ${url}`)
  })
  const plugin = createPlugin(app as never)
  await plugin.start({}, () => {})
  const region = loadRegionsStore(app.getDataDirPath()).regions[0]!
  assert.equal(region.status, 'needs-redownload')
  assert.equal(region.bytes, 0)
  await plugin.stop()
})

// The shared catalog marks a time-dynamic source with maxAgeSeconds, and a cache must never store one
// ahead of time. Automatic warming is the one selection the plugin owns across restarts, so startup is
// where a source that gained a lifetime, or left the catalog, stops being warmed.
test('startup drops automatic sources the catalog no longer allows to be cached', async (t) => {
  setContainerManager(fakeManager({ address: '127.0.0.1:8080' }))
  const app = fakeApp()
  const { loadRegionsStore, saveRegionsStore, DEFAULT_REGIONS_STORE } = await import('../src/runtime/regions-store.js')
  const { CHART_SOURCES } = await import('signalk-chart-sources')
  const timeDynamic = CHART_SOURCES.find((source) => source.maxAgeSeconds !== undefined)
  assert.ok(timeDynamic, 'the catalog must still carry at least one time-dynamic source')
  saveRegionsStore(app.getDataDirPath(), {
    ...DEFAULT_REGIONS_STORE,
    positionWarm: { ...DEFAULT_REGIONS_STORE.positionWarm, sources: ['basemap', timeDynamic.id, 'left-the-catalog'] }
  })
  t.mock.method(globalThis, 'fetch', tilecacheFetch(true))
  const plugin = createPlugin(app as never)
  await plugin.start({}, () => {})
  try {
    assert.deepEqual(loadRegionsStore(app.getDataDirPath()).positionWarm.sources, ['basemap'])
  } finally {
    await plugin.stop()
  }
})

test('startup refreshes durable terminal region bytes from authoritative cache totals', async (t) => {
  setContainerManager(fakeManager({ address: '127.0.0.1:8080' }))
  const app = fakeApp()
  const { addRegion, loadRegionsStore } = await import('../src/runtime/regions-store.js')
  addRegion(app.getDataDirPath(), {
    id: 'region-authoritative',
    name: 'Offline area',
    bbox: [-1, -1, 1, 1],
    sourceIds: ['source'],
    minzoom: 1,
    maxzoom: 2,
    createdAt: 1,
    lastDownloadedAt: 2,
    bytes: 100,
    status: 'ready'
  })
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input)
    if (url.endsWith('/health')) return Response.json({ status: 'ok' })
    if (url.endsWith('/config')) return new Response(null, { status: 204 })
    if (url.endsWith('/cache/regions')) return Response.json({ regions: { 'region-authoritative': 55 } })
    throw new Error(`unexpected fetch ${url}`)
  })
  const plugin = createPlugin(app as never)
  await plugin.start({}, () => {})
  try {
    const region = loadRegionsStore(app.getDataDirPath()).regions[0]!
    assert.equal(region.status, 'ready')
    assert.equal(region.bytes, 55)
  } finally {
    await plugin.stop()
  }
})

test('startup re-probes health after a successful configuration push', async (t) => {
  setContainerManager(fakeManager({ address: '127.0.0.1:8080' }))
  const app = fakeApp()
  let healthCalls = 0
  let configToken: string | null = null
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/health')) {
      healthCalls++
      return healthCalls === 1
        ? new Response('{}', { status: 503 })
        : Response.json({ status: 'ok' })
    }
    if (url.endsWith('/config')) {
      configToken = (init?.headers as Record<string, string>)['x-tilecache-token'] ?? null
      return new Response(null, { status: 204 })
    }
    if (url.endsWith('/cache/regions')) return Response.json({ regions: {} })
    throw new Error(`unexpected fetch ${url}`)
  })
  const plugin = createPlugin(app as never)
  await plugin.start({}, () => {})
  try {
    // Three probes: the warm-adoption probe (failing, so nothing is adopted), the startup probe,
    // and the post-push re-probe this test exists to pin.
    assert.equal(healthCalls, 3)
    assert.ok(configToken)
    assert.ok(app.status.some((status) => status.includes('; ready.')))
  } finally {
    await plugin.stop()
  }
})

test('a configuration rejection takes priority over an earlier failed startup health probe', async (t) => {
  setContainerManager(fakeManager({ address: '127.0.0.1:31001' }))
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input)
    if (url.endsWith('/health')) return Response.json({}, { status: 503 })
    if (url.endsWith('/config')) return Response.json({ error: 'source configuration rejected' }, { status: 400 })
    if (url.endsWith('/cache/regions')) return Response.json({ regions: {} })
    throw new Error(`unexpected fetch ${url}`)
  })
  const app = fakeApp()
  const plugin = createPlugin(app as never, { hostHealthMonitorIntervalMs: 60_000 })

  await plugin.start({}, () => {})
  try {
    assert.ok(app.status.some((status) => status.includes('configuration push failed')))
  } finally {
    await plugin.stop()
  }
})

test('host-side recovery recreates the container, re-resolves its port, and restores configuration', async (t) => {
  const record = managerRecord()
  const manager = fakeManager({ record })
  let address: string | null = '127.0.0.1:31001'
  let firstAddressHealthCalls = 0
  let configPushes = 0
  manager.resolveContainerAddress = async () => address
  manager.recreate = async (name, config) => {
    record.recreated.push({ name, config })
    address = '127.0.0.1:31002'
  }
  manager.stop = async (name) => { record.stopped.push(name); address = null }
  setContainerManager(manager)
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input)
    if (url.endsWith('/health')) {
      if (url.includes('31002')) return Response.json({ status: 'ok' })
      firstAddressHealthCalls++
      return firstAddressHealthCalls <= 2
        ? Response.json({ status: 'ok' })
        : Response.json({}, { status: 503 })
    }
    if (url.endsWith('/config')) {
      configPushes++
      return new Response(null, { status: 204 })
    }
    if (url.endsWith('/cache/regions')) return Response.json({ regions: {} })
    throw new Error(`unexpected fetch ${url}`)
  })
  const app = fakeApp()
  const plugin = createPlugin(app as never, FAST_RECOVERY)

  await plugin.start({}, () => {})
  try {
    await waitUntil(() => record.recreated.length >= 1 && configPushes >= 2)

    assert.equal(record.recreated.length, 1)
    assert.equal(record.recreated[0]?.name, TILECACHE_CONTAINER_NAME)
    assert.equal(configPushes, 2)
    assert.ok(app.status.some((status) => status.includes('; ready.')))
  } finally {
    await plugin.stop()
  }
  assert.deepEqual(record.stopped, [TILECACHE_CONTAINER_NAME])
})

test('an initially unconfigured but reachable container is restored by host monitoring', async (t) => {
  const record = managerRecord()
  const manager = fakeManager({ record, address: '127.0.0.1:31001' })
  setContainerManager(manager)
  let healthCalls = 0
  let configPushes = 0
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input)
    if (url.endsWith('/health')) {
      healthCalls++
      return healthCalls === 1
        ? Response.json({}, { status: 503 })
        : Response.json({ status: 'ok' })
    }
    if (url.endsWith('/config')) {
      configPushes++
      return configPushes === 1
        ? Response.json({ error: 'port forward unavailable' }, { status: 400 })
        : new Response(null, { status: 204 })
    }
    if (url.endsWith('/cache/regions')) return Response.json({ regions: {} })
    throw new Error(`unexpected fetch ${url}`)
  })
  const app = fakeApp()
  const plugin = createPlugin(app as never, FAST_RECOVERY)

  await plugin.start({}, () => {})
  try {
    await waitUntil(() => configPushes >= 2)

    assert.equal(configPushes, 2)
    assert.equal(record.recreated.length, 0)
    assert.ok(app.status.some((status) => status.includes('; ready.')))
  } finally {
    await plugin.stop()
  }
})

test('an out-of-band configuration loss keeps public tile routes unavailable when restore fails', async (t) => {
  setContainerManager(fakeManager({ address: '127.0.0.1:31001' }))
  let healthCalls = 0
  let configPushes = 0
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input)
    if (url.endsWith('/health')) {
      healthCalls++
      return Response.json({ status: 'ok', configured: healthCalls <= 2 })
    }
    if (url.endsWith('/config')) {
      configPushes++
      return configPushes === 1
        ? new Response(null, { status: 204 })
        : Response.json({ error: 'source restore rejected' }, { status: 400 })
    }
    if (url.endsWith('/cache/regions')) return Response.json({ regions: {} })
    throw new Error(`unexpected fetch ${url}`)
  })
  const app = fakeApp()
  const plugin = createPlugin(app as never, { ...FAST_RECOVERY, hostHealthRecoveryCooldownMs: 60_000 })
  const { router, ready } = readinessRouter()
  plugin.registerWithRouter?.(router as never)

  await plugin.start({}, () => {})
  try {
    await waitUntil(() => configPushes >= 2)
    await waitUntil(() => app.status.some((message) => message.includes('automatic host-side recovery failed')))

    assert.equal(configPushes, 2)
    assert.equal(ready(), 503)
    assert.ok(app.status.some((message) => message.includes('automatic host-side recovery failed')))
  } finally {
    await plugin.stop()
  }
})

test('a pending timed-out recovery recreation suppresses duplicate recreations', async (t) => {
  const record = managerRecord()
  const manager = fakeManager({ record, address: '127.0.0.1:31001' })
  manager.recreate = async (name, config) => {
    record.recreated.push({ name, config })
    await new Promise<void>(() => {})
  }
  setContainerManager(manager)
  t.mock.method(globalThis, 'fetch', recoveryFetch())
  const plugin = createPlugin(fakeApp() as never, { ...FAST_RECOVERY, managerOperationTimeoutMs: 10 })

  await plugin.start({}, () => {})
  try {
    await waitUntil(() => record.recreated.length > 0)
    await new Promise((resolve) => setTimeout(resolve, 50))

    assert.equal(record.recreated.length, 1)
  } finally {
    await plugin.stop()
  }
})

test('schema includes the reverse-geocoding egress control enabled by default', () => {
  const plugin = createPlugin(fakeApp() as never)
  const schema = typeof plugin.schema === 'function' ? plugin.schema() : plugin.schema
  const advanced = (schema as { properties: { advanced: { properties: Record<string, { default?: unknown }> } } }).properties.advanced.properties
  assert.equal(advanced.geocodingEnabled?.default, true)
})

test('schema leaves imageTag blank so the runtime fallback advances with the plugin version', async () => {
  const record = managerRecord()
  setContainerManager(fakeManager({ record, address: null }))
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  const schema = typeof plugin.schema === 'function' ? plugin.schema() : plugin.schema
  const advanced = (schema as { properties: { advanced: { properties: Record<string, { default?: unknown }> } } }).properties.advanced.properties
  assert.equal(advanced.imageTag?.default, '')
  await plugin.start({ advanced: { imageTag: '' } }, () => {})
  assert.equal(record.ensured[0]?.config.tag, DEFAULT_TILECACHE_TAG)
  await plugin.stop()
})

test('repeated start cleans up the previous position subscription before replacing it', async () => {
  setContainerManager(fakeManager({ address: null }))
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  await plugin.start({}, () => {})
  assert.equal(app.positionUnsubCalls, 0)
  await plugin.start({}, () => {})
  assert.equal(app.positionUnsubCalls, 1)
  await plugin.stop()
  assert.equal(app.positionUnsubCalls, 2)
})

test('route reconciliation starts whether router registration happens before or after plugin start', async () => {
  for (const registerFirst of [true, false]) {
    const app = fakeApp()
    let starts = 0
    let stops = 0
    const plugin = createPlugin(app as never, {
      registerRegionsRoutes: (() => ({
        start () { starts++ },
        async stop () { stops++ }
      })) as never
    })
    const router = { use () {}, route () {}, get () {}, post () {}, delete () {} } as never
    if (registerFirst) plugin.registerWithRouter?.(router)
    await plugin.start({}, () => {})
    if (!registerFirst) plugin.registerWithRouter?.(router)
    assert.equal(starts, 1)
    await plugin.stop()
    assert.equal(stops, 1)
  }
})

test('registerWithRouter mounts the /api registrars through the route guard', async () => {
  const debugged: unknown[][] = []
  const app = Object.assign(fakeApp(), { debug: (...args: unknown[]) => { debugged.push(args) } })
  const plugin = createPlugin(app as never, {
    registerRegionsRoutes: ((router: RegionsRouter) => {
      router.post('/api/failing', async () => { throw new Error('unexpected failure') })
      return { start () {}, async stop () {} }
    }) as never
  })
  const { router, routes } = makeRegionsRouter()
  plugin.registerWithRouter?.(router as never)
  const { responded, res } = fakeRegionsRes()
  await routes.find((route) => route.path === '/api/failing')!.handler({ params: {}, body: null }, res)
  assert.deepEqual(responded, [{ status: 500, body: { error: 'internal error' } }])
  assert.ok(debugged.some((args) => args[0] === 'Chart Locker route failed:'))
})

test('admin recovery routes retain the container address when configuration fails while public tiles stay unavailable', async (t) => {
  setContainerManager(fakeManager({ address: '127.0.0.1:8080' }))
  const app = fakeApp()
  let adminAddress: (() => string | null) | undefined
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input)
    if (url.endsWith('/health')) return Response.json({ status: 'ok' })
    if (url.endsWith('/config')) return Response.json({ error: 'pinned bytes exceed cap' }, { status: 400 })
    if (url.endsWith('/cache/regions')) return Response.json({ regions: {} })
    throw new Error(`unexpected fetch ${url}`)
  })
  const plugin = createPlugin(app as never, {
    registerRegionsRoutes: ((_router: unknown, _app: unknown, getAddress: () => string | null) => {
      adminAddress = getAddress
      return { start () {}, async stop () {} }
    }) as never
  })
  const { router, ready } = readinessRouter()
  plugin.registerWithRouter?.(router as never)
  await plugin.start({}, () => {})
  try {
    assert.equal(adminAddress?.(), '127.0.0.1:8080')
    assert.equal(ready(), 503)
  } finally {
    await plugin.stop()
  }
})

test('a running configured tilecache serves tiles while the container reconcile is still pending', async (t) => {
  const { record, plugin, ready, release: releaseEnsure } = lifecyclePlugin(t, { gate: 'complete' })
  const starting = plugin.start({}, () => {})
  try {
    await waitUntil(() => ready() === 200)
    // The reconcile has not completed, so tiles are being served by the adopted previous-session
    // container, not by a fresh launch.
    assert.equal(record.ensured.length, 0)
  } finally {
    releaseEnsure()
    await starting
    await plugin.stop()
  }
})

test('a running but unconfigured tilecache is adopted for admin routes only, not tile serving', async (t) => {
  let adminAddress: (() => string | null) | undefined
  const { record, plugin, ready, release: releaseEnsure } = lifecyclePlugin(t, {
    configured: false,
    gate: 'complete',
    deps: {
      registerRegionsRoutes: ((_router: unknown, _app: unknown, getAddress: () => string | null) => {
        adminAddress = getAddress
        return { start () {}, async stop () {} }
      }) as never
    }
  })
  const starting = plugin.start({}, () => {})
  try {
    await waitUntil(() => adminAddress?.() === '127.0.0.1:8080')
    // An unconfigured container must not serve public tiles until the configuration push lands.
    assert.equal(ready(), 503)
    assert.equal(record.ensured.length, 0)
    releaseEnsure()
    await starting
    await waitUntil(() => ready() === 200)
  } finally {
    releaseEnsure()
    await plugin.stop()
  }
})

test('warm adoption is rolled back when the container reconcile fails', async (t) => {
  const { record, app, plugin, ready, release: failEnsure } = lifecyclePlugin(t, { gate: 'fail' })
  const starting = plugin.start({}, () => {})
  try {
    await waitUntil(() => ready() === 200)
    failEnsure()
    await starting
    // A failed reconcile ends in the same disabled state as before warm adoption existed.
    assert.equal(ready(), 503)
    assert.ok(app.status.some((status) => status.startsWith('Tilecache container unavailable')))
  } finally {
    failEnsure()
    await plugin.stop()
  }
  // Serving state rolls back, ownership does not: the adopted container is still running under
  // restart: unless-stopped, so stopping the plugin has to stop it rather than strand it.
  assert.deepEqual(record.stopped, [TILECACHE_CONTAINER_NAME])
})

test('a container adopted at startup is stopped even when the plugin never launched one', async (t) => {
  const { record, plugin, ready, release: failEnsure } = lifecyclePlugin(t, { gate: 'fail' })
  const starting = plugin.start({}, () => {})
  await waitUntil(() => ready() === 200)
  failEnsure()
  await starting
  // The launch path never ran to completion, so nothing was ensured, yet a container by this
  // plugin's fixed name is demonstrably running: adoption resolved its address and probed it.
  assert.deepEqual(record.ensured, [])
  assert.deepEqual(record.stopped, [])

  await plugin.stop()

  assert.deepEqual(record.stopped, [TILECACHE_CONTAINER_NAME])
})

test('a start aborted during warm adoption still stops the adopted container', async (t) => {
  let releaseProbe!: () => void
  let probeStarted = false
  const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve })
  const { record, plugin } = lifecyclePlugin(t, {
    fetch: async (input) => {
      const url = String(input)
      if (url.endsWith('/health')) {
        probeStarted = true
        await probeGate
        return Response.json({ status: 'ok', configured: true })
      }
      if (url.endsWith('/config')) return new Response(null, { status: 204 })
      if (url.endsWith('/cache/regions')) return Response.json({ regions: {} })
      throw new Error(`unexpected fetch ${url}`)
    }
  })
  const starting = plugin.start({}, () => {})
  // Stop only once doStart is genuinely parked inside the adoption probe, so the abort lands on the
  // checkpoint that follows it rather than after the whole start has run.
  await waitUntil(() => probeStarted)
  const stopping = plugin.stop()
  releaseProbe()
  await starting
  await stopping
  // doStart returns at the abort checkpoint right after the adoption probe, so the launch path never
  // ran. The container it found is still this plugin's to stop.
  assert.deepEqual(record.ensured, [])
  assert.deepEqual(record.stopped, [TILECACHE_CONTAINER_NAME])
})

test('the early warm-adoption status does not blame a PMTiles plugin that is not installed', async (t) => {
  const { app, plugin, ready, release: releaseEnsure } = lifecyclePlugin(t, { gate: 'complete' })
  const starting = plugin.start({}, () => {})
  try {
    await waitUntil(() => ready() === 200)
    // Chart discovery has not answered yet at this point. Reporting the third-party conflict here
    // told operators to disable signalk-pmtiles-plugin on installs that never had it.
    assert.ok(app.slotWrites.length > 0)
    for (const write of app.slotWrites) assert.doesNotMatch(write.message, /signalk-pmtiles-plugin is enabled/)
    assert.ok(app.status.some((status) => status.startsWith('Tilecache at 127.0.0.1:8080;')))
  } finally {
    releaseEnsure()
    await starting
    await plugin.stop()
  }
})

test('an ungatable server reports the unavailable management API instead of a ready status', async () => {
  const record = managerRecord()
  setContainerManager(fakeManager({ record, address: null }))
  const app = fakeApp()
  // A server that provides an incomplete root router: the three /api registrars fail closed and unmount,
  // which used to leave the plugin reporting a healthy state while every panel request answered 404.
  const ungatable = { ...app }
  const plugin = createPlugin(ungatable as never)
  plugin.registerWithRouter?.({ get () {}, post () {}, delete () {} } as never)
  await plugin.start({}, () => {})
  try {
    const slot = statusSlot(app)
    assert.equal(slot?.type, 'error')
    assert.match(slot!.message, /management API could not be admin-gated on this server/)
  } finally {
    await plugin.stop()
  }
})

test('teardown remains best effort when discovery and region cleanup reject', async () => {
  const app = fakeApp()
  let discoveryStops = 0
  let regionStops = 0
  const plugin = createPlugin(app as never, {
    startDiscovery: (async () => ({
      async rescan () {},
      async stop () { discoveryStops++; throw new Error('discovery stop failed') }
    })) as never,
    registerRegionsRoutes: (() => ({
      start () {},
      async stop () { regionStops++; throw new Error('regions stop failed') }
    })) as never
  })
  plugin.registerWithRouter?.({ use () {}, route () {}, get () {}, post () {}, delete () {} } as never)
  await plugin.start({}, () => {})
  await assert.doesNotReject(async () => { await plugin.stop() })
  assert.equal(discoveryStops, 1)
  assert.equal(regionStops, 1)
})

test('a never-settling container launch is bounded and a later completion is stopped', async () => {
  const record = managerRecord()
  const manager = fakeManager({ record, address: null })
  let completeLaunch!: () => void
  manager.ensureRunning = (name, config) => {
    record.ensured.push({ name, config })
    return new Promise<void>((resolve) => { completeLaunch = resolve })
  }
  setContainerManager(manager)
  const app = fakeApp()
  const plugin = createPlugin(app as never, { managerOperationTimeoutMs: 10 })

  await plugin.start({}, () => {})
  assert.equal(record.stopped.length, 0)
  completeLaunch()
  const deadline = Date.now() + 1000
  while (record.stopped.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(record.stopped, [TILECACHE_CONTAINER_NAME])
  await plugin.stop()
})

test('address resolution and teardown manager calls are independently bounded', async () => {
  {
    const record = managerRecord()
    const manager = fakeManager({ record })
    manager.resolveContainerAddress = async () => await new Promise<string | null>(() => {})
    setContainerManager(manager)
    const plugin = createPlugin(fakeApp() as never, { managerOperationTimeoutMs: 10 })
    await plugin.start({}, () => {})
    await plugin.stop()
    assert.deepEqual(record.stopped, [TILECACHE_CONTAINER_NAME])
  }

  {
    const record = managerRecord()
    const manager = fakeManager({ record, address: null })
    manager.stop = async (name) => {
      record.stopped.push(name)
      await new Promise<void>(() => {})
    }
    setContainerManager(manager)
    const plugin = createPlugin(fakeApp() as never, { managerOperationTimeoutMs: 10 })
    await plugin.start({}, () => {})
    const started = Date.now()
    await plugin.stop()
    assert.ok(Date.now() - started < 1000)
    assert.deepEqual(record.stopped, [TILECACHE_CONTAINER_NAME])
  }
})

test('a teardown stop does not clear an older cleanup and let the next start race it', async (t) => {
  const record = managerRecord()
  const manager = fakeManager({ record, address: '127.0.0.1:8080' })
  let releaseEnsure!: () => void
  let ensureCalls = 0
  const ensureGate = new Promise<void>((resolve) => { releaseEnsure = resolve })
  manager.ensureRunning = async (name, config) => {
    ensureCalls++
    await ensureGate
    record.ensured.push({ name, config })
  }
  setContainerManager(manager)
  t.mock.method(globalThis, 'fetch', tilecacheFetch(true))
  const app = fakeApp()
  const plugin = createPlugin(app as never, { managerOperationTimeoutMs: 20 })
  try {
    // The launch outlives its own timeout, so a late cleanup is scheduled to stop whatever it
    // eventually creates, and stays outstanding while the launch itself is still in flight.
    await plugin.start({}, () => {})
    assert.equal(ensureCalls, 1)
    // The teardown stop must be absorbed into that outstanding cleanup rather than replacing it. A
    // replacement clears the slot as soon as the stop settles, and the start below would then launch
    // a container the older cleanup goes on to stop.
    await plugin.stop()

    await plugin.start({}, () => {})
    assert.equal(ensureCalls, 1, 'the newer start must not launch while a cleanup is outstanding')
  } finally {
    releaseEnsure()
    await plugin.stop()
  }
})

test('a pending late cleanup suppresses a newer launch of the fixed container name', async () => {
  const record = managerRecord()
  const manager = fakeManager({ record, address: null })
  manager.ensureRunning = (name, config) => {
    record.ensured.push({ name, config })
    return new Promise<void>(() => {})
  }
  setContainerManager(manager)
  const app = fakeApp()
  const plugin = createPlugin(app as never, { managerOperationTimeoutMs: 10 })
  await plugin.start({}, () => {})
  await plugin.start({}, () => {})
  assert.equal(record.ensured.length, 1)
  await plugin.stop()
})

test('host-side recovery restores the scroll retention saved since startup, not the startup value', async (t) => {
  const record = managerRecord()
  const manager = fakeManager({ record })
  let address: string | null = '127.0.0.1:31001'
  let hostFails = false
  const pushedTtls: unknown[] = []
  manager.resolveContainerAddress = async () => address
  manager.recreate = async (name, config) => {
    record.recreated.push({ name, config })
    address = '127.0.0.1:31002'
  }
  setContainerManager(manager)
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/health')) {
      return hostFails && url.includes('31001')
        ? Response.json({}, { status: 503 })
        : Response.json({ status: 'ok', configured: true })
    }
    if (url.endsWith('/config')) {
      pushedTtls.push((JSON.parse(String(init?.body)) as { scrollTtlSecs: unknown }).scrollTtlSecs)
      return new Response(null, { status: 204 })
    }
    if (url.endsWith('/cache/regions')) return Response.json({ regions: {} })
    throw new Error(`unexpected fetch ${url}`)
  })
  const app = fakeApp()
  const plugin = createPlugin(app as never, FAST_RECOVERY)

  await plugin.start({}, () => {})
  try {
    assert.deepEqual(pushedTtls, [30 * 86_400])
    // POST /api/cache/config persists a new retention while the plugin runs. Zero turns age-based
    // removal off, so a recreate seeded with the startup value would sweep tiles the operator kept.
    const { mutateRegionsStore } = await import('../src/runtime/regions-store.js')
    mutateRegionsStore(app.getDataDirPath(), (store) => { store.cacheScrollTtlDays = 0 })
    hostFails = true
    await waitUntil(() => record.recreated.length >= 1 && pushedTtls.length >= 2)

    assert.equal(record.recreated[0]?.config.env?.TILECACHE_SCROLL_TTL_SECS, '0')
    assert.equal(pushedTtls[1], 0)
  } finally {
    await plugin.stop()
  }
})

test('a recovery that leaves no resolvable address is reported as an error with its remedy', async (t) => {
  const record = managerRecord()
  const manager = fakeManager({ record })
  let address: string | null = '127.0.0.1:31001'
  manager.resolveContainerAddress = async () => address
  manager.recreate = async (name, config) => {
    record.recreated.push({ name, config })
    address = null
  }
  setContainerManager(manager)
  t.mock.method(globalThis, 'fetch', recoveryFetch())
  const app = fakeApp()
  const plugin = createPlugin(app as never, FAST_RECOVERY)

  await plugin.start({}, () => {})
  try {
    await waitUntil(() => statusSlot(app)?.type === 'error')
    // With no address the monitor has nothing left to probe, so nothing retries until a restart. The
    // slot has to say so, rather than fall back to the generic unavailable line as a plain status.
    const slot = statusSlot(app)
    assert.match(slot!.message, /recovery failed: container address did not resolve after restart/)
    assert.match(slot!.message, /Restart Chart Locker/)
    assert.equal(record.recreated.length, 1)
  } finally {
    await plugin.stop()
  }
})

test('a region-state write failure at startup does not fail the plugin start', async (t) => {
  setContainerManager(fakeManager({ address: '127.0.0.1:8080' }))
  const app = fakeApp()
  const dataDir = app.getDataDirPath()
  const { addRegion, loadRegionsStore } = await import('../src/runtime/regions-store.js')
  addRegion(dataDir, {
    id: 'region-1',
    name: 'Offline area',
    bbox: [-1, -1, 1, 1],
    sourceIds: ['basemap'],
    minzoom: 1,
    maxzoom: 2,
    createdAt: 1,
    lastDownloadedAt: 2,
    bytes: 100,
    status: 'ready'
  })
  t.mock.method(globalThis, 'fetch', tilecacheFetch(true))
  let attempts = 0
  // A full disk refuses the write the same way on every platform. Directory modes would not: Windows
  // ignores them for folders and root ignores them everywhere.
  const plugin = createPlugin(app as never, {
    mutateRegionsStore: () => {
      attempts++
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
    }
  })
  try {
    await plugin.start({}, () => {})
    assert.equal(attempts, 1)
    assert.ok(!app.errors.some((message) => message.includes('Startup failed')), app.errors.join('\n'))
    assert.match(statusSlot(app)?.message ?? '', /; ready\./)
    assert.equal(loadRegionsStore(dataDir).regions[0]?.status, 'ready')
  } finally {
    await plugin.stop()
  }
})

test('a start after a stop during startup reports Starting again rather than deduplicating it', async () => {
  const manager = fakeManager()
  manager.whenReady = async () => await new Promise<void>(() => {})
  setContainerManager(manager)
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  const first = plugin.start({}, () => {})
  await new Promise((resolve) => setImmediate(resolve))
  await Promise.all([first, plugin.stop()])
  // The server writes its own Stopped into the slot, so the slot no longer holds what this plugin last
  // wrote, and the next Starting must reach it.
  const second = plugin.start({}, () => {})
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(app.status.filter((message) => message === 'Starting...'), ['Starting...', 'Starting...'])
  await Promise.all([second, plugin.stop()])
})

test('a container callback that fires after stop does not write the status slot', async () => {
  const manager = fakeManager()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let volumeIssueReported!: () => void
  const reported = new Promise<void>((resolve) => { volumeIssueReported = resolve })
  manager.ensureRunning = async (_name, _config, options) => {
    await gate
    await options?.onVolumeIssue?.({
      containerPath: '/signalk-data/chart-locker-tilecache',
      source: '/media/offline-drive/cache',
      action: 'aborted',
      reason: 'required host path is missing'
    })
    volumeIssueReported()
    throw new Error('required host path is missing')
  }
  setContainerManager(manager)
  const app = fakeApp()
  const plugin = createPlugin(app as never, { managerOperationTimeoutMs: 10 })
  await plugin.start({ advanced: { cacheVolumeSource: '/media/offline-drive/cache' } }, () => {})
  await plugin.stop()
  const writesAtStop = app.slotWrites.length
  // The launch outlived its timeout, so its volume callback arrives only now, after the server has
  // written Stopped into the slot.
  release()
  await reported
  assert.equal(app.slotWrites.length, writesAtStop)
})

test('a recovery that finds the external cache drive gone keeps the mount remedy in the status slot', async (t) => {
  const record = managerRecord()
  const manager = fakeManager({ record, address: '127.0.0.1:31001' })
  manager.recreate = async (name, config, options) => {
    record.recreated.push({ name, config })
    await options?.onVolumeIssue?.({
      containerPath: '/signalk-data/chart-locker-tilecache',
      source: '/media/offline-drive/cache',
      action: 'aborted',
      reason: 'Required host path /media/offline-drive/cache does not exist'
    })
    throw new Error('required host path is missing')
  }
  setContainerManager(manager)
  t.mock.method(globalThis, 'fetch', recoveryFetch())
  const app = fakeApp()
  const plugin = createPlugin(app as never, FAST_RECOVERY)

  await plugin.start({ advanced: { cacheVolumeSource: '/media/offline-drive/cache' } }, () => {})
  try {
    await waitUntil(() => record.recreated.length >= 1 && statusSlot(app)?.type === 'error')
    // The remedy is physical. A restart cannot help until the drive is back, so the recovery failure
    // must not replace the message that says to mount it.
    const slot = statusSlot(app)
    assert.match(slot!.message, /External tile cache path is unavailable: \/media\/offline-drive\/cache/)
    assert.doesNotMatch(slot!.message, /Restart Chart Locker to retry the tile cache/)
    assert.ok(record.stopped.includes(TILECACHE_CONTAINER_NAME))
  } finally {
    await plugin.stop()
  }
})

test('a retention change during a slow configuration push reaches the container last', async (t) => {
  setContainerManager(fakeManager({ address: '127.0.0.1:31001' }))
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let pushStarted!: () => void
  const configPushStarted = new Promise<void>((resolve) => { pushStarted = resolve })
  // The retention each request delivered, in the order the container finished receiving them. The
  // configuration push is held in flight, the way a slow container answers it.
  const received: Array<{ route: string, ttlSecs: unknown }> = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/health')) return Response.json({ status: 'ok', configured: true })
    if (url.endsWith('/config')) {
      const body = JSON.parse(String(init?.body)) as { scrollTtlSecs: unknown }
      pushStarted()
      await gate
      received.push({ route: '/config', ttlSecs: body.scrollTtlSecs })
      return new Response(null, { status: 204 })
    }
    if (url.endsWith('/cache/scroll-ttl')) {
      received.push({ route: '/cache/scroll-ttl', ttlSecs: (JSON.parse(String(init?.body)) as { ttlSecs: unknown }).ttlSecs })
      return new Response(null, { status: 204 })
    }
    if (url.endsWith('/cache/regions')) return Response.json({ regions: {} })
    throw new Error(`unexpected fetch ${url}`)
  })
  const app = fakeApp()
  const plugin = createPlugin(app as never)
  const { router, routes } = makeRegionsRouter()
  plugin.registerWithRouter?.(router as never)
  const cacheConfig = routes.find((route) => route.method === 'POST' && route.path === '/api/cache/config')!

  const started = plugin.start({}, () => {})
  try {
    await configPushStarted
    // The operator saves a new retention while the startup push is still on its way.
    const { responded, res } = fakeRegionsRes()
    const saved = cacheConfig.handler({ params: {}, body: { ttlDays: 7 } }, res)
    await new Promise((resolve) => setTimeout(resolve, 20))
    release()
    await Promise.all([started, saved])

    assert.equal(responded[0]?.status, 204)
    assert.deepEqual(received.at(-1), { route: '/cache/scroll-ttl', ttlSecs: 7 * 86_400 })
    assert.deepEqual(received.map((entry) => entry.route), ['/config', '/cache/scroll-ttl'])
  } finally {
    release()
    await plugin.stop()
  }
})

test('compatible settings saves retain the container and change limits through the live config', async t => {
  const { record, plugin } = lifecyclePlugin(t)
  await plugin.start({}, () => {})
  await plugin.stop({ reason: 'restart' })
  assert.deepEqual(record.stopped, [])
  await plugin.start({ tileCache: { cacheCapGiB: 8 } }, () => {})
  assert.equal(record.ensured.length, 2)
  assert.deepEqual(record.ensured[1]?.config, record.ensured[0]?.config)
  await plugin.stop()
  assert.deepEqual(record.stopped, [TILECACHE_CONTAINER_NAME])
})

test('a failed launch recovers after the manager becomes ready without another plugin start', async t => {
  const { record, plugin, ready } = lifecyclePlugin(t, { deps: { startupRetryMs: 10 } })
  setContainerManager(fakeManager({ throwsOn: ['ensureRunning'] }))
  await plugin.start({}, () => {})
  assert.equal(ready(), 503)
  setContainerManager(fakeManager({ record, address: '127.0.0.1:8080' }))
  await waitUntil(() => record.ensured.length === 1 && ready() === 200)
  await plugin.stop()
  assert.deepEqual(record.stopped, [TILECACHE_CONTAINER_NAME])
})
