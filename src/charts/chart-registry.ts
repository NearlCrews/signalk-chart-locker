/** Holds the discovered chart set and exposes it to the Signal K resources read path. The provider
 * methods and the v1 routes read the live registry, so discovery mutates the map and the registration
 * happens once. Signal K exposes no unregisterResourceProvider and Express no route deregistration,
 * so teardown clears the map: the provider then serves an empty set, and the v1 routes pass the
 * request on to the next handler. */

import type { ResourceProvider } from '@signalk/server-api'
import type { LngLatBbox } from 'signalk-chart-sources'
import type { DecodedPmtiles } from './pmtiles-metadata.js'
import { PLUGIN_MOUNT_PATH } from '../shared/plugin-id.js'

const SERVE_BASE = `${PLUGIN_MOUNT_PATH}/pmtiles`
export const DEFAULT_SCALE = 250000
const V1_CHARTS = '/signalk/v1/api/resources/charts'

export function serveUrl (fileName: string): string {
  return `${SERVE_BASE}/${encodeURIComponent(fileName)}`
}

export interface ChartRecord {
  identifier: string
  fileName: string
  filePath: string
  name: string
  description: string
  type: 'tilelayer'
  scale: number
  decoded: DecodedPmtiles
  /** File identity captured at decode time, so a rescan can skip re-decoding an unchanged file. */
  mtimeMs?: number
  mtimeNs?: bigint
  device?: bigint
  inode?: bigint
  bytes?: number
}

export interface ChartResource {
  identifier: string
  name: string
  description: string
  type: 'tilelayer'
  scale: number
  bounds?: LngLatBbox
  minzoom: number
  maxzoom: number
  format: string
  url: string
  tilemapUrl: string
  layers: string[]
}

export function chartResource (record: ChartRecord): ChartResource {
  const url = serveUrl(record.fileName)
  return {
    identifier: record.identifier,
    name: record.name,
    description: record.description,
    type: record.type,
    scale: record.scale,
    ...(record.decoded.bounds ? { bounds: record.decoded.bounds } : {}),
    minzoom: record.decoded.minzoom,
    maxzoom: record.decoded.maxzoom,
    format: record.decoded.format,
    url,
    tilemapUrl: url,
    layers: record.decoded.vectorLayers
  }
}

export class ChartRegistry {
  readonly #records = new Map<string, ChartRecord>()
  readonly #errors = new Map<string, string>()
  #lastScanAt: number | null = null

  set (record: ChartRecord): void {
    this.#records.set(record.identifier, record)
  }

  /** Publish one complete discovery snapshot without exposing a partially updated scan. */
  replace (records: Iterable<ChartRecord>, errors: Iterable<readonly [string, string]>, at = Date.now()): void {
    this.#records.clear()
    for (const record of records) this.#records.set(record.identifier, record)
    this.#errors.clear()
    for (const [fileName, error] of errors) this.#errors.set(fileName, error)
    this.#lastScanAt = at
  }

  clear (): void {
    this.#records.clear()
    this.#errors.clear()
    this.#lastScanAt = null
  }

  has (id: string): boolean {
    return this.#records.has(id)
  }

  filePathFor (id: string): string | undefined {
    return this.#records.get(id)?.filePath
  }

  /** The raw stored record (with its decoded metadata and file identity), for the rescan skip check. */
  record (id: string): ChartRecord | undefined {
    return this.#records.get(id)
  }

  records (): ChartRecord[] {
    return [...this.#records.values()]
  }

  list (): ChartResource[] {
    return this.records().map(chartResource)
  }

  get (id: string): ChartResource | undefined {
    const record = this.#records.get(id)
    return record ? chartResource(record) : undefined
  }

  setError (fileName: string, error: string): void {
    this.#errors.set(fileName, error)
  }

  errors (): Array<{ fileName: string, error: string }> {
    return [...this.#errors.entries()].map(([fileName, error]) => ({ fileName, error }))
  }

  markScanned (at = Date.now()): void {
    this.#lastScanAt = at
  }

  discoveryStatus (): { valid: number, invalid: number, lastScanAt: number | null } {
    return { valid: this.#records.size, invalid: this.#errors.size, lastScanAt: this.#lastScanAt }
  }
}

interface V1Res {
  json (body: unknown): void
  status (code: number): V1Res
  send (body: string): void
}

export interface ChartRouteApp {
  get (path: string, handler: (req: { params: Record<string, string> }, res: V1Res, next: () => void) => void): void
  registerResourceProvider (provider: ResourceProvider): void
}

interface ProviderHolder {
  registry: ChartRegistry
  isActive: () => boolean
}

// The v1 routes are mounted once per app, because Express has no way to remove them. A mutable holder
// lets a recreated plugin factory rebind the permanent routes to its new live registry.
const registeredApps = new WeakMap<object, ProviderHolder>()

/** The value at a dotted property path of a chart, or undefined when any step is not its own property. */
function propertyValue (resource: ChartResource, property: string): unknown {
  return property.split('.').reduce<unknown>(
    (value, key) => typeof value === 'object' && value !== null && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined,
    resource
  )
}

/**
 * Call this on every start. The server drops a plugin's resource providers whenever it stops the
 * plugin, which includes the restart after a settings change, so a provider registered only once
 * leaves the v2 API without charts until the server restarts.
 *
 * `isActive` says whether this provider is serving. The v1 routes sit on the server's own router
 * beside signalk-pmtiles-plugin's handlers for the same paths, and Express runs them in registration
 * order, so an inactive provider passes the request on rather than answering for charts it does not
 * hold. The v2 resources API merges providers itself and needs no such deferral.
 */
export function registerChartProvider (app: ChartRouteApp, registry: ChartRegistry, isActive: () => boolean = () => true): void {
  app.registerResourceProvider({
    type: 'charts',
    methods: {
      listResources: () => {
        // No server-side filtering; the local registry always returns all charts
        const out: Record<string, ChartResource> = {}
        for (const resource of registry.list()) out[resource.identifier] = resource
        return Promise.resolve(out)
      },
      getResource: (id: string, property?: string) => {
        const resource = registry.get(id)
        if (!resource) return Promise.reject(new Error(`Chart not found: ${id}`))
        if (!property) return Promise.resolve(resource)
        // The server merges the answers of every provider, so a single value travels as an object.
        const value = propertyValue(resource, property)
        return value === undefined ? Promise.reject(new Error(`Chart property not found: ${id}.${property}`)) : Promise.resolve({ value })
      },
      setResource: (_id: string, _value: unknown) => Promise.reject(new Error(`Not implemented: cannot set ${_id}`)),
      deleteResource: (_id: string) => Promise.reject(new Error(`Not implemented: cannot delete ${_id}`))
    }
  })

  // Reached only once the server has accepted the provider, so a thrown registration stays retryable.
  const existing = registeredApps.get(app)
  if (existing !== undefined) {
    existing.registry = registry
    existing.isActive = isActive
    return
  }
  const holder: ProviderHolder = { registry, isActive }
  registeredApps.set(app, holder)

  app.get(`${V1_CHARTS}/:identifier`, (req, res, next) => {
    if (!holder.isActive()) {
      next()
      return
    }
    const resource = holder.registry.get(req.params.identifier)
    if (resource) res.json(resource)
    else res.status(404).send('Not found')
  })
  app.get(V1_CHARTS, (_req, res, next) => {
    if (!holder.isActive()) {
      next()
      return
    }
    const out: Record<string, ChartResource> = {}
    for (const resource of holder.registry.list()) out[resource.identifier] = resource
    res.json(out)
  })
}
