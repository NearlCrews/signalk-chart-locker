# Operations

This guide covers the maintained operational behavior of Chart Locker.

## Runtime model

Chart Locker has two coordinated processes:

- The Node.js Signal K plugin owns configuration, saved-region metadata, PMTiles discovery and
  serving, the admin-gated management API, and browser-facing proxy routes.
- The Rust tile-cache container owns allowlisted upstream access, SQLite tile storage, eviction,
  warm jobs, vector-style assets, reverse geocoding, and cache statistics.

The plugin starts the container through `signalk-container`, resolves its private address, checks
health, and pushes the source allowlist and cache budgets. The internal container port should not be
published directly.

A secured Signal K server 2.31 or newer grants the tile, style, readiness, and PMTiles GET routes to
authenticated `readonly`, `readwrite`, and administrator users. An older secured server limits every
plugin route to administrators. Saved-region, cache, reverse-geocoding, and
chart-management routes remain administrator-only. On a secured server, use `/skServer/loginStatus`
to distinguish a signed-out browser, a non-administrator user, and an administrator session before
diagnosing an access failure.

## Readiness states

The configuration panel distinguishes all of these conditions. The plugin status line reports the
first five; disk pressure and slow upstream appear only in the panel, which reads them from cache
statistics.

| State | Meaning | Operator action |
| ----- | ------- | --------------- |
| Container unavailable | No internal address was resolved | Check `signalk-container` and the Podman or Docker runtime |
| Startup health pending | The address exists, but the startup probe did not pass yet | Wait briefly, then inspect the container health and logs |
| Host-side recovery pending | The resolved address failed one or more probes; recovery begins after three consecutive failures | Wait for automatic recovery, then inspect `signalk-container` if the status persists |
| Unconfigured | The service is running, but the source and budget push failed | Restart after the container is healthy and inspect `tilecache_config_push_failed` |
| Ready | SQLite is queryable and the configuration push succeeded | No action required |
| Disk pressure | Free space plus reusable cache pages are below the protected headroom | Free disk space or reduce the cache cap |
| Slow upstream | A source recently timed out and is using an increased timeout | Cached stale tiles continue to serve; verify internet and provider health |

`GET /health` on the container returns `databaseReady` and `configured`. It returns HTTP 503 only
when the SQLite probe fails. It intentionally remains HTTP 200 before the first configuration push so
the container manager can declare the service started and allow the plugin to push configuration.

At plugin start, a still-running container from the previous session that reports healthy and
configured is adopted immediately, so tile routes serve while the normal container reconcile and
configuration push proceed in the same start sequence. A healthy but unconfigured container is
adopted for management routes only, and public tile routes stay unavailable until the push lands.
If the reconcile then fails, the adoption is rolled back and the plugin reports the container
unavailable, exactly as it would have without adoption.

## Connections and restarts

Startup retries a missing manager or failed launch after five seconds, doubling the delay up to
five minutes. When Signal K sends a restart reason on a settings save, a healthy container with
the same image tag, mount and control token stays running. Budget, retention and low-data changes
apply live. A changed source catalog invalidates jobs using the old catalog. Disabling the plugin,
shutting down, or stopping without a reason stops the owned container. The process gives HTTP,
downloads and fills a shared eight-second drain plus one second for runtime shutdown.

A source that times out, loses its connection or returns HTTP 429 or a server error enters a retry
delay of five seconds to five minutes. Existing eligible tiles and learned styles remain available
during backoff. The panel reports the latest connection state and failures since container start.
Low-data mode uses the provider's `Cache-Control` freshness for static tile and asset reads, less
the reported `Age`, up to one year. Missing directives leave normal freshness in effect. Dynamic
overlays keep their shorter source limits.

## Cache capacity and disk safety

The configured cap controls tile bytes tracked by SQLite. Saved-region tiles are pinned and exempt
from scroll-cache eviction. The saved-regions budget limits the pinned set, while unpinned scroll
tiles may use the remaining cache capacity.

Before saving a region, the plugin estimates its size from the container's measured mean tile size
for each source. SQLite averages may be fractional, so the plugin rounds each mean up to the next
whole byte before comparing the estimate with `regionsFreeBytes`. This planning check remains
conservative, and the container still enforces the actual tile-count and byte limits during warming.

The cache keeps at least 256 MiB of filesystem space outside new cache writes for SQLite WAL growth
and other host activity. Free pages inside the cache database count toward that reserve, because
SQLite reuses them before it grows the file. When a write would consume that reserve:

- Live tile bytes are still returned to the requesting client.
- The tile is not stored.
- A disk-pressure counter is incremented.
- A saved-region download stops as `diskPressure` and keeps the region's previous pins.
- The panel reports the condition through cache statistics.

The safe clear action deletes only unpinned scroll rows. It does not remove saved-region tiles,
position-warm pins, or basemap assets owned by saved regions.

SQLite also retains the learned documents and upstream templates for up to four vector styles. The
first configuration push after a container restart restores entries whose complete catalog source
definition is unchanged, including the cache namespace used by pinned glyphs, sprites, and tiles.
A changed or removed style source deletes its retained metadata and must be learned again from the
upstream. This metadata is not removed by the safe clear action and remains usable offline past the
normal style freshness window.

The first authenticated configuration sets the cap before startup eviction. Configuration
publication continues if the requesting client disconnects. The container checks pinned bytes,
evicts eligible scroll data, then publishes settings. It reclaims free SQLite pages in the
background. A cap below pinned saved coverage
is rejected before eviction. The prior container configuration remains active when one exists; a
fresh container whose retained database already exceeds its first requested cap remains
unconfigured. Increase the cap, or delete saved coverage and redownload only what fits, then retry
the lower cap. The plugin logs the rejection as `tilecache_config_push_failed` and reports the
container as unconfigured until a valid configuration push succeeds.

## Saved-region lifecycle

Region states are:

- `downloading`: a warm job is active or an accepted warm start is pending recovery by region ID.
- `ready`: every requested tile completed within the budget.
- `capped` means the warm reached a cache or pinned-byte limit.
- `diskPressure` means the filesystem reserve stopped a write.
- `cancelled` means the operator stopped the job.
- `error`: the job failed or disappeared.
- `needs-redownload`: durable metadata exists, but the cache no longer contains the region pins.

At plugin startup, the plugin looks up every region left `downloading` by region ID. A retained
running job resumes tracking, and a retained terminal job is reconciled into its durable state. The
region changes to `error` only when the container confirms that no retained job exists. The plugin
also obtains all region byte totals in one request. If a `ready` or `capped` region previously
recorded bytes but now has no pinned bytes, it becomes `needs-redownload`.

A deterministically rejected re-download leaves the stored state unchanged. Once the container
accepts the non-idempotent warm, the region becomes `downloading`. A well-formed response supplies the
job identifier immediately. If the accepted response is lost or malformed, the API returns recovery
pending and the reconciliation loop discovers the retained job by region ID. The container downloads
replacements into a temporary region and swaps the pins only after every tile succeeds and the final
set fits the budget. Rejected, capped, cancelled, or failed replacements therefore preserve the
previous usable pins. Only one warm may target a region at a time. Deleting a region first cancels and
drains its active warm, then removes container pins, and removes metadata only after that succeeds.

Use **Saved regions and offline charts** in Chart Locker to create a region, cancel or resume
downloads, configure position warming and change local chart overrides. These actions apply
immediately. **Resume download** reuses completed, pinned batches after a failed or cancelled job
when they fit the budget. Deletion releases checkpoints and that region's style assets. Shared
tiles remain pinned while another region references them. Refreshes send stored validators for
stale tiles. A failed refresh leaves the last successful timestamp and previous coverage intact.
SQLite syncs the promotion commit before the job reports completion.

### Transfer a region

1. On the source system select **Export** for a ready region. Allow extra disk space for a second
   copy. The panel reports a UUID filename ending in `.clr`.
2. Copy that file unchanged beside the destination's `cache.sqlite` in `chart-locker-tilecache`
   under the Signal K data directory, or in the configured external cache directory. Ensure the
   container user can read it. Transfer only charts you have permission to copy.
3. Select **Import archive**, paste the UUID without the extension and select **Import region**.
   The destination needs matching chart sources, compatible styles and sufficient cache budget.
   It assigns a new region ID. Confirm the area displays offline before deleting either archive.

Import only trusted files. The SHA-256 checksum detects damaged copies and provides no proof of
origin. Archive files remain on disk outside the managed cache cap until manually removed.

### Database recovery

Select **Check database** to run SQLite's integrity check using a separate read connection. If
the check fails, stop the plugin and preserve the entire cache directory before attempting repair.
On a corrupt database or invalid SQLite file at open, the container moves the database and any
remaining WAL and shared-memory files into a sibling `cache.corrupt-<uuid>` directory and starts
an empty cache. Check the `cache_quarantined` log entry for its location. Other open failures
leave the database in place. Correct permissions or free space before retrying. Restore a known
good backup while stopped, import archives, or download missing regions again.

## Reverse-geocoding privacy and availability

The Advanced `geocodingEnabled` setting defaults to true. When enabled, region auto-naming sends the
region box center, rounded to five decimal places, to `nominatim.openstreetmap.org` only when a
download requests a name. It does not send the vessel position, credentials, Signal K data, or box
drag events. The container enforces one application-wide provider request per second and keeps a
24-hour, 256-entry in-memory response cache keyed by the rounded coordinates.

Disable the setting when no third-party coordinate disclosure is acceptable. Disabled geocoding
returns 404 without provider egress. DNS, connectivity, provider, and rate-limit failures do not block
the saved-region download; the chartplotter falls back to an editable coordinate-derived name. The
lookup cache is intentionally non-durable and is cleared by a container restart.

## Position warming

Position warming defaults to enabled with no selected sources, a 3,704 meter radius, a 1,852 meter
movement threshold, a 60 second interval, and base zoom 12. It performs no downloads until sources
are selected. A ready region suppresses warming only for covered sources. A running job is
polled until completion or plugin shutdown, including downloads taking more than ten seconds.

The server accepts these limits:

| Setting | Limit |
| ------- | ----- |
| Radius | 1 through 100,000 meters |
| Movement threshold | 0 through 100,000 meters |
| Interval | 60 through 86,400 seconds |
| Base zoom | Integer from 0 through 24 |
| Sources | Up to 64 unique, non-empty identifiers |

When the radius crosses longitude 180 or -180, the plugin sends two world-bounded boxes in one warm
job. This prevents the tile enumerator from treating the request as an almost-global box.

## Chart discovery

Chart discovery combines native directory events with a five-second file-identity poll on Linux, so
deleting and recreating the directory cannot strand a watcher on its old inode. Other platforms use
the five-second poll without a native watcher. A tick rescans when the directory identity or its
containment verdict has changed, and on every tick where no watcher covers the directory, so a host
without a native watcher still notices a new archive while a watched directory is left to its own
events. Discovery serializes every scan, including change detection, manual rescans, and override
reapplication. The panel reports:

- Valid chart count
- Invalid file count and validation errors
- Last completed scan time
- Manual Rescan charts action

Removed files and removed invalid archives are pruned on the next scan. A failed directory watcher is
reported and retried. The chart directory must stay inside the Signal K configuration directory.
Discovery rejects symlinks outside that directory. PMTiles serving opens the discovered path, checks
the opened descriptor against the file identity captured during discovery, and streams from that
same descriptor so a path swap cannot redirect a request after validation. PMTiles discovery and
serving remain available when the tile-cache container or its runtime is unavailable.

## Diagnostics

`/api/cache/stats` reports these counters. The panel shows the first three in its diagnostics line;
read `configPushes` from the route directly:

| Counter | Meaning |
| ------- | ------- |
| `cacheOperationErrors` | Cache read, write, eviction, deletion, sweep, cleanup, or management failures, including a region promotion, a warm pin, and a blocking cache task that did not return |
| `diskPressureEvents` | Writes declined because filesystem headroom was insufficient or SQLite reported a full disk |
| `warmRejections` | Warm requests rejected for an unknown source, invalid geometry, a tile limit, or a job limit |
| `configPushes` | Configuration pushes accepted by the container |

Relevant structured container events include:

- `event=config_push_applied`
- `event=config_rejected` (the 400 body carries the same guard reason back to the plugin)
- `event=warm_rejected`
- `event=cache_read_failed`
- `event=cache_write_failed`
- `event=cache_touch_failed`
- `event=cache_eviction_failed`
- `event=cache_clear_unpinned_failed`
- `event=cache_fill_task_failed`
- `event=cache_region_bytes_failed`
- `event=cache_region_delete_failed`
- `event=cache_region_promote_failed`
- `event=basemap_assets_capped` (the basemap glyphs and sprite did not fit, so the download ends
  `capped`)
- `event=warm_asset_fetch_failed` (a glyph range or sprite could not be fetched, named by its cache
  source rather than its upstream URL)
- `event=region_delete_cancel_timeout`
- `event=scroll_ttl_swept`
- `event=scroll_ttl_sweep_failed`
- `event=cache_database_recreating`
- `event=cache_database_recreated`

Cache work that runs on a blocking thread also reports a `_task_failed` variant of its own event
when the thread itself does not return, for example `event=cache_region_delete_task_failed`. Region
promotion, staging cleanup, warm and asset flushes, and fetch-path cache writes report that case as
`event=cache_task_failed operation=<operation>` instead. Their database failures are
`event=cache_region_promote_failed`, `event=cache_staging_cleanup_failed`, and, for flushes and
fetch-path writes, `event=cache_write_failed operation=<operation>`.

A failed region delete carries the region it could not remove, as
`event=cache_region_delete_failed region_id=<id> error=<detail>`. A delete that could not stop the
region's in-flight warm requests first reports `event=region_delete_cancel_timeout` and returns 409
without touching the pins.

Plugin configuration-push events are `event=tilecache_config_push_succeeded` and
`event=tilecache_config_push_failed`. Plugin-side events reach the plugin's debug channel rather
than the main server log, so enable debug logging for Chart Locker in the Signal K plugin
configuration before collecting them. Container events are written to standard error and always
appear in the container log.

Host-side port recovery events are `event=tilecache_host_recovery_started` and
`event=tilecache_host_recovery_succeeded`. Chart Locker probes the same resolved address used by its
tile proxy every 30 seconds. Three consecutive host-side failures trigger an in-container
healthcheck. A healthy container with an unreachable published port is restarted and its address is
resolved again. The plugin restores the source allowlist, cache cap, saved-region budget, position
warm budget, and scroll retention before reporting recovery. The retention is read as currently
saved, so a change made through the panel since startup survives the recreate and the restore.
Recovery failures remain in plugin status, and another restart is not attempted for five minutes.
A recovery that leaves no resolvable container address is reported as a plugin error instead,
because nothing is left to probe: restart Chart Locker to retry the tile cache.

Each health response also reports configuration readiness. If Docker or Podman restarts the process
outside the plugin lifecycle, Chart Locker detects the healthy but unconfigured service and restores
the same settings without recreating it again.

## External cache storage

The external cache setting must be an absolute host path. The panel measures free space on that path
when it is available. If it cannot be measured, the response identifies the Signal K data filesystem
as the measurement fallback and shows a warning.

Create the target cache directory before Chart Locker starts. With the default rootless Podman
mapping, grant the Signal K host user read and write access. With Docker or rootful Podman
configurations that retain container IDs, grant UID and GID 65532 access. If
`disableUserNamespaceRemap` is enabled, verify the effective host ownership used by the runtime and
grant that identity access. A configured external path is required. If it is absent, including when a
removable drive is not mounted, Chart Locker refuses to start the tilecache instead of silently using
the boot filesystem. The PMTiles provider remains available, and the plugin error identifies the
unavailable path. For removable storage, make the operating system mount the drive before Signal K
starts.

Before moving an existing cache, stop Signal K, copy the cache directory while preserving ownership,
configure the new absolute path, and start Signal K. The cache database is disposable, so starting
with an empty target is also safe. Saved-region metadata survives in the Signal K data directory and
missing pins are marked for re-download.

An upgrade from 0.5.0 preserves existing cache rows and saved-region pin membership while converting
the SQLite file to incremental auto-vacuum. The conversion may temporarily need space for a second
database image. If SQLite reports a full disk, Chart Locker continues using the original cache,
logs `event=cache_auto_vacuum_deferred reason=disk_full`, and retries the conversion at the next
container start. Cleanup of abandoned staging pins is also deferred, with
`event=cache_staging_cleanup_deferred reason=auto_vacuum_disk_full`, so a second write cannot turn the
storage optimization fallback into a startup failure. Logical cache clears still complete in this
deferred state, although the database file cannot return free pages to the filesystem until
conversion succeeds. Other conversion failures also defer the optimization until a later start.
Check the container log and the integrity of the original cache before retrying.

## Troubleshooting checklist

1. Read the plugin status and the warnings at the top of the configuration panel.
2. Confirm `signalk-container` is enabled and its runtime check passes.
3. Check container health for `databaseReady: true`.
4. Check cache statistics for `configured`, `diskPressure`, filesystem free bytes, and diagnostics.
5. Inspect structured events in the container log, and in the plugin's debug log once debug logging
   is enabled for Chart Locker.
6. Use Refresh for cache statistics or Rescan charts for delayed filesystem events.
7. Re-download only regions marked `needs-redownload`, `error`, or `capped` when more coverage is
   required.

Do not delete `regions.json` to solve a cache problem. The cache database can be discarded, but
`regions.json` is the durable record of region definitions and position-warm settings.
