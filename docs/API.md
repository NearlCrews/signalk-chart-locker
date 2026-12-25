# HTTP API

Most Chart Locker routes are mounted below `/plugins/signalk-chart-locker`. Discovered PMTiles
charts are additionally published through the Signal K `charts` resource API at the server root,
which is how chart clients find them. This reference documents the maintained plugin-facing API. The
Rust container routes are private implementation details and should not be exposed outside the
Signal K host.

## Access control

Signal K applies its administrator middleware to the root plugin router. Chart Locker mounts
management routes under `/api` only on that root and fails closed on an incomplete host router.
When server security is disabled, Signal K allows unauthenticated access to the management API.
Enable server security before sharing access with untrusted clients.

On Signal K server 2.31 or newer, the tile, style, readiness, and PMTiles GET routes use the
`readonly` access scope and are available to authenticated `readonly`, `readwrite`, and
administrator users. An older server has no such scope and limits every plugin route to
administrators. When Signal K security is disabled, the read routes remain available to every client.
Tile source identifiers come from the trusted source catalog, and PMTiles files must be present in
the discovered registry.

Chart management, saved-region management, cache configuration, cache clearing, and reverse
geocoding require administrator access on secured servers. A 401 or 403 from an `/api` route should be checked against
`/skServer/loginStatus` before prompting the user to sign in because a valid non-administrator
session and a route-permission failure are distinct conditions. A 401 always concerns the caller's
own Signal K session: the tile-cache container authenticates the plugin with a private control token
the caller cannot influence, so a container rejection of that token is reported as 502, never
relayed as the caller's 401. A container 503 is relayed as 503, with the container's `Retry-After`
when it sent one, because a shed or shutting-down container is retryable.

The plugin also describes these routes to the server in OpenAPI form, which the admin interface lists
with its other API documentation.

## Browser-facing routes

| Method | Route | Purpose |
| ------ | ----- | ------- |
| GET | `/tiles/ready` | Returns 200 when the container is addressable, healthy, and configured, otherwise 503 |
| GET | `/tile/:source/:z/:x/:y` | Streams a raster or vector tile through the cache |
| GET | `/style/:source` | Returns a cached vector style with its sprite URL rewritten to the same origin |
| GET | `/style/:source/*` | Streams style tiles, glyphs, and sprites |
| GET | `/pmtiles/:file` | Serves a discovered PMTiles archive with ETag, conditional request, and byte-range support |

## Chart resources

Discovered PMTiles archives are published as Signal K `charts` resources. Chart Locker registers a v2
resource provider for `charts` and also serves the v1 read routes directly:

| Method | Route | Purpose |
| ------ | ----- | ------- |
| GET | `/signalk/v1/api/resources/charts` | Every valid chart, keyed by identifier |
| GET | `/signalk/v1/api/resources/charts/:identifier` | One local chart, or pass the request to the next provider |

Each resource carries `identifier`, `name`, `description`, `type` (always `tilelayer`), `scale`,
`minzoom`, `maxzoom`, `format`, `layers`, an optional `bounds`, and `url` and `tilemapUrl` pointing
at `/plugins/signalk-chart-locker/pmtiles/<file>`. The v2 API also returns a single
property of a chart as `{ "value": ... }`. Writes are refused: the provider implements
`setResource` and `deleteResource` as errors, because chart metadata is edited through
`POST /api/charts/:id/override`.

Vector (MVT) and raster (PNG, JPEG, WebP, and AVIF) archives are accepted. An archive with any other
tile type is reported as invalid and is not published.

While `signalk-pmtiles-plugin` is enabled, `/pmtiles/:file` and the chart-management routes return 409
because that plugin owns the charts. While Chart Locker itself is stopped, or still starting before
discovery has answered, they return 503 instead, since no provider conflict exists. In both states the
v1 chart routes pass the request on to the next handler, so the other plugin's v1 routes at the same
paths keep answering.

## Cache management

| Method | Route | Request | Response |
| ------ | ----- | ------- | -------- |
| GET | `/api/cache-info` | None | Free GiB, recommended cap, measured storage, and fallback state |
| GET | `/api/cache/stats` | None | Cache totals, budgets, source state, readiness, filesystem state, diagnostics, and persisted `ttlDays` |
| POST | `/api/cache/integrity` | None | Runs SQLite integrity check and returns `{ "ok": true }` on success |
| POST | `/api/cache/config` | `{ "ttlDays": 0..365 }` | 204 after persistence and container acceptance |
| POST | `/api/cache/clear-scroll` | None | Container totals for freed rows and bytes |

`ttlDays` must be an integer. A value of 0 disables age-based removal. The setting is persisted before
the container call, so a 503 or 502 still leaves it ready for the next plugin start. The container
call waits for any configuration push already in flight and then sends the stored value, so the
container always ends on the most recent save. A non-success
container response is reported rather than converted to success: a status describing the request is
relayed, as is a retryable 503, while a container control-token rejection or outright server fault
becomes 502.

Important cache-stat fields include:

```json
{
  "rows": 2480,
  "bytes": 734003200,
  "cap": 8589934592,
  "pinnedBytes": 314572800,
  "scrollBytes": 419430400,
  "regionsBudgetBytes": 4294967296,
  "regionsFreeBytes": 3980394496,
  "positionWarmBytes": 52428800,
  "availableBytes": 44560285696,
  "minimumHeadroomBytes": 268435456,
  "diskPressure": false,
  "perSourceAvgBytes": {
    "seamark": 28412.75
  },
  "configured": true,
  "ttlDays": 30,
  "bySource": [],
  "upstream": {},
  "diagnostics": {
    "diskPressureEvents": 0,
    "warmRejections": 0,
    "configPushes": 1,
    "cacheOperationErrors": 0
  }
}
```

The `upstream` object is keyed by catalog source ID. Each observed source reports `online`,
`failures` since process start and `retryAt` (Unix seconds, zero after success), alongside its
adaptive timeout. An absent source has no observations. A request during backoff uses eligible
cached data without probing the provider.

## Saved regions

| Method | Route | Purpose |
| ------ | ----- | ------- |
| GET | `/api/sources` | Lists downloadable sources with `id` and `title` |
| GET | `/api/regions` | Lists metadata with `cachedBytes`, `tileCount` and `oldestFetchedAt` when available |
| POST | `/api/regions` | Validates, estimates, persists, and starts a region warm |
| GET | `/api/regions/:id/status` | Returns the active warm snapshot and reconciles terminal state |
| POST | `/api/regions/:id/redownload` | Resumes or refreshes a region, keeping the last complete set until promotion |
| POST | `/api/regions/:id/cancel` | Requests cancellation of the latest running job (204), or 409 if none |
| POST | `/api/regions/:id/export` | Writes a ready region beside the cache database and returns `archive` and `entries` |
| POST | `/api/regions/import` | Accepts `{ "archive": "<uuid>" }` and returns `region` with a new local ID |
| DELETE | `/api/regions/:id` | Removes container pins, then durable metadata |

Create request:

```json
{
  "name": "North Channel",
  "bbox": [-84.9, 45.7, -84.1, 46.2],
  "sourceIds": ["seamark"],
  "minzoom": 6,
  "maxzoom": 14
}
```

Validation rules:

- `bbox` is `[west, south, east, north]`, finite, and within longitude -180 through 180 and latitude
  -90 through 90. West greater than east represents an antimeridian-crossing region.
- `sourceIds` contains 1 through 64 unique identifiers from the shared chart-source catalog, each no
  longer than 256 characters.
- No selected source may be time-dynamic. The catalog marks such a source with `maxAgeSeconds`,
  meaning its tiles expire on a timer, so the cache never stores it ahead of time. Selecting one
  returns 400 naming the offending identifiers.
- Zooms are integers from 0 through 24, and `minzoom` cannot exceed `maxzoom`.
- The trimmed name contains 1 through 120 characters.
- The server planning estimate must fit `regionsFreeBytes` before the region is persisted.
  `perSourceAvgBytes` contains measured means and may contain fractional byte values. The plugin
  rounds each mean up before estimation so the admission check remains conservative. The container
  also enforces actual tile-count and transferred-byte limits while downloading.

`lastAttemptAt` records when a download started. Only a successful download advances
`lastDownloadedAt`. Times are Unix seconds. Tile count and oldest fetch time describe successful
tile rows in the promoted region, excluding negative responses and separate style assets.
`oldestFetchedAt` is null for an empty set. For compatibility with Binnacle 0.15.4, the region list
uses `status: "error"` with `stopReason: "cancelled"` after cancellation. Low disk space produces
`status: "capped"` with `stopReason: "diskPressure"`. A budget cap has no stop reason. The job
endpoint likewise reports disk pressure as `state: "capped"` with the same reason and preserves
its existing `state: "cancelled"` value.

Archives use UUID filenames with a `.clr` extension. Requests accept the UUID only. A busy archive
operation returns 409. An incompatible, incomplete or over-budget archive returns 422. See the
[offline transfer instructions](OPERATIONS.md#transfer-a-region).

A successful create response contains `{ "region": ..., "jobId": "..." }`, with
`region.cachedBytes` initialized to `0`. Because warm starts are non-idempotent, an accepted create
whose response is lost or lacks a valid identifier returns HTTP 202 with
`{ "region": ..., "recovery": "pending" }`; that region also includes `cachedBytes: 0`.

A successful re-download response contains `{ "jobId": "..." }`. An accepted re-download whose
response is lost or lacks a valid identifier returns HTTP 202 with `{ "recovery": "pending" }`.

A region saved before one of its sources became time-dynamic keeps listing that source. Re-download
sends only the sources the cache will store, rather than refusing the retry, and returns 400 only when
the region has no storable source left. Each listed region reports its unstorable identifiers so a
client does not present the region as complete:

- `unavailableSourceIds`: identifiers the chart-source catalog no longer carries.
- `timeDynamicSourceIds`: identifiers the catalog still carries but marks with `maxAgeSeconds`, so
  nothing was ever stored for them.

In either recovery case, the durable region remains `downloading` while the plugin recovers the
retained job by region ID. A deterministic container rejection does not enter recovery pending.

## Position warming

| Method | Route | Purpose |
| ------ | ----- | ------- |
| GET | `/api/position-warm/config` | Returns the current position-warm settings |
| POST | `/api/position-warm/config` | Merges a validated `positionWarm` patch without changing regions |

Example patch:

```json
{
  "positionWarm": {
    "enabled": true,
    "radiusMeters": 3704,
    "moveThresholdMeters": 1852,
    "intervalSecs": 60,
    "baseZoom": 12,
    "sources": ["openstreetmap"]
  }
}
```

Limits are documented in the [operations guide](OPERATIONS.md#position-warming). Unknown fields are
ignored, but every recognized field that is supplied must have the documented type and range.
`sources` follows the same time-dynamic rule as a saved region: a source the catalog marks with
`maxAgeSeconds` is refused with 400 naming it, rather than accepted and then dropped at the next
plugin start.

## Chart management

| Method | Route | Purpose |
| ------ | ----- | ------- |
| GET | `/api/charts` | Lists valid charts, stored overrides, invalid archives, and discovery status |
| POST | `/api/charts/rescan` | Waits for a serialized discovery scan and returns its status |
| POST | `/api/charts/:id/override` | Merges validated display metadata for a known chart |

Override bodies may contain:

- `name`: trimmed, 1 through 120 characters
- `description`: trimmed, up to 1,000 characters
- `scale`: finite, positive, and no greater than `Number.MAX_SAFE_INTEGER`

At least one recognized field is required. A successful override is persisted, then the route waits
for the serialized rescan that applies it. A rescan failure returns 500 instead of reporting stale
chart metadata as a successful update.

## Reverse geocoding

`GET /api/geocode?lat=<latitude>&lon=<longitude>` relays a guarded request through the container to
the allowlisted Nominatim service. Both query parameters are required. When geocoding is enabled, the
endpoint sends only the requested point rounded to five decimal places. The container serializes all
clients to at most one provider request per second and caches up to 256 successful coordinate lookups
in memory for 24 hours. The cache does not survive a container restart. When `geocodingEnabled` is
false, the private container endpoint and this proxy return 404 without contacting Nominatim.

## Common error statuses

| Status | Meaning |
| ------ | ------- |
| 400 | Malformed request body, or a rejected value: bounds, zooms, sources, estimate data, or a region estimate above the saved-regions budget |
| 404 | Unknown chart, region, source, or warm job, or reverse geocoding is disabled |
| 409 | PMTiles management is disabled by a provider conflict, the saved-region limit is reached, a region warm is already active, or deletion could not stop an active warm |
| 429 | The container warm-job limit is active |
| 500 | The plugin could not persist saved-region, position-warm, or chart-override state, a chart rescan failed, or a route failed unexpectedly |
| 502 | The container request failed, returned an invalid response, rejected the plugin's control token, or reported an outright server fault |
| 503 | The tile-cache container, its address, or a required internal service is temporarily unavailable, the container shed the request while busy, or the PMTiles provider is not running because Chart Locker is stopped or starting. Retryable, and carries `Retry-After` when the container supplied one |
| 507 | The plugin could not persist state because the filesystem is full or over quota (`ENOSPC` or `EDQUOT`). Free disk space and retry |
