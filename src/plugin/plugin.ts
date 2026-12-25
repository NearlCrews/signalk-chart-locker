/** The plugin factory: lifecycle that launches the tilecache container and registers chart providers. */

import type { Plugin, ServerAPI } from '@signalk/server-api'
import { PLUGIN_ID, PLUGIN_NAME, PLUGIN_DESCRIPTION, PLUGIN_MOUNT_PATH } from '../shared/plugin-id.js'
import { requireContainerManager, getContainerManager, ensureRuntimeReady, waitForManagerOperation, type ManagerOperationOutcome, type PluginErrorReporter } from '../runtime/container-manager.js'
import { TILECACHE_CONTAINER_NAME, TILECACHE_INTERNAL_PORT, DEFAULT_CACHE_CAP_GIB, PLUGIN_VERSION, buildTilecacheConfig, probeTilecacheHealth, probeTilecacheHealthStatus, registerTilecacheUpdates, unregisterTilecacheUpdates } from '../runtime/tilecache-container.js'
import { buildSourcePayload, createRetentionPushQueue, pushTilecacheConfig, type TilecacheConfigPushResult } from '../runtime/tilecache-config-push.js'
import { registerTileRoutes, type TileRouter } from '../http/tile-routes.js'
import { registerRegionsRoutes, type RegionsRouter, type RegionsRoutesHandle } from '../http/regions-routes.js'
import { registerCacheInfoRoute, type CacheInfoRouter } from '../http/cache-info-route.js'
import { ChartRegistry, registerChartProvider, registerChartRoutes, type ChartRouteApp } from '../charts/chart-registry.js'
import { type DiscoveryHandle, startDiscovery } from '../charts/discovery.js'
import { isThirdPartyPmtilesEnabled, THIRD_PARTY_PMTILES_PACKAGE, watchThirdPartyPmtilesEnabled, type MutualExclusionWatcher, type PmtilesProviderState } from '../charts/mutual-exclusion.js'
import { registerPmtilesServeRoute, type ServeRouter } from '../http/pmtiles-routes.js'
import { registerChartManagementRoutes, type ManagementRouter } from '../http/chart-management-routes.js'
import { OverrideStore } from '../charts/overrides.js'
import { isWarmableSource, warmableSourceIds, type SourceLookup } from '../charts/source-policy.js'
import { loadChartSources } from '../charts/chart-sources.js'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { readFreeGiB } from '../runtime/free-space.js'
import { CACHE_CAP_MAX_GIB, CACHE_CAP_MIN_GIB, deriveDefaultCapGiB } from '../shared/cache-cap.js'
import { createPositionWarmer, type PositionWarmer } from '../runtime/position-warmer.js'
import { loadRegionsStore, mutateRegionsStore, reconcilePositionWarmSources, createCachedRegionsLoader, POSITION_WARM_REGION_ID, positionWarmBudgetBytes, scrollTtlSecsFromDays } from '../runtime/regions-store.js'
import { getRegionByteTotals, warmRegion } from '../runtime/tilecache-client.js'
import { isValidPosition } from '../runtime/position-warm.js'
import { getOrCreateControlToken } from '../runtime/control-token.js'
import { migrateLegacyTilecacheTag } from '../shared/tilecache-tag.js'
import { createHostHealthMonitor, type HostHealthMonitor, type HostHealthState } from '../runtime/host-health-monitor.js'
import { bindAdminRouter, ensureApiAdminGate } from '../shared/admin-gate.js'
import { getOpenApi } from '../http/openapi.js'
import { configPathIssue, DEFAULT_CHARTS_SUBPATH, MAX_CONFIG_PATH_LENGTH } from '../shared/config-path.js'
import { isValidImageTag, MAX_IMAGE_TAG_LENGTH } from '../shared/image-tag.js'
import { isRecord } from '../shared/record.js'
import { errorMessage } from '../shared/error.js'
import { guardAsyncRoutes, type ApiRouter } from '../shared/async-route-guard.js'

interface ChartLockerConfig {
  // Sectioned to match how the admin form groups the fields: nested objects render as titled
  // sections in the Signal K admin UI (rjsf), and the saved config mirrors that shape.
  tileCache?: {
    cacheCapGiB?: number
    regionsBudgetGiB?: number
  }
  charts?: {
    path?: string
  }
  advanced?: {
    imageTag?: string
    cacheVolumeSource?: string
    lowData?: boolean
    geocodingEnabled?: boolean
  }
}

interface AccessAwarePluginRouter {
  access?: (level: 'readonly') => unknown
}

interface PluginDeps {
  startDiscovery?: typeof startDiscovery
  registerRegionsRoutes?: typeof registerRegionsRoutes
  /** Test seam for the durable write the startup byte reconciliation makes. */
  mutateRegionsStore?: typeof mutateRegionsStore
  mutualExclusionPollIntervalMs?: number
  /** Test seam and defensive upper bound for container-manager calls that have no signal parameter. */
  managerOperationTimeoutMs?: number
  startupRetryMs?: number
  hostHealthMonitorIntervalMs?: number
  hostHealthFailureThreshold?: number
  hostHealthRecoveryCooldownMs?: number
}

const MANAGER_OPERATION_TIMEOUT_MS = 30_000
/** Warm adoption is worthless when it is slow, so its address lookup gets a short bound instead of
 * the full manager-operation timeout. A wedged manager then costs one ensureRunning timeout per
 * start, as before the adoption fast path existed, not two. */
const WARM_ADOPTION_TIMEOUT_MS = 5_000

function readConfigPath (field: 'charts.path' | 'cacheVolumeSource', value: unknown): string {
  if (value === undefined) return ''
  if (typeof value !== 'string') throw new Error(`${field} must be a string`)
  const issue = configPathIssue(value)
  if (issue === 'too-long') throw new Error(`${field} must be at most ${MAX_CONFIG_PATH_LENGTH} characters`)
  if (issue === 'control-character') throw new Error(`${field} must not contain control characters`)
  return value.trim()
}

export function createPlugin (app: ServerAPI, deps: PluginDeps = {}): Plugin {
  // All lifecycle transitions are serialized through this chain. It always resolves: errors from
  // doStart are caught in start(), and doStop never throws. This eliminates the concurrent-call
  // race where stop() setting a flag could be undone by a subsequent start() resetting it.
  let retryTimer: NodeJS.Timeout | undefined
  let retainedConfig: ReturnType<typeof buildTilecacheConfig> | undefined
  let lifecycle: Promise<void> = Promise.resolve()
  let startController: AbortController | null = null
  // The tilecache container is non-fatal: the PMTiles chart provider and the plugin serve routes
  // work even if the tilecache container fails to start; only the tile cache and proxy are disabled.
  // Its address is held for the proxy routes.
  // True once this start knows a container named TILECACHE_CONTAINER_NAME is running, whether the
  // launch path created it or warm adoption found the previous session's. Ownership is what doStop
  // acts on: the container runs under restart: unless-stopped, so a container this plugin knows
  // about but does not stop keeps its port, its memory limit, and its cache volume across a plugin
  // disable and a host reboot with nothing managing it. Serving state is cleared independently.
  let tilecacheOwned = false
  let tilecacheManager: ReturnType<typeof getContainerManager> = null
  let tilecacheAddress: string | null = null
  let configuredCachePath: string | null = null
  let tilecacheHealthy = false
  let tilecacheConfigured = false
  let tilecacheHealthDetail: string | null = null
  // setPluginStatus and setPluginError write the same slot on the Signal K server, so the last
  // writer is the message the operator sees. Every actionable diagnosis is therefore recorded here
  // rather than written directly, and updatePluginStatus composes the slot from everything recorded,
  // so a later generic update cannot erase the one message that says what to do about it. All three
  // are cleared by the next start.
  let tilecacheError: string | null = null
  let tilecacheRecoveryError: string | null = null
  let chartsError: string | null = null
  // The last thing written to the slot. The health monitor recomposes the same line on every
  // 30 second probe, which would otherwise hand the server a byte-identical message 2,880 times a
  // day on a healthy install, and the admin UI re-reads every one of them.
  let lastSlotWrite: { type: 'status' | 'error', message: string } | null = null
  /** The one writer of the server's single per-plugin status slot. */
  function writeStatusSlot (type: 'status' | 'error', message: string): void {
    if (lastSlotWrite?.type === type && lastSlotWrite.message === message) return
    lastSlotWrite = { type, message }
    if (type === 'error') app.setPluginError(message)
    else app.setPluginStatus(message)
  }
  function reportTilecacheError (message: string): void {
    tilecacheError = message
    updatePluginStatus()
  }
  // The container-manager helpers own the wording of their own diagnoses; routing their error sink
  // through reportTilecacheError keeps those messages sticky without restating them here.
  const tilecacheErrorSink: PluginErrorReporter = { setPluginError: reportTilecacheError }
  // False once a registrar reported that it could not admin-gate the /api subtree, which unmounts
  // the whole management API. Without this the plugin can report a ready tilecache while every
  // panel request 404s.
  let managementApiAvailable = true

  // The one reset for the tilecache serving state. Every path that stops serving (teardown, an
  // unavailable required volume, a rolled-back warm adoption, and the doStart entry) clears the
  // same four fields through this helper, so a new serving-state field cannot be cleared in some
  // paths and missed in others.
  function resetTilecacheServingState (): void {
    tilecacheAddress = null
    tilecacheHealthy = false
    tilecacheConfigured = false
    tilecacheHealthDetail = null
  }
  let hostHealthMonitor: HostHealthMonitor | null = null
  let controlToken: string | null = null
  let geocodingEnabled = true
  // Position-warm lifecycle state (factory scope, like tilecacheAddress).
  let positionUnsub: (() => void) | null = null
  let warmer: PositionWarmer | null = null
  // Closes the cached regions loader's filesystem watcher at teardown.
  let regionsLoaderStop: (() => void) | null = null
  let regionsRoutesHandle: RegionsRoutesHandle | null = null
  // Shared with the cache retention route, so a retention saved while a configuration push is in
  // flight reaches the container after it instead of being overwritten by the older value it carries.
  // POST /api/cache/config changes the retention while the plugin runs, so the pushes and a recovery
  // recreate read the store again rather than reinstating the value read when this start began.
  const retentionPushes = createRetentionPushQueue(
    () => scrollTtlSecsFromDays(loadRegionsStore(app.getDataDirPath()).cacheScrollTtlDays),
    (error) => { app.debug('Cannot read the scroll retention; using the last value read:', error) }
  )
  let pluginRunning = false
  // A manager mutation that outlived its caller's timeout remains tracked until it actually settles.
  // New launches are suppressed while it is pending, preventing a late cleanup stop from killing a
  // newer container with the same fixed name.
  let pendingManagerTransition: Promise<void> | null = null
  const configuredManagerTimeout = deps.managerOperationTimeoutMs
  const managerOperationTimeoutMs = typeof configuredManagerTimeout === 'number' && Number.isFinite(configuredManagerTimeout) && configuredManagerTimeout > 0
    ? configuredManagerTimeout
    : MANAGER_OPERATION_TIMEOUT_MS

  function trackManagerTransition (operation: Promise<unknown>, failureMessage: string): void {
    const prior = pendingManagerTransition
    const settled = operation.then(() => {}, (error: unknown) => { app.debug(failureMessage, error) })
    // Absorb any transition still outstanding rather than replacing it. Replacing would clear the
    // slot as soon as the newer operation settled, and the next start would launch a container while
    // an older cleanup could still complete and stop the fixed name out from under it. Neither
    // promise rejects, so the join cannot reject either.
    const tracked = (prior === null ? settled : Promise.all([prior, settled]).then(() => {}))
      .finally(() => {
        if (pendingManagerTransition === tracked) pendingManagerTransition = null
      })
    pendingManagerTransition = tracked
  }

  function scheduleLateEnsureCleanup (operation: Promise<void>, manager: NonNullable<ReturnType<typeof getContainerManager>>): void {
    const cleanup = (async () => {
      try {
        await operation
      } catch (error) {
        app.debug('Timed-out tilecache launch eventually failed:', error)
        return
      }
      app.debug('Timed-out tilecache launch eventually completed; stopping the unclaimed container.')
      let stopOperation: Promise<void>
      try {
        stopOperation = manager.stop(TILECACHE_CONTAINER_NAME)
      } catch (error) {
        app.debug('Cannot stop the late tilecache launch:', error)
        return
      }
      const outcome = await waitForManagerOperation(stopOperation, managerOperationTimeoutMs)
      if (outcome.status === 'timeout') app.debug('Stopping the late tilecache launch exceeded the manager operation timeout.')
      else if (outcome.status === 'rejected') app.debug('Cannot stop the late tilecache launch:', outcome.error)
      // Keep this transition pending until the real manager mutation settles. A later start must not
      // launch the same container while this stop could still complete and remove it.
      try { await stopOperation } catch {}
    })()
    trackManagerTransition(cleanup, 'Late tilecache launch cleanup failed:')
  }

  // Both supported server layouts put plugin data in plugin-config-data/<id>.
  // A custom host layout must never broaden containment above its data directory.
  let configPath = ''
  const registry = new ChartRegistry()
  // getDataDirPath is bound by the Signal K server onto the per-plugin app copy AFTER the plugin
  // factory runs (interfaces/plugins.js constructs the plugin, then assigns getDataDirPath), so it must
  // not be called here at construction time. Build the override store lazily on first use, which happens
  // in doStart or registerWithRouter, both of which run after the server has bound it.
  let overridesInstance: OverrideStore | undefined
  const getOverrides = (): OverrideStore => {
    overridesInstance ??= new OverrideStore(join(app.getDataDirPath(), 'pmtiles-overrides.json'))
    return overridesInstance
  }
  let discovery: DiscoveryHandle | undefined
  let mutualExclusionWatcher: MutualExclusionWatcher | undefined
  let chartLifecycle: Promise<void> = Promise.resolve()
  let pmtilesState: PmtilesProviderState = 'unavailable'
  const providerState = (): PmtilesProviderState => pmtilesState
  // The charts directory resolved from the active config, captured so the override re-apply closure
  // rescans the configured directory, not the default. Set in setupCharts.
  let activeChartsDir: string | undefined

  function chartsDirFor (config: ChartLockerConfig): string {
    const override = readConfigPath('charts.path', config.charts?.path)
    return override ? resolve(configPath, override) : join(configPath, DEFAULT_CHARTS_SUBPATH)
  }

  function validateConfig (config: ChartLockerConfig): void {
    const cap = config.tileCache?.cacheCapGiB ?? DEFAULT_CACHE_CAP_GIB
    const budget = config.tileCache?.regionsBudgetGiB ?? 0
    if (!Number.isInteger(cap) || cap < CACHE_CAP_MIN_GIB || cap > CACHE_CAP_MAX_GIB) {
      throw new Error(`cacheCapGiB must be an integer between ${CACHE_CAP_MIN_GIB} and ${CACHE_CAP_MAX_GIB}`)
    }
    if (!Number.isInteger(budget) || budget < 0 || budget > cap) {
      throw new Error('regionsBudgetGiB must be an integer from 0 through cacheCapGiB')
    }
    const chartsPath = readConfigPath('charts.path', config.charts?.path)
    if (chartsPath !== '') {
      const resolved = resolve(configPath, chartsPath)
      const rel = relative(configPath, resolved)
      if (isAbsolute(chartsPath) || rel === '..' || rel.startsWith(`..${sep}`)) {
        throw new Error('charts.path must stay within the Signal K configuration directory')
      }
    }
    const external = readConfigPath('cacheVolumeSource', config.advanced?.cacheVolumeSource)
    if (external !== '' && !isAbsolute(external)) throw new Error('cacheVolumeSource must be an absolute host path')
    const rawTag = config.advanced?.imageTag
    if (rawTag !== undefined && typeof rawTag !== 'string') throw new Error('imageTag must be a string')
    const tag = rawTag?.trim() ?? ''
    if (tag !== '' && !isValidImageTag(tag)) throw new Error('imageTag is not a valid OCI tag')
    if (config.advanced?.lowData !== undefined && typeof config.advanced.lowData !== 'boolean') throw new Error('lowData must be a boolean')
    if (config.advanced?.geocodingEnabled !== undefined && typeof config.advanced.geocodingEnabled !== 'boolean') {
      throw new Error('geocodingEnabled must be a boolean')
    }
  }

  /**
   * Preserve configurations accepted before the 0.4.3 validation boundary. Older releases allowed
   * cache caps outside the current 4 to 32 GiB range and clamped an oversized regions budget at use
   * time. Migrate only those known-safe nonnegative integer cases; malformed, fractional, and negative
   * values still reach validateConfig and fail closed.
   */
  function migrateLegacyConfig (raw: ChartLockerConfig): ChartLockerConfig {
    const rawCap = raw.tileCache?.cacheCapGiB
    const cacheCapGiB = typeof rawCap === 'number' && Number.isInteger(rawCap) && rawCap >= 0
      ? Math.min(CACHE_CAP_MAX_GIB, Math.max(CACHE_CAP_MIN_GIB, rawCap))
      : rawCap
    const effectiveCap = cacheCapGiB ?? DEFAULT_CACHE_CAP_GIB
    const rawBudget = raw.tileCache?.regionsBudgetGiB
    const regionsBudgetGiB = typeof rawBudget === 'number' && Number.isInteger(rawBudget) && rawBudget >= 0 && rawBudget > effectiveCap
      ? effectiveCap
      : rawBudget
    const rawImageTag = raw.advanced?.imageTag
    const imageTag = typeof rawImageTag === 'string' || rawImageTag === undefined
      ? migrateLegacyTilecacheTag(rawImageTag)
      : rawImageTag

    if (cacheCapGiB === rawCap && regionsBudgetGiB === rawBudget && imageTag === rawImageTag) return raw
    app.debug(`Migrated legacy configuration to cacheCapGiB=${String(cacheCapGiB)}, regionsBudgetGiB=${String(regionsBudgetGiB)}, imageTag=${String(imageTag)}`)
    return {
      ...raw,
      tileCache: {
        ...raw.tileCache,
        cacheCapGiB,
        regionsBudgetGiB
      },
      advanced: {
        ...raw.advanced,
        imageTag
      }
    }
  }

  async function teardownCharts (): Promise<void> {
    const current = discovery
    discovery = undefined
    try {
      if (current !== undefined) await current.stop()
    } finally {
      registry.clear()
    }
  }

  async function syncCharts (config: ChartLockerConfig, thirdPartyEnabled = isThirdPartyPmtilesEnabled(configPath)): Promise<void> {
    activeChartsDir = chartsDirFor(config)
    if (thirdPartyEnabled) {
      try {
        await teardownCharts()
      } finally {
        pmtilesState = 'conflict'
      }
      return
    }
    registerChartProvider(app, registry)
    if (discovery !== undefined) {
      pmtilesState = 'serving'
      return
    }
    const overrides = getOverrides()
    overrides.load()
    discovery = await (deps.startDiscovery ?? startDiscovery)({
      chartsDir: activeChartsDir,
      allowedRoot: configPath,
      registry,
      namer: overrides.namer(),
      onError: (message) => app.debug(`Chart discovery: ${message}`)
    })
    pmtilesState = 'serving'
  }

  function watchMutualExclusion (config: ChartLockerConfig): void {
    if (mutualExclusionWatcher !== undefined) {
      mutualExclusionWatcher.stop().catch((error: unknown) => app.debug('Cannot stop the previous PMTiles mutual-exclusion watcher:', error))
    }
    mutualExclusionWatcher = watchThirdPartyPmtilesEnabled(configPath, async (enabled) => {
      const transition = chartLifecycle
        .catch(() => {})
        .then(() => syncCharts(config, enabled))
        .then(() => {
          chartsError = null
          updatePluginStatus()
        })
      chartLifecycle = transition
      try {
        await transition
      } catch (error) {
        // Recorded rather than written: a direct write lands in the slot the composer owns and is
        // erased by the next health probe, leaving the operator a healthy-looking line while the
        // chart provider is still out of step with the third-party plugin.
        chartsError = `PMTiles provider update failed: ${errorMessage(error)}`
        updatePluginStatus()
        throw error
      }
    }, {
      intervalMs: deps.mutualExclusionPollIntervalMs,
      onError: (error) => app.debug('PMTiles mutual-exclusion watch failed:', error),
      // The provider was set up from the file as doStart began, which can be a whole container launch
      // ago. Reconciling against what was applied keeps a change made in that window from being
      // adopted as already handled, which would leave both providers publishing the same charts.
      // Every caller runs once syncCharts has settled the state to serving or conflict.
      applied: pmtilesState === 'conflict'
    })
  }

  /**
   * The recorded diagnosis for a tilecache with no address, or null when none was recorded. A startup
   * error comes before a recovery failure: a diagnosis such as a missing external drive names a remedy
   * that a restart cannot replace. With no address the monitor has nothing to probe, so a recovery
   * failure is the last word until the next start, and its remedy is that restart.
   */
  function tilecacheBlocker (): string | null {
    return tilecacheError ?? tilecacheRecoveryError
  }

  /**
   * The tilecache sentence. A recorded diagnosis replaces the generic unavailable line rather than
   * being overwritten by it, so the operator keeps the message that names the remedy. Once an address
   * resolves the container is running, and the recorded diagnosis no longer describes anything.
   */
  function describeTilecache (): string {
    if (tilecacheAddress === null) {
      const unavailable = tilecacheBlocker() ?? 'Tilecache container unavailable; tile caching is disabled.'
      // The reassurance belongs with the bad news: the container is gone, and local charts are not.
      return pmtilesState === 'serving' ? `${unavailable} PMTiles charts ready.` : unavailable
    }
    const at = `Tilecache at ${tilecacheAddress}`
    if (tilecacheHealthDetail !== null) return `${at}; ${tilecacheHealthDetail}`
    if (!tilecacheConfigured) return `${at}, but its configuration push failed; cached tile requests are unavailable.`
    if (!tilecacheHealthy) return `${at}; health is pending.`
    return `${at}; ready.`
  }

  /** Compose the operator's status line from everything currently recorded, and write it once. */
  function updatePluginStatus (): void {
    const clauses = [describeTilecache()]
    if (pmtilesState === 'conflict') {
      clauses.push(`PMTiles charts disabled: ${THIRD_PARTY_PMTILES_PACKAGE} is enabled, disable it to use the Chart Locker chart provider.`)
    }
    if (chartsError !== null) clauses.push(chartsError)
    if (!managementApiAvailable) {
      clauses.push('The management API could not be admin-gated on this server and is unavailable, so the settings panel cannot reach the plugin.')
    }
    const blocked = tilecacheAddress === null && tilecacheBlocker() !== null
    writeStatusSlot(blocked || chartsError !== null || !managementApiAvailable ? 'error' : 'status', clauses.join(' '))
  }

  async function doStart (rawConfig: ChartLockerConfig): Promise<void> {
    writeStatusSlot('status', 'Starting...')
    if (!isRecord(rawConfig)) throw new Error('configuration must be an object')
    const config = migrateLegacyConfig(rawConfig)
    const dataPath = resolve(app.getDataDirPath())
    configPath = basename(dataPath) === PLUGIN_ID && basename(dirname(dataPath)) === 'plugin-config-data'
      ? dirname(dirname(dataPath))
      : dataPath
    validateConfig(config)
    if (pluginRunning) await doStop()
    const startupController = new AbortController()
    startController = startupController
    pluginRunning = true
    resetTilecacheServingState()
    tilecacheError = null
    tilecacheRecoveryError = null
    chartsError = null
    // Chart discovery has not answered for this start yet, whatever the previous start concluded.
    pmtilesState = 'unavailable'
    geocodingEnabled = config.advanced?.geocodingEnabled ?? true
    configuredCachePath = readConfigPath('cacheVolumeSource', config.advanced?.cacheVolumeSource) || null
    const dataDir = app.getDataDirPath()
    const startupControlToken = getOrCreateControlToken(dataDir)
    controlToken = startupControlToken
    regionsRoutesHandle?.start()
    // Resolved once and reused by the position warmer below. Null when the ESM catalog import fails,
    // which also fails the configuration push below, so the warmer finds no configured container and
    // sends nothing rather than sending an unfiltered selection.
    let sourceLookup: SourceLookup | null = null
    try {
      const { chartSourceById } = await loadChartSources()
      sourceLookup = chartSourceById
      // A time-dynamic source is dropped alongside a source the catalog no longer carries: the
      // container never warms one, so leaving it selected only produces jobs that store nothing.
      const dropped = reconcilePositionWarmSources(dataDir, (id) => {
        const source = chartSourceById(id)
        return source !== undefined && isWarmableSource(source)
      })
      // "ahead of time" is the whole distinction: a time-dynamic source still caches on demand under
      // its declared lifetime, so a log line saying it cannot be cached would send a reader hunting a
      // bug that is not there.
      if (dropped.length > 0) app.debug(`Removed position-warm sources that cannot be cached ahead of time: ${dropped.join(', ')}`)
    } catch (error) {
      app.debug('Position-warm source reconciliation failed:', error)
    }

    // PMTiles discovery is independent of the container. Start it before checking the optional
    // tilecache runtime so local charts remain available when signalk-container is absent or offline.
    const chartsReady = syncCharts(config)
    // Attach the handler in the same tick the promise is created. The first real await on
    // chartsReady is after the container work below, and a synchronous failure inside syncCharts
    // (an unreadable overrides file, for example) rejects before then, which Node reports as a
    // process-level unhandled rejection. The awaits below still surface the real error.
    chartLifecycle = chartsReady.catch((error: unknown) => { app.debug('PMTiles provider startup failed:', error) })
    let retryDelay = deps.startupRetryMs ?? 5000
    const launch = async (): Promise<void> => {
      const manager = requireContainerManager(tilecacheErrorSink)
      if (!manager || !(await ensureRuntimeReady(tilecacheErrorSink, manager, { signal: startupController.signal }))) return

      // The tilecache is non-fatal: a failure here disables tile caching but leaves the PMTiles chart
      // provider and the plugin serve routes fully working.
      // True while the serving state below came from warm adoption rather than the normal launch
      // path. Cleared the moment the launch path assigns its own address, so the rollback in the
      // catch below can never clobber state the normal path owns.
      let warmAdopted = false
      const dropWarmAdoption = (): void => {
        if (!warmAdopted) return
        warmAdopted = false
        resetTilecacheServingState()
      }
      const resolveTilecacheAddress = async (timeoutMs: number, signal?: AbortSignal): Promise<ManagerOperationOutcome<string | null>> =>
        await waitForManagerOperation(manager.resolveContainerAddress(TILECACHE_CONTAINER_NAME, TILECACHE_INTERNAL_PORT), timeoutMs, signal)
      try {
        const priorTransition = pendingManagerTransition
        if (priorTransition !== null) {
          const priorOutcome = await waitForManagerOperation(priorTransition, managerOperationTimeoutMs, startupController.signal)
          if (priorOutcome.status === 'aborted') {
            await chartsReady
            return
          }
          if (pendingManagerTransition !== null) {
            throw new Error('a previous tilecache manager operation is still pending; skipping this launch')
          }
        }
        // A Signal K restart usually leaves the previous session's tilecache running, healthy, and
        // already configured. Adopt it before the reconcile below, so tile serving does not wait out
        // ensureRunning plus the configuration push (several seconds of avoidable 503s after every
        // server restart). Lifecycle stays delegated to the manager: the address comes from
        // resolveContainerAddress, and the only direct contact is the same health probe the host
        // monitor uses. Adoption is best effort, so every non-healthy outcome falls through to the
        // normal launch path unchanged, and a failed reconcile rolls the adoption back.
        const capBytes = (config.tileCache?.cacheCapGiB ?? DEFAULT_CACHE_CAP_GIB) * 1024 ** 3
        const tilecacheConfigFor = (ttlSecs: number): ReturnType<typeof buildTilecacheConfig> => buildTilecacheConfig({
          tag: config.advanced?.imageTag,
          capBytes,
          scrollTtlSecs: ttlSecs,
          controlToken: startupControlToken,
          geocodingEnabled,
          ...(configuredCachePath === null ? {} : { externalCacheVolumeSource: configuredCachePath })
        })
        const nextConfig = tilecacheConfigFor(retentionPushes.current())
        const previous = retainedConfig
        const compatible = previous !== undefined && previous.tag === nextConfig.tag &&
          previous.env?.TILECACHE_CONTROL_TOKEN === startupControlToken &&
          JSON.stringify(previous.volumes) === JSON.stringify(nextConfig.volumes)
        const warmOutcome = await resolveTilecacheAddress(Math.min(WARM_ADOPTION_TIMEOUT_MS, managerOperationTimeoutMs), startupController.signal)
        if (warmOutcome.status === 'aborted') {
          await chartsReady
          return
        }
        const warmAddress = warmOutcome.status === 'completed' ? warmOutcome.value : null
        if (warmAddress) {
          // A resolved address is positive proof that a container with this plugin's fixed name is
          // running, so the plugin owns it from here whether or not the probe below finds it healthy
          // and whether or not the reconcile that follows succeeds. Rolling the adoption back drops
          // the serving state, never the ownership: the container is still running.
          tilecacheOwned = true
          tilecacheManager = manager
          const warmStatus = await probeTilecacheHealthStatus(warmAddress, undefined, startupController.signal)
          if (startupController.signal.aborted) {
            await chartsReady
            return
          }
          if (warmStatus.healthy && (previous === undefined || compatible)) {
            warmAdopted = true
            tilecacheAddress = warmAddress
            tilecacheHealthy = true
            // Only the container's own configured report opens the public tile routes early; an
            // unconfigured container still waits for the push, and only gains its admin address.
            tilecacheConfigured = warmStatus.configured === true
            app.debug(`event=tilecache_warm_adopt configured=${String(tilecacheConfigured)}`)
            if (tilecacheConfigured) updatePluginStatus()
          }
        }
        let requiredVolumeUnavailable = false
        const stopForUnavailableVolume = async (): Promise<void> => {
          resetTilecacheServingState()
          try {
            const stopOperation = manager.stop(TILECACHE_CONTAINER_NAME)
            const stopOutcome = await waitForManagerOperation(stopOperation, managerOperationTimeoutMs)
            if (stopOutcome.status === 'timeout') {
              trackManagerTransition(stopOperation, 'Timed-out unavailable-volume container stop failed:')
            } else if (stopOutcome.status === 'rejected') {
              app.debug('Cannot stop the tilecache after its required volume became unavailable:', stopOutcome.error)
            }
          } catch (error) {
            app.debug('Cannot stop the tilecache after its required volume became unavailable:', error)
          }
        }
        const tilecacheEnsureOptions: NonNullable<Parameters<typeof manager.ensureRunning>[2]> = {
          pluginId: PLUGIN_ID,
          pluginVersion: PLUGIN_VERSION,
          onVolumeIssue: (event) => {
            if (event.action === 'aborted' && configuredCachePath !== null && event.source === configuredCachePath) {
              requiredVolumeUnavailable = true
              // The remedy here is physical (mount the drive), so this is the one message that must
              // survive to the operator rather than being replaced by the generic unavailable line. The
              // manager's reason tells a missing path from one a containerized Signal K could not see.
              reportTilecacheError(`External tile cache path is unavailable: ${event.source} (${event.reason}). Create or mount it on the host, grant the effective container-mapped tilecache user read and write access, and restart Chart Locker.`)
            }
          }
        }
        // Keep the original environment across compatible saves. Live limits travel via /config.
        const launchConfig = warmAdopted && compatible ? previous : nextConfig
        const ensureOperation = manager.ensureRunning(TILECACHE_CONTAINER_NAME, launchConfig, tilecacheEnsureOptions)
        const ensureOutcome = await waitForManagerOperation(ensureOperation, managerOperationTimeoutMs, startupController.signal)
        if (ensureOutcome.status === 'aborted' || ensureOutcome.status === 'timeout') {
          scheduleLateEnsureCleanup(ensureOperation, manager)
          if (ensureOutcome.status === 'aborted') {
            await chartsReady
            return
          }
          throw new Error('tilecache container launch exceeded the manager operation timeout')
        }
        if (ensureOutcome.status === 'rejected') {
          if (requiredVolumeUnavailable) await stopForUnavailableVolume()
          throw ensureOutcome.error
        }
        tilecacheOwned = true
        tilecacheManager = manager
        retainedConfig = launchConfig
        tilecacheError = null
        // Show update state for this container in the Container Manager panel. Re-registering on
        // every start is the supported pattern, and the detached initial check populates the badge
        // without waiting for the daily scheduled check; offline it resolves from cache without penalty.
        const updates = manager.updates
        if (updates) {
          try {
            registerTilecacheUpdates(updates, config.advanced?.imageTag)
            updates.checkOne(PLUGIN_ID).catch((err: unknown) => {
              app.debug('Initial update check failed:', err)
            })
          } catch (err) {
            app.debug('Update-service registration failed:', err)
          }
        }
        const addressOutcome = await resolveTilecacheAddress(managerOperationTimeoutMs, startupController.signal)
        if (addressOutcome.status === 'aborted') {
          await chartsReady
          return
        }
        if (addressOutcome.status === 'timeout') throw new Error('tilecache address resolution exceeded the manager operation timeout')
        if (addressOutcome.status === 'rejected') throw addressOutcome.error
        const tcAddress = addressOutcome.value
        if (tcAddress) {
          // From here the normal launch path owns the serving state.
          warmAdopted = false
          tilecacheAddress = tcAddress
          tilecacheHealthy = await probeTilecacheHealth(tcAddress, undefined, startupController.signal)
          if (startupController.signal.aborted) {
            await chartsReady
            return
          }
          if (!tilecacheHealthy) {
            tilecacheHealthDetail = 'startup health probe failed; host-side monitoring is active.'
            app.debug('Tilecache container did not pass its health probe at startup; tiles will work once it is ready.')
          }
          // R, the saved-regions reserve: the configured value (converted from GiB), or half the cap
          // when left at 0 (the default). P, the position-warm slice of R, is derived. Pushed so the
          // container's hard-reserved two-budget accounting is non-zero; without it every region warm
          // immediately caps.
          const rawR = (config.tileCache?.regionsBudgetGiB ?? 0) > 0
            ? config.tileCache!.regionsBudgetGiB! * 1024 ** 3
            : Math.floor(capBytes * 0.5)
          // Clamp R to the cap: a value above the cap makes cap - R negative, so evict_to would drop the
          // whole scroll cache and the pinned bytes could exceed the cap.
          const regionsBudgetBytes = Math.min(rawR, capBytes)
          const pBudget = positionWarmBudgetBytes(regionsBudgetBytes)
          // The startup push and every restore take the retention the shared queue reads, not the one
          // read when this start began, so a value saved meanwhile is the one they carry or the one sent
          // after them.
          const pushConfig = async (address: string, signal?: AbortSignal): Promise<TilecacheConfigPushResult> => await retentionPushes(async (ttlSecs) =>
            await pushTilecacheConfig(
              address,
              { ...await buildSourcePayload(capBytes, regionsBudgetBytes, pBudget, ttlSecs, geocodingEnabled), lowData: config.advanced?.lowData === true },
              { controlToken: startupControlToken, signal }
            )
          )
          const pushed = await pushConfig(tcAddress, startupController.signal)
          if (startupController.signal.aborted) {
            await chartsReady
            return
          }
          tilecacheConfigured = pushed.ok
          if (!pushed.ok) {
            tilecacheHealthDetail = null
            app.debug(`event=tilecache_config_push_failed state=unconfigured status=${String(pushed.status ?? 'network')} error=${pushed.error ?? 'unknown'}`)
          } else {
            app.debug('event=tilecache_config_push_succeeded state=configured')
            // A successful config POST proves the service is reachable; re-probe after the boot-race window
            // so startup status and /tiles/ready reflect the post-configuration state.
            tilecacheHealthy = await probeTilecacheHealth(tcAddress, undefined, startupController.signal)
            if (startupController.signal.aborted) {
              await chartsReady
              return
            }
            tilecacheHealthDetail = tilecacheHealthy
              ? null
              : 'startup health probe failed; host-side monitoring is active.'
          }

          if (tilecacheAddress !== null) {
            const handleHealthState = (state: HostHealthState): void => {
              switch (state.status) {
                case 'healthy':
                  tilecacheHealthy = true
                  tilecacheHealthDetail = null
                  break
                case 'host-unreachable':
                  tilecacheHealthy = false
                  tilecacheHealthDetail = `host-side health probe failed (${state.failureCount}/${state.failureThreshold}); automatic recovery is pending.`
                  break
                case 'restarting':
                  tilecacheHealthy = false
                  tilecacheConfigured = false
                  tilecacheHealthDetail = 'host-side access failed while the container remained healthy; restarting the container.'
                  app.debug('event=tilecache_host_recovery_started reason=published_port_unreachable')
                  break
                case 'restoring':
                  tilecacheHealthy = true
                  tilecacheConfigured = false
                  tilecacheHealthDetail = 'container configuration is being restored.'
                  break
                case 'container-unhealthy':
                  tilecacheHealthy = false
                  tilecacheHealthDetail = 'host-side and in-container healthchecks failed; inspect the container logs.'
                  break
                case 'recovered':
                  tilecacheHealthy = true
                  tilecacheConfigured = true
                  tilecacheHealthDetail = null
                  app.debug('event=tilecache_host_recovery_succeeded')
                  break
                case 'recovery-failed':
                  tilecacheHealthy = false
                  tilecacheConfigured = false
                  tilecacheHealthDetail = `automatic host-side recovery failed: ${state.error}`
                  tilecacheRecoveryError = `Automatic host-side recovery failed: ${state.error}. Restart Chart Locker to retry the tile cache.`
                  break
              }
              updatePluginStatus()
            }

            hostHealthMonitor = createHostHealthMonitor({
              getAddress: () => tilecacheAddress,
              probeHost: async (address, signal) => await probeTilecacheHealthStatus(address, undefined, signal),
              probeContainer: async () => {
                const operation = manager.execInContainer(TILECACHE_CONTAINER_NAME, ['/tilecache', 'healthcheck'])
                const outcome = await waitForManagerOperation(operation, managerOperationTimeoutMs)
                return outcome.status === 'completed' && outcome.value.exitCode === 0
              },
              restart: async () => {
                const priorTransition = pendingManagerTransition
                if (priorTransition !== null) {
                  await waitForManagerOperation(priorTransition, managerOperationTimeoutMs)
                  if (pendingManagerTransition !== null) {
                    throw new Error('a previous tilecache manager operation is still pending; skipping recovery recreation')
                  }
                }
                // recreate is one manager-owned transition that replaces the wedged port forward and
                // re-registers Signal K accessible-port bookkeeping. A separate stop/start sequence
                // can strand the service when either half completes after its caller times out.
                const recreateOperation = manager.recreate(TILECACHE_CONTAINER_NAME, tilecacheConfigFor(retentionPushes.current()), tilecacheEnsureOptions)
                const recreateOutcome = await waitForManagerOperation(recreateOperation, managerOperationTimeoutMs)
                if (recreateOutcome.status === 'timeout') {
                  scheduleLateEnsureCleanup(recreateOperation, manager)
                  throw new Error('container recreation exceeded the manager operation timeout')
                }
                if (recreateOutcome.status === 'rejected') {
                  if (requiredVolumeUnavailable) await stopForUnavailableVolume()
                  throw recreateOutcome.error
                }

                const addressOutcome = await resolveTilecacheAddress(managerOperationTimeoutMs)
                if (addressOutcome.status === 'timeout') throw new Error('container address resolution exceeded the manager operation timeout')
                if (addressOutcome.status === 'rejected') throw addressOutcome.error
                return addressOutcome.status === 'completed' ? addressOutcome.value : null
              },
              restore: async (address, signal) => {
                const restored = await pushConfig(address, signal)
                if (!restored.ok) {
                  app.debug(`event=tilecache_config_push_failed state=recovery status=${String(restored.status ?? 'network')} error=${restored.error ?? 'unknown'}`)
                  throw new Error(`configuration restore failed: ${restored.error ?? String(restored.status ?? 'network error')}`)
                }
                app.debug('event=tilecache_config_push_succeeded state=recovered')
              },
              restoreInitially: !tilecacheConfigured,
              onAddress: (address) => { tilecacheAddress = address },
              onState: handleHealthState,
              onError: (error) => { app.debug('Tilecache host-side health monitor:', error) },
              ...(deps.hostHealthMonitorIntervalMs === undefined ? {} : { intervalMs: deps.hostHealthMonitorIntervalMs }),
              ...(deps.hostHealthFailureThreshold === undefined ? {} : { failureThreshold: deps.hostHealthFailureThreshold }),
              ...(deps.hostHealthRecoveryCooldownMs === undefined ? {} : { recoveryCooldownMs: deps.hostHealthRecoveryCooldownMs })
            })
            hostHealthMonitor.start()
          }
        } else {
          // The reconcile completed but no address resolved: any warm-adopted address is stale (a
          // recreate can drop the published port), so it must not keep serving unmonitored.
          dropWarmAdoption()
        }
      } catch (err) {
        // A failed reconcile ends in the same disabled state warm adoption started from: keeping an
        // adopted address here would serve tiles with no host-side monitor watching it.
        dropWarmAdoption()
        app.debug('Tilecache container did not start; tile caching is disabled:', err)
      }
    }
    const attempt = async (): Promise<void> => {
      if (startupController.signal.aborted) return
      try {
        await launch()
      } catch (error) {
        app.debug('Tilecache startup attempt failed:', error)
      }
      if (startupController.signal.aborted) return
      if (hostHealthMonitor === null) {
        resetTilecacheServingState()
        retryTimer = setTimeout(() => {
          lifecycle = lifecycle.then(attempt).catch((error: unknown) => app.debug('Tilecache retry failed:', error))
        }, retryDelay)
        retryTimer.unref()
        retryDelay = Math.min(300_000, retryDelay * 2)
      }
      updatePluginStatus()
    }
    await attempt()
    // Reconcile durable metadata with the cache in one transaction. Downloading regions are retained:
    // the route-owned background reconciler recovers their latest retained container job by region id.
    const regionTotals = tilecacheAddress === null ? null : await getRegionByteTotals(tilecacheAddress, fetch, startupController.signal)
    if (startupController.signal.aborted) {
      await chartsReady
      return
    }
    if (regionTotals !== null) {
      // Best effort, like the rest of the tile-cache start: a full disk or an unwritable data directory
      // leaves the durable totals as they were, and the next start reconciles them again. Failing the
      // whole start here would also stop the container and the PMTiles provider over a bookkeeping write.
      try {
        (deps.mutateRegionsStore ?? mutateRegionsStore)(dataDir, (store) => {
          store.regions = store.regions.map((region) => {
            if (region.status === 'downloading' || region.status === 'needs-redownload') return region
            const authoritativeBytes = regionTotals[region.id] ?? 0
            if ((region.status === 'ready' || region.status === 'capped') && region.bytes > 0 && authoritativeBytes === 0) {
              return { ...region, status: 'needs-redownload', bytes: 0 }
            }
            return region.bytes === authoritativeBytes ? region : { ...region, bytes: authoritativeBytes }
          })
        })
      } catch (error) {
        app.debug('Cannot reconcile saved-region byte totals at startup:', error)
      }
    }
    const regionsLoader = createCachedRegionsLoader(dataDir)
    regionsLoaderStop = regionsLoader.stop
    const catalog = sourceLookup
    warmer = createPositionWarmer({
      getStore: regionsLoader.getStore,
      onError: (error) => { app.debug('Cannot read position-warm state:', error) },
      ...(catalog === null ? {} : { selectWarmable: (ids: readonly string[]) => warmableSourceIds(ids, catalog) }),
      warm: async (bbox, sources, minzoom, maxzoom, _regionId, additionalBbox, signal) => {
        const address = tilecacheConfigured ? tilecacheAddress : null
        if (address === null) return null
        return warmRegion(address, { bbox, additionalBbox, sources, minzoom, maxzoom, regionId: POSITION_WARM_REGION_ID }, fetch, startupControlToken, signal)
      }
    })
    positionUnsub = app.streambundle.getSelfBus('navigation.position' as unknown as Parameters<typeof app.streambundle.getSelfBus>[0])
      .onValue((delta: { value: unknown, timestamp?: unknown }) => {
        const timestamp = typeof delta.timestamp === 'number'
          ? delta.timestamp
          : typeof delta.timestamp === 'string'
            ? Date.parse(delta.timestamp)
            : Date.now()
        const ageMs = Date.now() - timestamp
        if (isValidPosition(delta.value) && Number.isFinite(timestamp) && ageMs >= -30_000 && ageMs <= 120_000) warmer?.onPosition(delta.value)
      })

    await chartsReady
    watchMutualExclusion(config)
    updatePluginStatus()
  }

  async function doStop (restart = false): Promise<void> {
    clearTimeout(retryTimer)
    retryTimer = undefined
    if (!restart) retainedConfig = undefined
    pluginRunning = false
    startController?.abort()
    startController = null
    const monitor = hostHealthMonitor
    hostHealthMonitor = null
    if (monitor !== null) {
      try { await monitor.stop() } catch (error) { app.debug('Cannot stop the tilecache host-side health monitor:', error) }
    }
    if (positionUnsub) {
      try { positionUnsub() } catch (error) { app.debug('Cannot stop the position subscription:', error) }
      positionUnsub = null
    }
    if (warmer !== null) {
      try { await warmer.stop() } catch (error) { app.debug('Cannot stop position warming:', error) }
      warmer = null
    }
    if (regionsLoaderStop) {
      try { regionsLoaderStop() } catch (error) { app.debug('Cannot stop the regions loader:', error) }
      regionsLoaderStop = null
    }
    const watcher = mutualExclusionWatcher
    mutualExclusionWatcher = undefined
    if (watcher !== undefined) {
      try { await watcher.stop() } catch (error) { app.debug('Cannot stop the PMTiles mutual-exclusion watcher:', error) }
    }
    try { await chartLifecycle } catch (error) { app.debug('PMTiles provider transition failed during teardown:', error) }
    chartLifecycle = Promise.resolve()
    try { await teardownCharts() } catch (error) { app.debug('Cannot stop PMTiles discovery:', error) }
    pmtilesState = 'unavailable'
    if (regionsRoutesHandle !== null) {
      try { await regionsRoutesHandle.stop() } catch (error) { app.debug('Cannot stop saved-region reconciliation:', error) }
    }

    // Clear the tilecache address first so the proxy routes report unavailable, then stop its container.
    resetTilecacheServingState()
    if (tilecacheOwned && !restart) {
      let manager = tilecacheManager
      if (manager === null) {
        try { manager = getContainerManager() } catch (error) { app.debug('Cannot access the container manager during teardown:', error); manager = null }
      }
      if (manager) {
        const updates = manager.updates
        if (updates) {
          try {
            unregisterTilecacheUpdates(updates)
          } catch (err) {
            app.debug('Update-service unregister failed:', err)
          }
        }
        try {
          const stopOperation = manager.stop(TILECACHE_CONTAINER_NAME)
          trackManagerTransition(stopOperation, 'Failed to stop tilecache container:')
          const stopOutcome = await waitForManagerOperation(stopOperation, managerOperationTimeoutMs)
          if (stopOutcome.status === 'timeout') app.debug('Stopping the tilecache container exceeded the manager operation timeout.')
          else if (stopOutcome.status === 'rejected') app.debug('Failed to stop tilecache container:', stopOutcome.error)
        } catch (err) {
          app.debug('Failed to stop tilecache container:', err)
        }
      }
      tilecacheOwned = false
      tilecacheManager = null
    }
    controlToken = null
    configuredCachePath = null
    activeChartsDir = undefined
    // The server writes its own Stopped into the slot once stop resolves, so the slot no longer holds
    // the last message written here, and the next start must not deduplicate against it.
    lastSlotWrite = null
  }

  return {
    id: PLUGIN_ID,
    name: PLUGIN_NAME,
    description: PLUGIN_DESCRIPTION,
    schema: () => {
      // Detect free space on the Signal K data directory to seed a sensible default cap.
      // schema() is re-invoked each time the admin UI fetches config, and by then the server has
      // bound getDataDirPath onto the app copy. Guard the early-call case (an unbound
      // getDataDirPath throws) and any statfs failure, falling back to the static default.
      let capDefaultGiB = DEFAULT_CACHE_CAP_GIB
      try {
        const dataDir = app.getDataDirPath()
        capDefaultGiB = deriveDefaultCapGiB(readFreeGiB(dataDir))
      } catch {
        // Detection failed (early call or a platform without statfs): keep the conservative default.
      }
      return {
        type: 'object',
        // The Signal K admin UI (rjsf) renders this top-level description as the form preamble, so it
        // is the intro. Nested object properties below render as titled sections.
        description: 'Chart Locker runs a tile cache and proxy container alongside Signal K and serves your local PMTiles charts. Set the cache size and the saved-regions budget below. Most installs need no other changes.',
        properties: {
          tileCache: {
            type: 'object',
            title: 'Tile cache',
            description: 'The on-disk cache for map tiles, plus the budget reserved for saved regions you keep for offline use.',
            properties: {
              cacheCapGiB: {
                type: 'integer',
                multipleOf: 1,
                minimum: CACHE_CAP_MIN_GIB,
                maximum: CACHE_CAP_MAX_GIB,
                title: 'Cache size cap (GiB)',
                description: 'The most disk space the tile cache may use. When it reaches this size it evicts the least recently used unpinned tiles to stay under the cap.',
                default: capDefaultGiB
              },
              regionsBudgetGiB: {
                type: 'integer',
                multipleOf: 1,
                minimum: 0,
                title: 'Saved-regions reserved budget (GiB)',
                description: 'A ceiling on how much of the cache saved regions may pin. Leave 0 to reserve half the cache cap.',
                default: 0
              }
            }
          },
          charts: {
            type: 'object',
            title: 'Charts',
            description: 'Local PMTiles charts served by the plugin.',
            properties: {
              path: {
                type: 'string',
                maxLength: MAX_CONFIG_PATH_LENGTH,
                title: 'PMTiles charts directory',
                description: `Directory holding .pmtiles charts, relative to the Signal K config path. Leave blank for the default ${DEFAULT_CHARTS_SUBPATH}.`,
                default: ''
              }
            }
          },
          advanced: {
            type: 'object',
            title: 'Advanced',
            description: 'Settings most installs never change.',
            properties: {
              imageTag: {
                type: 'string',
                maxLength: MAX_IMAGE_TAG_LENGTH,
                title: 'Tile cache container image tag',
                description: 'The image tag to run for the tile cache and proxy container. Pinned to the plugin version, so change it only to test a specific build.',
                default: ''
              },
              cacheVolumeSource: {
                type: 'string',
                maxLength: MAX_CONFIG_PATH_LENGTH,
                title: 'External tile cache drive',
                description: 'Host path of a USB SSD or NVMe drive to hold the tile cache. Leave blank to keep the cache on the Signal K data directory.',
                default: ''
              },
              lowData: { type: 'boolean', title: 'Low-data mode', default: false },
              geocodingEnabled: {
                type: 'boolean',
                title: 'Enable reverse geocoding',
                description: 'Allow the tilecache container to contact its reverse-geocoding provider. Disable this to prevent geocoding network egress.',
                default: true
              }
            }
          }
        }
      }
    },
    uiSchema: {
      'ui:order': ['tileCache', 'charts', 'advanced'],
      tileCache: {
        'ui:order': ['cacheCapGiB', 'regionsBudgetGiB'],
        cacheCapGiB: {
          'ui:widget': 'range',
          'ui:help': 'Defaults to about 80 percent of the free space detected on the Signal K data directory when this form loaded, floored to the nearest 4 GiB to leave headroom, and capped at 32 GiB. The Chart Locker settings panel moves this in 4 GiB steps. Do not set this to all of your free space: the cache grows to fill the cap, and a full disk can stop the server from writing. If you move the cache to an external drive under Advanced, this value reflects the data directory filesystem, not the drive, so set the cap to suit the drive.'
        },
        regionsBudgetGiB: {
          'ui:widget': 'updown',
          'ui:help': 'This is not space taken from the scroll cache until a region is actually saved. The value must not exceed the cache cap.'
        }
      },
      charts: {
        'ui:order': ['path']
      },
      advanced: {
        'ui:order': ['imageTag', 'cacheVolumeSource', 'geocodingEnabled', 'lowData']
      }
    },
    // Signal K calls start synchronously and does not await it, so the async work runs detached with
    // an explicit catch: a doStart rejection surfaces as a plugin error instead of an unhandled
    // rejection. Chaining onto the shared lifecycle promise serializes this start after any in-flight
    // stop, so a stop() queued before this start() always completes before doStart runs.
    start (config: ChartLockerConfig) {
      lifecycle = lifecycle
        .then(() => doStart(config))
        .catch(async (err: unknown) => {
          writeStatusSlot('error', `Startup failed: ${errorMessage(err)}`)
          await doStop()
        })

      return lifecycle
    },
    // Chaining onto the shared lifecycle serializes this stop after any in-flight start, so a
    // start() that was in flight when stop() was called always completes before doStop runs.
    // doStop never throws, so the chain always resolves and subsequent transitions are not blocked.
    stop (options) {
      startController?.abort()
      lifecycle = lifecycle.then(() => doStop(options?.reason === 'restart'))
      return lifecycle
    },
    getOpenApi,
    signalKApiRoutes (router) {
      registerChartRoutes(router as unknown as ChartRouteApp, registry, () => pmtilesState === 'serving')
      return router
    },
    // Mount browser-facing reads through the readonly scope when the server supports scoped plugin
    // routers, from 2.31. An older server with security on limits every plugin route to
    // administrators, and a plugin cannot widen that. Management routes stay admin-gated and fail
    // closed.
    registerWithRouter (router) {
      const accessRouter = router as unknown as AccessAwarePluginRouter
      const readRouter = accessRouter.access?.('readonly') ?? router
      const getConfiguredAddress = (): string | null => tilecacheConfigured ? tilecacheAddress : null
      const getAdminAddress = (): string | null => tilecacheAddress
      registerTileRoutes(
        readRouter as TileRouter,
        getConfiguredAddress,
        undefined,
        PLUGIN_MOUNT_PATH,
        () => tilecacheConfigured && tilecacheHealthy && tilecacheAddress !== null
      )
      registerPmtilesServeRoute(readRouter as ServeRouter, registry, providerState)
      bindAdminRouter(app, router)
      managementApiAvailable = ensureApiAdminGate(app)
      if (managementApiAvailable) {
        // Every /api registrar mounts through the one guard, so no async handler can leave a request open.
        const apiRouter = guardAsyncRoutes(router as unknown as ApiRouter, (error) => { app.debug('Chart Locker route failed:', error) })
        const routesHandle = (deps.registerRegionsRoutes ?? registerRegionsRoutes)(apiRouter as unknown as RegionsRouter, app, getAdminAddress, {
          getControlToken: () => controlToken,
          isGeocodingEnabled: () => geocodingEnabled,
          retentionPushes
        })
        if (routesHandle !== false) {
          regionsRoutesHandle = routesHandle
          if (pluginRunning) routesHandle.start()
        }
        registerCacheInfoRoute(apiRouter as unknown as CacheInfoRouter, app, { cachePath: () => configuredCachePath })
        registerChartManagementRoutes(
          apiRouter as unknown as ManagementRouter,
          app,
          registry,
          getOverrides(),
          () => discovery?.rescan() ?? Promise.resolve(),
          providerState
        )
      }
    }
  }
}
