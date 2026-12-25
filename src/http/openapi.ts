/** The OpenAPI description of the plugin's HTTP routes. The server publishes it in the admin API
 * documentation. docs/API.md is the full reference, and a test holds this list to the routes the
 * plugin mounts. */

import { PLUGIN_MOUNT_PATH, PLUGIN_NAME } from '../shared/plugin-id.js'

const OTHER_RESPONSES = {
  400: 'The request body or a parameter was rejected.',
  404: 'No such chart, region, source, or job, or the feature is switched off.',
  304: 'Not changed since the copy the client holds.',
  409: 'The current state refuses the request, such as a provider conflict or an active download.',
  422: 'Archive unavailable, incompatible or over budget.',
  416: 'The requested byte range lies outside the file.',
  429: 'The container is at its download job limit.',
  500: 'The plugin could not save its state, or the route failed unexpectedly.',
  502: 'The tile-cache container failed or returned an invalid response.',
  503: 'The tile-cache container or the chart provider is not available yet. Retryable.',
  507: 'The disk is full or over quota.'
} as const

interface RouteDetails {
  /** The success status and what it carries. */
  success?: Record<number, string>
  others?: Array<keyof typeof OTHER_RESPONSES>
  query?: Record<string, object>
  body?: { properties: Record<string, object>, required?: string[] }
}

const NUMBER = { type: 'number' }
const INTEGER = { type: 'integer' }
const STRING = { type: 'string' }
const STRINGS = { type: 'array', items: STRING }

function operation (path: string, tag: string, summary: string, details: RouteDetails = {}): object {
  const parameters = [
    ...[...path.matchAll(/\{(\w+)\}/g)].map((match) => ({ name: match[1], in: 'path', required: true, schema: STRING })),
    ...Object.entries(details.query ?? {}).map(([name, schema]) => ({ name, in: 'query', required: true, schema }))
  ]
  const responses = {
    ...Object.fromEntries(Object.entries(details.success ?? { 200: 'Success.' }).map(([status, description]) => [status, { description }])),
    ...Object.fromEntries((details.others ?? []).map((status) => [status, { description: OTHER_RESPONSES[status] }]))
  }
  return {
    tags: [tag],
    summary,
    ...(parameters.length > 0 ? { parameters } : {}),
    ...(details.body === undefined
      ? {}
      : { requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', ...details.body } } } } }),
    responses
  }
}

const TILES = 'Tiles and charts'
const CACHE = 'Cache'
const REGIONS = 'Saved regions'
const WARMING = 'Position warming'
const CHARTS = 'Chart management'
const GEOCODING = 'Reverse geocoding'

type Method = 'get' | 'post' | 'delete'

const ROUTES: Array<[Method, string, string, string, RouteDetails?]> = [
  ['get', '/tiles/ready', TILES, 'Whether the tile cache is ready to serve.', { success: { 200: 'Ready.' }, others: [503] }],
  ['get', '/tile/{source}/{z}/{x}/{y}', TILES, 'One raster or vector tile, through the cache.', { others: [400, 404, 502, 503] }],
  ['get', '/style/{source}', TILES, 'A cached vector style.', { others: [400, 404, 502, 503] }],
  ['get', '/style/{source}/{path}', TILES, 'A tile, glyph, or sprite that a style uses. The path may hold several segments.', { others: [400, 404, 502, 503] }],
  ['get', '/pmtiles/{file}', TILES, 'A local PMTiles archive, with byte ranges and conditional requests.', {
    success: { 200: 'The whole archive.', 206: 'The requested byte range.' },
    others: [304, 404, 409, 416, 500, 503]
  }],
  ['get', '/api/cache-info', CACHE, 'Free disk space and the recommended cache cap.'],
  ['get', '/api/cache/stats', CACHE, 'Cache totals, budgets, sources, and diagnostics.', { others: [502, 503] }],
  ['post', '/api/cache/config', CACHE, 'Set how many days unpinned tiles are kept. 0 keeps them until space runs out.', {
    success: { 204: 'Saved, and accepted by the container.' },
    others: [400, 500, 502, 503, 507],
    body: { properties: { ttlDays: { type: 'integer', minimum: 0, maximum: 365 } }, required: ['ttlDays'] }
  }],
  ['post', '/api/cache/clear-scroll', CACHE, 'Delete every tile that no saved region pins.', { others: [502, 503] }],
  ['post', '/api/regions/{id}/export', REGIONS, 'Write a portable archive on the cache volume.', { others: [404, 409, 422, 502, 503] }],
  ['post', '/api/regions/import', REGIONS, 'Restore a region from a trusted archive on the cache volume.', { body: { properties: { archive: { type: 'string', format: 'uuid' } }, required: ['archive'] }, others: [400, 409, 422, 500, 502, 503, 507] }],
  ['get', '/api/sources', REGIONS, 'List chart sources eligible for download.'],
  ['post', '/api/cache/integrity', CACHE, 'Check SQLite integrity without changing the cache.', { others: [502, 503] }],
  ['post', '/api/regions/{id}/cancel', REGIONS, 'Cancel an active download and keep completed work.', { success: { 204: 'Cancellation requested.' }, others: [404, 409, 502, 503] }],
  ['get', '/api/regions', REGIONS, 'List the saved regions.', { others: [500] }],
  ['post', '/api/regions', REGIONS, 'Save a region and start downloading it.', {
    success: { 200: 'Saved, and the download started.', 202: 'Saved. The download was accepted, and its job is still being recovered.' },
    others: [400, 409, 429, 500, 502, 503, 507],
    body: {
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 120 },
        bbox: { type: 'array', items: NUMBER, minItems: 4, maxItems: 4, description: 'West, south, east, and north, in degrees.' },
        sourceIds: { ...STRINGS, minItems: 1, maxItems: 64 },
        minzoom: { type: 'integer', minimum: 0, maximum: 24 },
        maxzoom: { type: 'integer', minimum: 0, maximum: 24 }
      },
      required: ['name', 'bbox', 'sourceIds', 'minzoom', 'maxzoom']
    }
  }],
  ['delete', '/api/regions/{id}', REGIONS, 'Delete a region and release its tiles.', { success: { 204: 'Deleted.' }, others: [404, 409, 500, 502, 503, 507] }],
  ['get', '/api/regions/{id}/status', REGIONS, 'The progress of a region download.', { others: [404, 500, 502, 503] }],
  ['post', '/api/regions/{id}/redownload', REGIONS, 'Download a saved region again.', {
    success: { 200: 'The download started.', 202: 'The download was accepted, and its job is still being recovered.' },
    others: [400, 404, 409, 429, 500, 502, 503, 507]
  }],
  ['get', '/api/position-warm/config', WARMING, 'The position-warming settings.', { others: [500] }],
  ['post', '/api/position-warm/config', WARMING, 'Change position-warming settings. Fields left out keep their value.', {
    success: { 204: 'Saved.' },
    others: [400, 500, 507],
    body: {
      properties: {
        positionWarm: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            radiusMeters: NUMBER,
            moveThresholdMeters: NUMBER,
            intervalSecs: NUMBER,
            baseZoom: INTEGER,
            sources: STRINGS
          }
        }
      },
      required: ['positionWarm']
    }
  }],
  ['get', '/api/charts', CHARTS, 'List the charts found, their overrides, and the archives that were rejected.', { others: [409, 503] }],
  ['post', '/api/charts/rescan', CHARTS, 'Scan the charts directory again.', { others: [409, 500, 503] }],
  ['post', '/api/charts/{id}/override', CHARTS, "Change a chart's name, description, or scale.", {
    others: [400, 404, 409, 500, 503, 507],
    body: {
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 120 },
        description: { type: 'string', maxLength: 1000 },
        scale: { type: 'number', exclusiveMinimum: true, minimum: 0 }
      }
    }
  }],
  ['get', '/api/geocode', GEOCODING, 'The place name at a position.', { others: [400, 404, 429, 502, 503], query: { lat: NUMBER, lon: NUMBER } }]
]

function buildPaths (): Record<string, Record<string, object>> {
  const paths: Record<string, Record<string, object>> = {}
  for (const [method, path, tag, summary, details] of ROUTES) {
    paths[path] = { ...paths[path], [method]: operation(path, tag, summary, details) }
  }
  return paths
}

const DOCUMENT = {
  openapi: '3.0.0',
  info: {
    title: `${PLUGIN_NAME} API`,
    version: '1.0.0',
    description: 'Tiles, styles, and local charts for chart clients, and the administrator routes under /api that manage them.'
  },
  servers: [{ url: PLUGIN_MOUNT_PATH }],
  paths: buildPaths()
}

export function getOpenApi (): object {
  return DOCUMENT
}
