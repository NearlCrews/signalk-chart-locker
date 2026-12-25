/** The admin-gated position-warm, cache, saved-region, and geocode routes. They persist the
 * position-warm settings, the scroll retention, and the saved regions through the regions store, and
 * forward warm and cache operations to the tilecache container. Mounted only when the admin gate
 * holds, so an ungatable server leaves them unmounted (fail closed). */

import { randomUUID } from 'node:crypto'
import type { ServerAPI } from '@signalk/server-api'
import type { ChartSource } from 'signalk-chart-sources'
import { ensureApiAdminGate } from '../shared/admin-gate.js'
import { CONTAINER_FETCH_TIMEOUT_MS } from '../runtime/container-fetch.js'
import {
  loadRegionsStore, mutateRegionsStore, type PositionWarmSettings,
  addRegion, parseRegionState, updateRegion, removeRegion, listRegions, isValidRegionBbox, inPositionWarmRange,
  reconcilePositionWarmSources, MAX_REGION_NAME_LENGTH, MAX_SAVED_REGIONS, MAX_SOURCE_ID_LENGTH, MAX_SOURCE_IDS,
  MAX_WARM_ZOOM, POSITION_WARM_RANGES, scrollTtlSecsFromDays, type SavedRegion, type RegionStatus
} from '../runtime/regions-store.js'
import { nowUnixSecs } from '../shared/time.js'
import { controlHeaders } from '../runtime/control-token.js'
import { readRegionByteTotals } from '../runtime/tilecache-client.js'
import { normalizePrintableText } from '../shared/text.js'
import {
  isWarmJobSnapshot,
  isWarmSnapshot,
  validWarmJobId,
  type WarmJobSnapshot,
  type WarmSnapshot
} from '../runtime/warm-contract.js'
import { MAX_MANAGED_CONTAINER_ERROR_BYTES, readBoundedResponseJson, readBoundedResponseText } from '../runtime/bounded-response.js'
import { isRecord } from '../shared/record.js'
import { isNonnegativeSafeInteger } from '../shared/number.js'
import { isWarmableSource, timeDynamicSourceIds, warmableSourceIds } from '../charts/source-policy.js'
import { loadChartSources } from '../charts/chart-sources.js'
import type { RetentionPushQueue } from '../runtime/tilecache-config-push.js'

export interface RegionsRequest {
  params: Record<string, string>
  body: unknown
  /** Express parses a repeated or bracketed key into an array or an object, so values are untrusted. */
  query?: Record<string, unknown>
}

export interface RegionsResponse {
  status (code: number): RegionsResponse
  json (value: unknown): void
  end (): void
  /** Optional so the route fakes stay minimal. Express supplies it; only the retry hint uses it. */
  setHeader?: (name: string, value: string) => void
}

type RegionsHandler = (req: RegionsRequest, res: RegionsResponse) => void | Promise<void>

export interface RegionsRouter {
  get (path: string, handler: RegionsHandler): void
  post (path: string, handler: RegionsHandler): void
  delete (path: string, handler: RegionsHandler): void
}

/** Stats the budget re-validation reads from the container. */
interface ContainerStats {
  regionsFreeBytes: number
  perSourceAvgBytes: Record<string, number>
}

type FetchImpl = (url: string, init?: { method?: string, headers?: Record<string, string>, body?: string, signal?: AbortSignal }) => Promise<Response>

interface Deps {
  dataDir?: string
  fetchImpl?: FetchImpl
  getControlToken?: () => string | null
  isGeocodingEnabled?: () => boolean
  pollIntervalMs?: number
  reconciliationRequestSpacingMs?: number
  updateRegion?: typeof updateRegion
  /** The queue the plugin's configuration push shares, so retention pushes reach the container in order. */
  retentionPushes: RetentionPushQueue
}

export interface RegionsRoutesHandle {
  start: () => void
  stop: () => Promise<void>
}

/** The one wording for a selection the container will never store, so the region route, the
 * position-warm route, and the re-download route all explain the refusal the same way. */
function timeDynamicRejection (ids: readonly string[]): string {
  return `these sources are time-dynamic and are never stored offline: ${ids.join(', ')}`
}

// Container route bases reached from more than one handler, named so each path lives once. Single-use
// routes (scroll-ttl, clear-scroll, and geocode) stay inline at their one call site.
const CONTAINER_STATS_PATH = '/cache/stats'
const CONTAINER_REGION_PATH = '/cache/region'
const CONTAINER_REGIONS_PATH = '/cache/regions'
const CONTAINER_WARM_PATH = '/warm'

function conservativeAverage (value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > Number.MAX_SAFE_INTEGER) {
    return undefined
  }
  return Math.ceil(value)
}

function readContainerStats (value: unknown): ContainerStats | undefined {
  if (!isRecord(value) || !isNonnegativeSafeInteger(value.regionsFreeBytes)) return undefined
  const averages = Object.create(null) as Record<string, number>
  if (value.perSourceAvgBytes !== undefined) {
    if (!isRecord(value.perSourceAvgBytes)) return undefined
    for (const [source, bytes] of Object.entries(value.perSourceAvgBytes)) {
      const average = conservativeAverage(bytes)
      if (average === undefined) return undefined
      averages[source] = average
    }
  }
  return { regionsFreeBytes: value.regionsFreeBytes, perSourceAvgBytes: averages }
}

/**
 * The status the caller sees for a container response the plugin forwarded on its behalf.
 *
 * A container 401 means the container rejected the plugin's own control token, and a container 500 or
 * 502 means the container failed outright. Neither is anything the caller sent or can act on, so
 * neither may become the caller's status: 401 on an /api route tells an integrator to check the
 * Signal K session (see docs/API.md), and RFC 9110 requires a challenge the plugin cannot supply.
 * Both are gateway conditions, which the documented 502 already covers.
 *
 * A container 503 is the exception among the 5xx, and is relayed. The admission layer sheds a busy
 * request with 503 and a Retry-After, and a warm start during shutdown answers the same way. Both
 * mean retry shortly, which is what the caller can act on and what this plugin's own 503 already
 * means. Every remaining status describes the caller's own request (a 400 bbox, a 404 region, a 409
 * conflict, a 429 job limit) and is relayed too.
 */
function callerStatus (containerStatus: number): number {
  if (containerStatus === 503) return 503
  return containerStatus === 401 || containerStatus >= 500 ? 502 : containerStatus
}

/** Only the admission shed sets Retry-After, always as delay-seconds. Bounded and digit-checked so a
 * malformed value cannot reach the caller's headers or make setHeader throw inside a handler. */
const RETRY_AFTER_SECONDS = /^\d{1,5}$/

/**
 * The body for a rejected container control request.
 *
 * The container explains a warm rejection in a plain-text body, because axum renders a String that
 * way: "bbox does not intersect the selected sources" is the message the operator needs, and parsing
 * it as JSON discards exactly that. Prefer a JSON object when the container sent one, fall back to its
 * text bounded and checked for printability, and only then to a generic message. Bounded to the same
 * 500 characters the configuration push uses for a container error detail.
 */
async function containerErrorBody (upstream: Response, fallback: string): Promise<Record<string, unknown>> {
  let text: string
  try {
    text = await readBoundedResponseText(upstream, MAX_MANAGED_CONTAINER_ERROR_BYTES)
  } catch {
    return { error: fallback }
  }
  try {
    const parsed = JSON.parse(text) as unknown
    if (isRecord(parsed)) return parsed
  } catch {
    // Not JSON, so fall through to the text form below.
  }
  return { error: normalizePrintableText(text.slice(0, 500), 500) ?? fallback }
}

/**
 * Set the caller's status for a forwarded container response, carrying the container's own retry hint
 * when the status it produced is one the caller can retry. Every forwarding site goes through this, so
 * the mapping and the hint cannot drift apart.
 */
function reportContainerStatus (res: RegionsResponse, upstream: Response): RegionsResponse {
  const status = callerStatus(upstream.status)
  if (status === 503) {
    const retryAfter = upstream.headers.get('retry-after')
    if (retryAfter !== null && RETRY_AFTER_SECONDS.test(retryAfter)) res.setHeader?.('retry-after', retryAfter)
  }
  return res.status(status)
}

function storageStatus (error: unknown): number {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
  return code === 'ENOSPC' || code === 'EDQUOT' ? 507 : 500
}

function validSourceIds (value: unknown, allowEmpty: boolean, sourceById: (id: string) => ChartSource | undefined): value is string[] {
  if (!Array.isArray(value) || value.length > MAX_SOURCE_IDS || (!allowEmpty && value.length === 0)) return false
  if (!value.every((source) => typeof source === 'string' && source.length > 0 && source.length <= MAX_SOURCE_ID_LENGTH)) return false
  return new Set(value).size === value.length && value.every((source) => sourceById(source) !== undefined)
}

function readPositionWarmPatch (value: unknown, sourceById: (id: string) => ChartSource | undefined): Partial<PositionWarmSettings> | string {
  if (!isRecord(value)) return 'positionWarm must be an object'
  const patch: Partial<PositionWarmSettings> = {}
  if ('enabled' in value) {
    if (typeof value.enabled !== 'boolean') return 'enabled must be a boolean'
    patch.enabled = value.enabled
  }
  for (const key of ['radiusMeters', 'moveThresholdMeters', 'intervalSecs'] as const) {
    if (key in value) {
      const candidate = value[key]
      if (!inPositionWarmRange(key, candidate)) {
        const [min, max] = POSITION_WARM_RANGES[key]
        return `${key} must be a finite number between ${min} and ${max}`
      }
      patch[key] = candidate
    }
  }
  if ('baseZoom' in value) {
    if (typeof value.baseZoom !== 'number' || !Number.isInteger(value.baseZoom) || value.baseZoom < 0 || value.baseZoom > MAX_WARM_ZOOM) {
      return `baseZoom must be an integer between 0 and ${MAX_WARM_ZOOM}`
    }
    patch.baseZoom = value.baseZoom
  }
  if ('sources' in value) {
    if (!validSourceIds(value.sources, true, sourceById)) return 'sources must be a unique array of valid source IDs'
    // Refuse here rather than let the warmer drop them: a stored time-dynamic id survives until the
    // next start, where the startup reconcile removes it, so the saved selection would change under
    // the operator with no explanation.
    const timeDynamic = timeDynamicSourceIds(value.sources, sourceById)
    if (timeDynamic.length > 0) return timeDynamicRejection(timeDynamic)
    patch.sources = value.sources
  }
  return patch
}

/** Mount the regions routes behind the admin gate. Returns whether they were mounted. */
export function registerRegionsRoutes (router: RegionsRouter, app: ServerAPI, getAddress: () => string | null, deps: Deps): false | RegionsRoutesHandle {
  if (!ensureApiAdminGate(app)) return false
  const dataDir = deps.dataDir ?? app.getDataDirPath()
  const rawFetch: FetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init))
  const persistRegionUpdate = deps.updateRegion ?? updateRegion
  // Wrap every container fetch with a bounded timeout, so a hung container endpoint (for example a
  // deadlocked /cache/stats) surfaces as a caught failure and a 502 or 503, never an open request that
  // hangs the panel. A caller that supplies its own signal keeps it.
  let active = false
  let lifecycleController = new AbortController()
  const fetchImpl: FetchImpl = (url, init) => {
    const signals = [AbortSignal.timeout(CONTAINER_FETCH_TIMEOUT_MS), lifecycleController.signal]
    if (init?.signal !== undefined) signals.push(init.signal)
    return rawFetch(url, { ...init, signal: AbortSignal.any(signals) })
  }

  const storageFailure = (res: RegionsResponse, error: unknown): void => {
    app.debug('Plugin state persistence failed:', error)
    res.status(storageStatus(error)).json({ error: 'unable to persist plugin state' })
  }

  const withAddress = (res: RegionsResponse): string | null => {
    const address = getAddress()
    if (address === null) {
      // Match the JSON error shape every other failure path in this file uses, rather than a bare body.
      res.status(503).json({ error: 'tilecache unavailable' })
      return null
    }
    return address
  }

  // The container did not answer at all. The region delete answers 503, because the region stays saved
  // for a retry, and every other route answers 502.
  const unreachable = (res: RegionsResponse, status: 502 | 503): void => {
    res.status(status).json({ error: 'tilecache unreachable' })
  }

  // The container answers a rejected or failed control request with a bare status and no body, so an
  // unparseable body means a malformed response only when the container claimed success. Every other
  // status is relayed as-is, so the caller sees the real failure (the documented 400, 404, and 502 on
  // geocode, or a 401 or 500 on a cache mutation) instead of a blanket 502.
  const relay = async (res: RegionsResponse, upstream: Promise<Response>): Promise<void> => {
    let response: Response
    try {
      response = await upstream
    } catch {
      unreachable(res, 502)
      return
    }
    let body: unknown
    try {
      body = await readBoundedResponseJson(response)
    } catch {
      if (response.ok) res.status(502).json({ error: 'tilecache returned a malformed response' })
      else reportContainerStatus(res, response).json({ error: 'tilecache request failed' })
      return
    }
    reportContainerStatus(res, response).json(body)
  }

  // The latest warm job per region. The container lookup by region recovers this map after a lost POST
  // response or plugin restart, while background tasks own reconciliation independently of client polling.
  const regionJobs = new Map<string, string>()
  const trackedRegions = new Set<string>()
  let reconciliationLoop: Promise<void> | null = null
  const pollIntervalMs = deps.pollIntervalMs ?? 1000
  const requestSpacingMs = deps.reconciliationRequestSpacingMs ?? 50

  const mutationHeaders = (extra: Record<string, string> = {}): Record<string, string> => {
    const token = deps.getControlToken?.()
    return { ...extra, ...(token === undefined || token === null ? {} : controlHeaders(token)) }
  }

  const warmInit = (body: unknown): { method: string, headers: Record<string, string>, body: string } => ({
    method: 'POST',
    headers: mutationHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify(body)
  })

  const waitFor = async (delayMs: number): Promise<void> => {
    const signal = lifecycleController.signal
    if (signal.aborted) return
    await new Promise<void>((resolve) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', aborted)
        resolve()
      }
      const aborted = (): void => { done() }
      const timer = setTimeout(done, delayMs)
      timer.unref()
      signal.addEventListener('abort', aborted, { once: true })
      // Close the race where abort fires after the first check but before listener registration.
      if (signal.aborted) done()
    })
  }

  // Best-effort container region_bytes. The authoritative flag keeps terminal jobs tracked until a
  // later sweep can replace the durable pre-job total with the container's final total.
  const regionBytes = async (address: string, regionId: string, fallback: number): Promise<{ bytes: number, authoritative: boolean }> => {
    try {
      const r = await fetchImpl(`http://${address}${CONTAINER_REGION_PATH}/${encodeURIComponent(regionId)}`)
      if (!r.ok) return { bytes: fallback, authoritative: false }
      const data = (await readBoundedResponseJson(r)) as { bytes?: number }
      return isNonnegativeSafeInteger(data.bytes)
        ? { bytes: data.bytes, authoritative: true }
        : { bytes: fallback, authoritative: false }
    } catch {
      return { bytes: fallback, authoritative: false }
    }
  }

  const allRegionBytes = async (address: string, details: Map<string, object>): Promise<Record<string, number> | null> => {
    try {
      const response = await fetchImpl(`http://${address}${CONTAINER_REGIONS_PATH}`)
      if (!response.ok) return null
      const body = (await readBoundedResponseJson(response)) as { regions?: unknown, details?: unknown }
      if (isRecord(body.details)) {
        for (const [id, info] of Object.entries(body.details)) {
          if (isRecord(info) && isNonnegativeSafeInteger(info.tileCount) && (info.oldestFetchedAt === null || isNonnegativeSafeInteger(info.oldestFetchedAt))) {
            details.set(id, { tileCount: info.tileCount, oldestFetchedAt: info.oldestFetchedAt })
          }
        }
      }
      return readRegionByteTotals(body.regions)
    } catch {
      return null
    }
  }

  const statusFromSnapshot = (snapshot: WarmSnapshot): RegionStatus => {
    if (snapshot.state === 'done' && snapshot.errors === 0) return 'ready'
    if (snapshot.state === 'capped' || snapshot.state === 'cancelled' || snapshot.state === 'diskPressure') return snapshot.state
    return 'error'
  }

  // Map a terminal warm snapshot to the persisted region status. A running snapshot leaves the region
  // untouched. A terminal snapshot writes status, lastDownloadedAt, and the container region_bytes.
  const reconcile = async (address: string, regionId: string, snapshot: WarmSnapshot): Promise<boolean> => {
    if (snapshot.state === 'running') return true
    const region = listRegions(dataDir).find((candidate) => candidate.id === regionId)
    if (region === undefined) return true
    const result = await regionBytes(address, regionId, region.bytes)
    const status = statusFromSnapshot(snapshot)
    const patch: Partial<SavedRegion> = {}
    if (region.status !== status || (status === 'ready' && region.lastDownloadedAt === null)) {
      patch.status = status
      if (status === 'ready') patch.lastDownloadedAt = nowUnixSecs()
    }
    if (result.authoritative && region.bytes !== result.bytes) patch.bytes = result.bytes
    if (Object.keys(patch).length > 0) persistRegionUpdate(dataDir, regionId, patch)
    return result.authoritative
  }

  // A region whose job is gone must not stay downloading.
  const reconcileLostJob = (regionId: string): void => {
    const region = listRegions(dataDir).find((r) => r.id === regionId)
    if (region && region.status === 'downloading') {
      persistRegionUpdate(dataDir, regionId, { status: 'error' })
    }
  }

  type JobLookup = WarmJobSnapshot | 'gone' | 'unreachable'

  const lookupJobByRegion = async (address: string, regionId: string): Promise<JobLookup> => {
    try {
      const response = await fetchImpl(`http://${address}${CONTAINER_WARM_PATH}/region/${encodeURIComponent(regionId)}`)
      if (response.status === 404) return 'gone'
      if (!response.ok) return 'unreachable'
      const body = await readBoundedResponseJson(response)
      return isWarmJobSnapshot(body) ? body : 'unreachable'
    } catch {
      return 'unreachable'
    }
  }

  const getJobSnapshot = async (address: string, jobId: string): Promise<WarmSnapshot | 'gone' | 'unreachable'> => {
    try {
      const response = await fetchImpl(`http://${address}${CONTAINER_WARM_PATH}/${encodeURIComponent(jobId)}`)
      if (response.status === 404) return 'gone'
      if (!response.ok) return 'unreachable'
      const body = await readBoundedResponseJson(response)
      return isWarmSnapshot(body) ? body : 'unreachable'
    } catch {
      return 'unreachable'
    }
  }

  const reconcileOne = async (regionId: string): Promise<void> => {
    const address = getAddress()
    if (address === null) return
    let jobId = regionJobs.get(regionId)
    if (jobId === undefined) {
      const lookup = await lookupJobByRegion(address, regionId)
      if (lookup === 'unreachable') return
      if (lookup === 'gone') {
        try {
          reconcileLostJob(regionId)
          trackedRegions.delete(regionId)
        } catch (error) {
          app.debug('Lost region-job reconciliation persistence failed:', error)
        }
        return
      }
      jobId = lookup.jobId
      regionJobs.set(regionId, jobId)
      if (lookup.state !== 'running') {
        try {
          const authoritative = await reconcile(address, regionId, lookup)
          if (authoritative) {
            trackedRegions.delete(regionId)
            regionJobs.delete(regionId)
          }
        } catch (error) {
          app.debug('Region reconciliation persistence failed:', error)
        }
        return
      }
    }

    const snapshot = await getJobSnapshot(address, jobId)
    if (snapshot === 'unreachable') return
    if (snapshot === 'gone') {
      // Resolve by region on the next sweep in case a newer retained job superseded this exact id.
      regionJobs.delete(regionId)
      return
    }
    if (snapshot.state === 'running') return
    try {
      const authoritative = await reconcile(address, regionId, snapshot)
      if (authoritative) {
        trackedRegions.delete(regionId)
        regionJobs.delete(regionId)
      }
    } catch (error) {
      app.debug('Region reconciliation persistence failed:', error)
    }
  }

  const ensureReconciliationLoop = (): void => {
    if (!active || reconciliationLoop !== null || trackedRegions.size === 0) return
    reconciliationLoop = (async () => {
      for (;;) {
        if (!active || lifecycleController.signal.aborted || trackedRegions.size === 0) break
        await waitFor(pollIntervalMs)
        for (const regionId of [...trackedRegions].slice(0, MAX_SAVED_REGIONS)) {
          if (!active || lifecycleController.signal.aborted) break
          await reconcileOne(regionId)
          if (requestSpacingMs > 0) await waitFor(requestSpacingMs)
        }
      }
    })().catch((error: unknown) => {
      app.debug('Region reconciliation loop failed:', error)
    }).finally(() => {
      reconciliationLoop = null
      if (active && trackedRegions.size > 0) ensureReconciliationLoop()
    })
  }

  const trackRegionJob = (regionId: string, jobId?: string): void => {
    if (jobId !== undefined && validWarmJobId(jobId)) regionJobs.set(regionId, jobId)
    trackedRegions.add(regionId)
    ensureReconciliationLoop()
  }

  // The position-warm settings live in the regions store. GET returns just the positionWarm block and
  // POST merges ONLY the incoming positionWarm, preserving the saved regions, so saving settings never
  // drops a region.
  router.get('/api/position-warm/config', (_req, res) => {
    try {
      res.status(200).json(loadRegionsStore(dataDir).positionWarm)
    } catch (error) {
      storageFailure(res, error)
    }
  })

  router.post('/api/position-warm/config', async (req, res) => {
    if (!isRecord(req.body) || !('positionWarm' in req.body)) {
      res.status(400).json({ error: 'positionWarm is required' }); return
    }
    const { chartSourceById } = await loadChartSources()
    const patch = readPositionWarmPatch(req.body.positionWarm, chartSourceById)
    if (typeof patch === 'string') { res.status(400).json({ error: patch }); return }
    try {
      mutateRegionsStore(dataDir, (store) => {
        store.positionWarm = { ...store.positionWarm, ...patch }
      })
    } catch (error) {
      storageFailure(res, error); return
    }
    res.status(204).end()
  })

  router.post('/api/cache/config', async (req, res) => {
    const ttlDays = (req.body as { ttlDays?: unknown } | undefined)?.ttlDays
    if (typeof ttlDays !== 'number' || !Number.isInteger(ttlDays) || ttlDays < 0 || ttlDays > 365) {
      res.status(400).json({ error: 'ttlDays must be an integer between 0 and 365' }); return
    }
    // Persist to the store first, the source of truth, so the new TTL survives even when the container
    // is down: it is pushed on the next doStart. With no address this returns 503 after persisting,
    // which is intended.
    try {
      mutateRegionsStore(dataDir, (store) => { store.cacheScrollTtlDays = ttlDays })
    } catch (error) {
      storageFailure(res, error); return
    }
    deps.retentionPushes.saved(scrollTtlSecsFromDays(ttlDays))
    const address = withAddress(res); if (address === null) return
    try {
      // The queue hands this push what the store holds once it owns the queue, so a later save, or a
      // configuration push queued ahead of this one, cannot leave the container on an older value.
      const upstream = await deps.retentionPushes(async (ttlSecs) =>
        await fetchImpl(`http://${address}/cache/scroll-ttl`, warmInit({ ttlSecs })))
      if (!upstream.ok) {
        reportContainerStatus(res, upstream).json({ error: 'tilecache rejected cache configuration' }); return
      }
      res.status(204).end()
    } catch {
      unreachable(res, 502)
    }
  })

  router.post('/api/cache/clear-scroll', async (_req, res) => {
    const address = withAddress(res); if (address === null) return
    return relay(res, fetchImpl(`http://${address}/cache/clear-scroll`, { method: 'POST', headers: mutationHeaders() }))
  })

  router.get('/api/cache/stats', async (_req, res) => {
    const address = withAddress(res); if (address === null) return
    // Not a pure relay: the container stats are merged with ttlDays from the store (the plugin owns the
    // TTL persistence), so the panel reads the TTL and the cache breakdown in one round-trip.
    let response: Response
    try {
      response = await fetchImpl(`http://${address}${CONTAINER_STATS_PATH}`)
    } catch {
      unreachable(res, 502)
      return
    }
    let body: Record<string, unknown>
    try {
      const parsed = await readBoundedResponseJson(response)
      if (!isRecord(parsed)) throw new TypeError('tilecache statistics must be an object')
      body = parsed
    } catch {
      res.status(502).json({ error: 'tilecache returned malformed statistics' })
      return
    }
    try {
      const ttlDays = loadRegionsStore(dataDir).cacheScrollTtlDays
      reportContainerStatus(res, response).json({ ...body, ttlDays })
    } catch (error) {
      storageFailure(res, error)
    }
  })

  router.get('/api/geocode', async (req, res) => {
    if (deps.isGeocodingEnabled?.() === false) {
      res.status(404).json({ error: 'reverse geocoding is disabled' }); return
    }
    const address = withAddress(res); if (address === null) return
    const { lat, lon } = req.query ?? {}
    if (typeof lat !== 'string' || lat === '' || typeof lon !== 'string' || lon === '') {
      res.status(400).json({ error: 'lat and lon are required' }); return
    }
    return relay(res, fetchImpl(`http://${address}/geocode?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}`))
  })

  router.get('/api/sources', async (_req, res) => {
    const { CHART_SOURCES } = await loadChartSources()
    res.status(200).json(CHART_SOURCES.filter(isWarmableSource).map(({ id, title }) => ({ id, title })))
  })

  router.post('/api/cache/integrity', async (_req, res) => {
    const address = withAddress(res); if (address === null) return
    return relay(res, rawFetch(`http://${address}/cache/integrity`, { method: 'POST', headers: mutationHeaders(), signal: AbortSignal.any([lifecycleController.signal, AbortSignal.timeout(600_000)]) }))
  })

  router.get('/api/regions', async (_req, res) => {
    const address = getAddress()
    let regions: SavedRegion[]
    try {
      const { chartSourceById } = await loadChartSources()
      // The same rule the plugin start applies, so a time-dynamic id cannot linger in the saved
      // selection when a failed start meant the startup reconcile never ran.
      reconcilePositionWarmSources(dataDir, (id) => {
        const source = chartSourceById(id)
        return source !== undefined && isWarmableSource(source)
      })
      regions = listRegions(dataDir)
      const details = new Map<string, object>()
      const totals = address === null ? null : await allRegionBytes(address, details)
      // A region saved before a source became time-dynamic still lists it, and the container silently
      // stores nothing for it. Report those ids so a client does not present the region as complete.
      const dtos = regions.map((region) => ({
        ...region,
        // Binnacle 0.15.4 validates a closed status enum. Add the reason without breaking its list.
        ...(region.status === 'cancelled' ? { status: 'error', stopReason: region.status } : {}),
        ...(region.status === 'diskPressure' ? { status: 'capped', stopReason: region.status } : {}),
        ...details.get(region.id),
        unavailableSourceIds: region.sourceIds.filter((id) => chartSourceById(id) === undefined),
        timeDynamicSourceIds: timeDynamicSourceIds(region.sourceIds, chartSourceById),
        cachedBytes: totals?.[region.id] ?? (totals === null ? region.bytes : 0)
      }))
      res.status(200).json(dtos)
    } catch (error) {
      storageFailure(res, error)
    }
  })

  router.post('/api/regions', async (req, res) => {
    const { chartSourceById, estimateBytes } = await loadChartSources()
    const b = (req.body ?? {}) as { bbox?: unknown, sourceIds?: unknown, minzoom?: unknown, maxzoom?: unknown, name?: unknown }
    const { bbox, sourceIds, minzoom, maxzoom, name } = b
    const normalizedName = normalizePrintableText(name, MAX_REGION_NAME_LENGTH)
    // Validate BEFORE touching the container so an invalid body is a 400 even with no address.
    if (!isValidRegionBbox(bbox) ||
        !validSourceIds(sourceIds, false, chartSourceById) ||
        typeof minzoom !== 'number' || !Number.isInteger(minzoom) || minzoom < 0 || minzoom > MAX_WARM_ZOOM ||
        typeof maxzoom !== 'number' || !Number.isInteger(maxzoom) || maxzoom < 0 || maxzoom > MAX_WARM_ZOOM || minzoom > maxzoom ||
        normalizedName === undefined) {
      res.status(400).json({ error: `bbox must be within world bounds; sourceIds must be non-empty and unique; zooms must be integers from 0 to ${MAX_WARM_ZOOM}; name must be 1 to ${MAX_REGION_NAME_LENGTH} printable characters` }); return
    }
    // A time-dynamic source expires on a timer, so the container skips it and stores nothing for it.
    // Refusing here keeps the saved region honest about what it holds, and keeps the estimate below
    // from charging the regions budget for tiles that will never exist.
    const timeDynamic = timeDynamicSourceIds(sourceIds, chartSourceById)
    if (timeDynamic.length > 0) {
      res.status(400).json({ error: timeDynamicRejection(timeDynamic) }); return
    }
    const address = withAddress(res); if (address === null) return
    // Re-validate the byte estimate authoritatively server-side, upfront, with the SHARED estimateBytes
    // (so the panel and the plugin agree), and refuse over-budget BEFORE persisting or starting the job.
    let statsResponse: Response
    try {
      statsResponse = await fetchImpl(`http://${address}${CONTAINER_STATS_PATH}`)
    } catch {
      unreachable(res, 502); return
    }
    if (!statsResponse.ok) {
      reportContainerStatus(res, statsResponse).json({ error: 'tilecache statistics unavailable' }); return
    }
    let stats: ContainerStats | undefined
    try {
      stats = readContainerStats(await readBoundedResponseJson(statsResponse))
    } catch {
      stats = undefined
    }
    if (stats === undefined) {
      res.status(502).json({ error: 'tilecache returned malformed statistics' }); return
    }
    let estimate: number
    try {
      estimate = estimateBytes(sourceIds, bbox, [minzoom, maxzoom], stats.perSourceAvgBytes)
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) {
        res.status(400).json({ error: 'invalid region estimate inputs' }); return
      }
      throw error
    }
    if (estimate > stats.regionsFreeBytes) {
      res.status(400).json({ error: 'exceeds regions budget' }); return
    }
    try {
      if (listRegions(dataDir).length >= MAX_SAVED_REGIONS) {
        res.status(409).json({ error: `saved region limit is ${MAX_SAVED_REGIONS}` }); return
      }
    } catch (error) {
      storageFailure(res, error); return
    }
    const region: SavedRegion = {
      id: randomUUID(),
      name: normalizedName,
      bbox,
      sourceIds,
      minzoom,
      maxzoom,
      createdAt: nowUnixSecs(),
      lastDownloadedAt: null,
      lastAttemptAt: nowUnixSecs(),
      bytes: 0,
      status: 'downloading'
    }
    try {
      addRegion(dataDir, region)
    } catch (error) {
      storageFailure(res, error); return
    }
    const responseRegion = { ...region, cachedBytes: 0 }
    try {
      const warmResp = await fetchImpl(`http://${address}${CONTAINER_WARM_PATH}`, warmInit({ sources: sourceIds, bbox, minzoom, maxzoom, regionId: region.id }))
      if (!warmResp.ok) {
        const body = await containerErrorBody(warmResp, 'tilecache rejected warm start')
        try {
          removeRegion(dataDir, region.id)
        } catch (error) {
          storageFailure(res, error); return
        }
        reportContainerStatus(res, warmResp).json(body)
        return
      }
      const warmBody = (await readBoundedResponseJson(warmResp)) as { jobId?: unknown }
      if (!validWarmJobId(warmBody.jobId)) {
        trackRegionJob(region.id)
        res.status(202).json({ region: responseRegion, recovery: 'pending' })
        return
      }
      const jobId = warmBody.jobId
      trackRegionJob(region.id, jobId)
      res.status(200).json({ region: responseRegion, jobId })
    } catch {
      // The non-idempotent POST may have been accepted before its response was lost. Preserve the
      // durable region and recover the newest job through the region lookup contract.
      trackRegionJob(region.id)
      res.status(202).json({ region: responseRegion, recovery: 'pending' })
    }
  })

  router.delete('/api/regions/:id', async (req, res) => {
    const id = req.params.id
    let exists: boolean
    try {
      exists = listRegions(dataDir).some((region) => region.id === id)
    } catch (error) {
      storageFailure(res, error); return
    }
    if (!exists) {
      res.status(404).json({ error: 'no such region' }); return
    }
    // Drop the container pins FIRST, then remove the region from the store only when that succeeds. The
    // container delete is idempotent, so a region that was never downloaded still succeeds. If the
    // container address is absent or the delete fails, return 503 and leave the region in the store so
    // the user can retry: removing it first would orphan its region_tiles pins and permanently shrink
    // regionsFreeBytes.
    const address = withAddress(res); if (address === null) return
    try {
      const r = await fetchImpl(`http://${address}${CONTAINER_REGION_PATH}/${encodeURIComponent(id)}`, { method: 'DELETE', headers: mutationHeaders() })
      if (!r.ok) {
        reportContainerStatus(res, r).json(await containerErrorBody(r, 'tilecache could not delete the region')); return
      }
    } catch {
      unreachable(res, 503); return
    }
    try {
      removeRegion(dataDir, id)
    } catch (error) {
      storageFailure(res, error); return
    }
    trackedRegions.delete(id)
    regionJobs.delete(id)
    res.status(204).end()
  })

  router.get('/api/regions/:id/status', async (req, res) => {
    const id = req.params.id
    try {
      if (!listRegions(dataDir).some((region) => region.id === id)) {
        res.status(404).json({ error: 'no such region' }); return
      }
    } catch (error) {
      storageFailure(res, error); return
    }
    const address = withAddress(res); if (address === null) return
    let snapshot: WarmSnapshot | WarmJobSnapshot | 'gone' | 'unreachable'
    const knownJobId = regionJobs.get(id)
    snapshot = knownJobId === undefined
      ? await lookupJobByRegion(address, id)
      : await getJobSnapshot(address, knownJobId)
    if (snapshot === 'gone' && knownJobId !== undefined) {
      // The exact job can expire while a newer job for the same region remains retained.
      snapshot = await lookupJobByRegion(address, id)
    }
    if (snapshot === 'unreachable') {
      res.status(502).json({ error: 'tilecache status unavailable' }); return
    }
    if (snapshot === 'gone') {
      try {
        reconcileLostJob(id)
      } catch (error) {
        storageFailure(res, error); return
      }
      res.status(404).json({ error: 'no job for region' }); return
    }
    if ('jobId' in snapshot) regionJobs.set(id, snapshot.jobId)
    try {
      const authoritative = await reconcile(address, id, snapshot)
      if (!authoritative && snapshot.state !== 'running') {
        const jobId = 'jobId' in snapshot ? snapshot.jobId : knownJobId
        trackRegionJob(id, jobId)
      }
    } catch (error) {
      storageFailure(res, error); return
    }
    res.status(200).json(snapshot.state === 'diskPressure'
      ? { ...snapshot, state: 'capped', stopReason: snapshot.state }
      : snapshot)
  })

  const archiveRequest = async (address: string, operation: 'export' | 'import', data: unknown): Promise<Response> =>
    await rawFetch(`http://${address}/archive/${operation}`, {
      ...warmInit(data),
      signal: AbortSignal.any([lifecycleController.signal, AbortSignal.timeout(600_000)])
    })

  router.post('/api/regions/:id/export', async (req, res) => {
    const address = withAddress(res); if (address === null) return
    const region = listRegions(dataDir).find((row) => row.id === req.params.id)
    if (region === undefined) { res.status(404).json({ error: 'no such region' }); return }
    if (region.status !== 'ready') { res.status(409).json({ error: 'download must be complete' }); return }
    await relay(res, archiveRequest(address, 'export', region))
  })

  router.post('/api/regions/import', async (req, res) => {
    const address = withAddress(res); if (address === null) return
    if (!isRecord(req.body) || typeof req.body.archive !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(req.body.archive)) {
      res.status(400).json({ error: 'expected an archive UUID' }); return
    }
    if (listRegions(dataDir).length >= MAX_SAVED_REGIONS) { res.status(409).json({ error: 'saved region limit reached' }); return }
    const id = randomUUID()
    let result: unknown
    try {
      const response = await archiveRequest(address, 'import', { id, archive: req.body.archive })
      if (!response.ok) { reportContainerStatus(res, response).json({ error: 'archive unavailable, incompatible or over budget' }); return }
      result = await readBoundedResponseJson(response)
    } catch { unreachable(res, 502); return }
    try {
      const region = isRecord(result) && isRecord(result.region)
        ? parseRegionState({ ...result.region, id, bytes: result.bytes }, new Set<string>())
        : undefined
      const { chartSourceById } = await loadChartSources()
      if (region?.status !== 'ready' || !validSourceIds(region.sourceIds, false, chartSourceById) || timeDynamicSourceIds(region.sourceIds, chartSourceById).length > 0) {
        throw new Error('invalid archive metadata')
      }
      addRegion(dataDir, region)
      res.status(200).json({ region })
    } catch (error) {
      await fetchImpl(`http://${address}/cache/region/${id}`, { method: 'DELETE', headers: mutationHeaders() }).catch(() => {})
      storageFailure(res, error)
    }
  })

  router.post('/api/regions/:id/cancel', async (req, res) => {
    const id = req.params.id
    if (!listRegions(dataDir).some((region) => region.id === id)) {
      res.status(404).json({ error: 'no such region' }); return
    }
    const address = withAddress(res); if (address === null) return
    const job = await lookupJobByRegion(address, id)
    if (job === 'unreachable') { unreachable(res, 502); return }
    if (job === 'gone' || job.state !== 'running') {
      res.status(409).json({ error: 'no active download' }); return
    }
    try {
      const response = await fetchImpl(`http://${address}/warm/${encodeURIComponent(job.jobId)}/cancel`, { method: 'POST', headers: mutationHeaders() })
      if (!response.ok) { reportContainerStatus(res, response).json({ error: 'cancel rejected' }); return }
      trackRegionJob(id, job.jobId)
      res.status(204).end()
    } catch { unreachable(res, 502) }
  })

  router.post('/api/regions/:id/redownload', async (req, res) => {
    const id = req.params.id
    let region: SavedRegion | undefined
    try {
      region = listRegions(dataDir).find((r) => r.id === id)
    } catch (error) {
      storageFailure(res, error); return
    }
    if (!region) { res.status(404).json({ error: 'no such region' }); return }
    // A region saved before a source became time-dynamic still lists it. Unlike POST /api/regions this
    // is not a selection the caller is making now, so send the storable subset rather than refuse a
    // retry, and refuse only when nothing in the region can be stored at all.
    const { chartSourceById } = await loadChartSources()
    const warmable = warmableSourceIds(region.sourceIds, chartSourceById)
    if (warmable.length === 0) {
      const timeDynamic = timeDynamicSourceIds(region.sourceIds, chartSourceById)
      res.status(400).json({
        error: timeDynamic.length > 0
          ? timeDynamicRejection(timeDynamic)
          : `no source in this region is in the chart catalog: ${region.sourceIds.join(', ')}`
      }); return
    }
    const address = withAddress(res); if (address === null) return
    // No upfront estimate gate here, unlike POST /api/regions. The container stages the replacement
    // under a temporary id, credits the target's current bytes during the download, and atomically
    // swaps the pins only when the final set fits the live budget.
    try {
      const warmResp = await fetchImpl(`http://${address}${CONTAINER_WARM_PATH}`, warmInit({
        sources: warmable, bbox: region.bbox, minzoom: region.minzoom, maxzoom: region.maxzoom, regionId: region.id
      }))
      if (!warmResp.ok) {
        reportContainerStatus(res, warmResp).json(await containerErrorBody(warmResp, 'tilecache rejected re-download'))
        return
      }
      const body = (await readBoundedResponseJson(warmResp)) as { jobId?: unknown }
      if (!validWarmJobId(body.jobId)) {
        trackRegionJob(id)
        try {
          persistRegionUpdate(dataDir, id, { status: 'downloading', lastAttemptAt: nowUnixSecs() })
        } catch (error) {
          storageFailure(res, error); return
        }
        res.status(202).json({ recovery: 'pending' }); return
      }
      const { jobId } = body as { jobId: string }
      regionJobs.set(id, jobId)
      trackedRegions.add(id)
      try {
        persistRegionUpdate(dataDir, id, { status: 'downloading', lastAttemptAt: nowUnixSecs() })
      } catch (error) {
        ensureReconciliationLoop()
        storageFailure(res, error); return
      }
      ensureReconciliationLoop()
      res.status(200).json({ jobId })
    } catch {
      trackRegionJob(id)
      try {
        persistRegionUpdate(dataDir, id, { status: 'downloading', lastAttemptAt: nowUnixSecs() })
      } catch (error) {
        storageFailure(res, error); return
      }
      res.status(202).json({ recovery: 'pending' })
    }
  })

  const handle: RegionsRoutesHandle = {
    start () {
      if (active) return
      active = true
      lifecycleController = new AbortController()
      try {
        for (const region of listRegions(dataDir)) {
          if (region.status === 'downloading') trackRegionJob(region.id)
        }
      } catch (error) {
        app.debug('Cannot resume saved-region reconciliation:', error)
      }
      ensureReconciliationLoop()
    },
    async stop () {
      if (!active) return
      active = false
      lifecycleController.abort()
      if (reconciliationLoop !== null) await reconciliationLoop
      trackedRegions.clear()
      regionJobs.clear()
    }
  }
  return handle
}
