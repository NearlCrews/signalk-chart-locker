//! The read-through fetch path: serve a cached tile, revalidate a stale one when online, serve stale
//! when offline, fetch and store a miss, negative-cache a 404 or 204, and coalesce duplicate misses.
//! The egress is allowlist-keyed by source id, redirects are off (the client), and every upstream IP
//! is checked before connecting.

use crate::cache::{CachedTile, TileKey};
use crate::source::UpstreamTemplate;
use crate::state::{now_secs, AppState, FetchError, TileWindows};
use crate::upstream::expand_upstream;
use bytes::Bytes;
use sha2::{Digest, Sha256};
use std::sync::atomic::Ordering;
use std::time::Duration;

/// A fetched upstream body and its metadata, bundled so the store path takes few arguments.
pub(crate) struct Fetched {
    pub(crate) max_age: Option<i64>,
    pub(crate) content_type: String,
    pub(crate) validator: Option<String>,
    pub(crate) body: Bytes,
}

/// A tile ready to serve.
pub struct TileResponse {
    pub status: u16,
    pub content_type: String,
    pub etag: String,
    pub stale: bool,
    pub body: Bytes,
    /// When the container fetched or last revalidated these bytes, so the route can tell the browser
    /// how much of a time-dynamic source's window is left rather than granting a whole new one.
    pub fetched_at: i64,
}

/// The outcome of a tile request, mapped to HTTP by the route layer.
pub enum FetchOutcome {
    Hit(TileResponse),
    NotModified {
        etag: String,
        stale: bool,
        fetched_at: i64,
    },
    /// A negatively cached or upstream sparse-coverage response (status without a body).
    Empty {
        status: u16,
    },
    /// Unknown source, or a style source asked for as a tile.
    NotAllowed,
    BadRequest(String),
    /// Offline (or a bad upstream) and nothing cacheable to serve.
    Unavailable,
}

/// A tile request's outcome and its source's declared TTL, resolved under the same allowlist read so
/// the route can tell the browser what is left of that window without a second read.
pub struct TileLookup {
    pub outcome: FetchOutcome,
    pub max_age_seconds: Option<u64>,
}

pub(crate) fn acceptable_content_type(ct: &str) -> bool {
    let media_type = ct
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    matches!(
        media_type.as_str(),
        "image/png"
            | "image/jpeg"
            | "image/webp"
            | "image/avif"
            | "application/x-protobuf"
            | "application/vnd.mapbox-vector-tile"
    )
}

/// True for a cached 200 whose payload is safe to serve from the plugin origin. A legacy row of an
/// active media type such as SVG fails this and is treated as a miss.
pub(crate) fn is_safe_cached_200(tile: &CachedTile) -> bool {
    tile.status == 200
        && tile.blob.as_ref().is_some_and(|b| !b.is_empty())
        && acceptable_content_type(&tile.content_type)
}

/// At most one last_access write per tile per hour, so a pan does not turn every warm-tile read into a
/// microSD write while the LRU still tracks roughly-recent use.
pub(crate) const TOUCH_THROTTLE_SECS: i64 = 3600;

/// The strong content-address ETag served to the browser. Shared with the style proxy so the two
/// content-address minters cannot diverge.
pub(crate) fn strong_etag(body: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut h = Sha256::new();
    h.update(body);
    let digest = h.finalize();
    let mut etag = String::with_capacity(digest.len() * 2 + 2);
    etag.push('"');
    for byte in &digest {
        etag.push(HEX[(byte >> 4) as usize] as char);
        etag.push(HEX[(byte & 0xf) as usize] as char);
    }
    etag.push('"');
    etag
}

/// Log a cache write that failed for a reason other than a graceful disk-full degrade, so a real DB
/// fault (locking, corruption) is visible in the container logs instead of silently dropped.
pub(crate) fn log_cache_err<T>(
    cache: &crate::cache::TileCache,
    event: &str,
    result: rusqlite::Result<T>,
) {
    if let Err(e) = result {
        cache.record_operation_error(event, None, &e);
    }
}

/// Run a cache write off the reactor on the blocking pool and await its completion.
async fn run_cache_write(state: &AppState, label: &str, f: impl FnOnce() + Send + 'static) {
    if let Err(e) = tokio::task::spawn_blocking(f).await {
        state
            .cache
            .record_operation_error("cache_task_failed", Some(("operation", label)), &e);
    }
}

/// Store one tile, then evict unpinned rows back to the live cap, on the blocking pool: once the cache
/// sits at the cap, evict_to runs a window-function scan over the unpinned rows, so keeping it off the
/// reactor stops a steady-state miss-store from stalling live tile reads. Soft reserve: evict_to drops
/// only unpinned rows, so the scroll cache fills the cap minus the bytes actually pinned by saved
/// regions (the full cap when nothing is pinned). Shared by the raster, negative, and style stores.
pub(crate) async fn store_and_evict(
    state: &AppState,
    key: TileKey<'_>,
    tile: CachedTile,
    now: i64,
    label: &str,
) {
    let cache = state.cache.clone();
    let cap = state.live_cap_bytes.load(Ordering::Relaxed);
    let TileKey { source, z, x, y } = key;
    let source = source.to_string();
    run_cache_write(state, label, move || {
        log_cache_err(
            &cache,
            "cache_write_failed",
            cache.put(TileKey::new(&source, z, x, y), &tile, false, now),
        );
        log_cache_err(&cache, "cache_eviction_failed", cache.evict_to(cap));
    })
    .await;
}

/// The single-flight key for a tile, shared by `fill`, `get_tile`, the style sub-resource routes, and
/// the warm engine, so the stale-while-revalidate spawn guard keys on exactly the string `fill`
/// registers under and a warm coalesces with a live read of the same tile.
pub(crate) fn inflight_key(source_id: &str, z: u32, x: u32, y: u32) -> String {
    format!("{source_id}/{z}/{x}/{y}")
}

fn to_response(tile: &CachedTile, stale: bool) -> TileResponse {
    TileResponse {
        status: tile.status as u16,
        content_type: tile.content_type.clone(),
        etag: tile.strong_etag.clone(),
        stale,
        body: tile.blob.clone().unwrap_or_default(),
        fetched_at: tile.fetched_at,
    }
}

/// Serve a cached 200: a matching If-None-Match answers NotModified, anything else the body.
/// One owner for the choice so a conditional-request change cannot drift across the serve sites.
fn respond_cached(tile: &CachedTile, if_none_match: Option<&str>, stale: bool) -> FetchOutcome {
    if if_none_match.is_some_and(|value| etag_matches(value, &tile.strong_etag)) {
        FetchOutcome::NotModified {
            etag: tile.strong_etag.clone(),
            stale,
            fetched_at: tile.fetched_at,
        }
    } else {
        FetchOutcome::Hit(to_response(tile, stale))
    }
}

/// RFC 9110 weak comparison for If-None-Match, including wildcard and comma-separated fields.
pub(crate) fn etag_matches(header_value: &str, current: &str) -> bool {
    fn opaque(value: &str) -> &str {
        value.trim().strip_prefix("W/").unwrap_or(value.trim())
    }
    header_value
        .split(',')
        .map(str::trim)
        .any(|candidate| candidate == "*" || opaque(candidate) == opaque(current))
}

fn max_age(headers: &reqwest::header::HeaderMap) -> Option<i64> {
    let mut age = None;
    for field in headers.get_all(reqwest::header::CACHE_CONTROL) {
        for directive in field.to_str().ok()?.split(',').map(str::trim) {
            if directive.eq_ignore_ascii_case("no-cache")
                || directive.eq_ignore_ascii_case("no-store")
            {
                return Some(0);
            }
            if let Some((_, value)) = directive
                .split_once('=')
                .filter(|(name, _)| name.trim().eq_ignore_ascii_case("max-age"))
            {
                age = Some(
                    value
                        .trim()
                        .trim_matches('"')
                        .parse::<i64>()
                        .ok()?
                        .clamp(0, 365 * 86400),
                );
            }
        }
    }
    let elapsed = headers
        .get("age")
        .and_then(|v| v.to_str().ok()?.parse::<u32>().ok())
        .unwrap_or_default();
    age.map(|a| (a - i64::from(elapsed)).max(0))
}

pub(crate) fn freshness(state: &AppState, tile: &CachedTile, default: i64, volatile: bool) -> i64 {
    if !volatile && state.low_data.load(Ordering::Acquire) {
        tile.max_age.unwrap_or(default)
    } else {
        default
    }
}

/// Retry a timeout once at the escalated timeout. Transport, body, throttle and server
/// failures open the source breaker so remaining requests can use their cached bytes.
pub(crate) async fn fetch_upstream(
    state: &AppState,
    source_id: &str,
    url: &str,
    if_none_match: Option<&str>,
) -> Result<(u16, Fetched), FetchError> {
    if state.upstream_health.blocked(source_id, now_secs()) {
        return Err(FetchError::Transport);
    }
    let mut retried = false;
    loop {
        let timeout = Duration::from_millis(state.upstream_health.timeout_ms(source_id));
        match state.guarded_get(url, if_none_match, Some(timeout)).await {
            Ok(resp) => {
                let status = resp.status().as_u16();
                let content_type = resp
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("application/octet-stream")
                    .to_string();
                let validator = resp
                    .headers()
                    .get(reqwest::header::ETAG)
                    .and_then(|v| v.to_str().ok())
                    .map(|value| format!("etag:{value}"))
                    .or_else(|| {
                        resp.headers()
                            .get(reqwest::header::LAST_MODIFIED)
                            .and_then(|v| v.to_str().ok())
                            .map(|value| format!("last-modified:{value}"))
                    });
                // A body-read failure (including a mid-body stall on a degraded upstream) maps to
                // Transport. For a slow WMS the stall is before headers, so classifying the rare mid-body
                // failure as Transport rather than Timeout is acceptable and never negative-caches.
                let max_age = max_age(resp.headers());
                let Some(body) = state.read_capped(resp).await else {
                    state.upstream_health.record_failure(source_id, now_secs());
                    return Err(FetchError::Transport);
                };
                if matches!(status, 200 | 204 | 304 | 404)
                    && (status != 200
                        || (!body.is_empty()
                            && !content_type.to_ascii_lowercase().starts_with("text/html")))
                {
                    state.upstream_health.record_success(source_id, now_secs());
                } else {
                    state.upstream_health.record_failure(source_id, now_secs());
                }
                return Ok((
                    status,
                    Fetched {
                        max_age,
                        content_type,
                        validator,
                        body,
                    },
                ));
            }
            Err(FetchError::Timeout) => {
                state.upstream_health.record_timeout(source_id, now_secs());
                if retried {
                    return Err(FetchError::Timeout);
                }
                retried = true;
            }
            Err(FetchError::Transport) => {
                state.upstream_health.record_failure(source_id, now_secs());
                return Err(FetchError::Transport);
            }
        }
    }
}

/// Store a fetched 200 and return it, or negative-cache a 404 or 204. Rejects an oversize body or a
/// non-image content type (a WMS XML ServiceException returned with a 200) without storing.
async fn store_200(
    state: &AppState,
    source_id: &str,
    z: u32,
    x: u32,
    y: u32,
    fetched: Fetched,
    if_none_match: Option<&str>,
) -> FetchOutcome {
    if fetched.body.is_empty()
        || fetched.body.len() > state.knobs.max_blob_bytes
        || !acceptable_content_type(&fetched.content_type)
    {
        return FetchOutcome::Unavailable;
    }
    let now = now_secs();
    let etag = strong_etag(&fetched.body);
    let tile = CachedTile {
        content_type: fetched.content_type.clone(),
        strong_etag: etag.clone(),
        max_age: fetched.max_age,
        upstream_validator: fetched.validator,
        status: 200,
        fetched_at: now,
        last_access: now,
        bytes: fetched.body.len() as i64,
        blob: Some(fetched.body.clone()),
    };
    store_and_evict(
        state,
        TileKey::new(source_id, z, x, y),
        tile,
        now,
        "tile store",
    )
    .await;
    if if_none_match.is_some_and(|value| etag_matches(value, &etag)) {
        return FetchOutcome::NotModified {
            etag,
            stale: false,
            fetched_at: now,
        };
    }
    FetchOutcome::Hit(TileResponse {
        status: 200,
        content_type: fetched.content_type,
        etag,
        stale: false,
        body: fetched.body,
        fetched_at: now,
    })
}

async fn negative_cache(
    state: &AppState,
    source_id: &str,
    z: u32,
    x: u32,
    y: u32,
    status: u16,
) -> FetchOutcome {
    let now = now_secs();
    store_and_evict(
        state,
        TileKey::new(source_id, z, x, y),
        CachedTile::negative(status as i64, now),
        now,
        "negative-cache store",
    )
    .await;
    FetchOutcome::Empty { status }
}

/// Serve a tile: cache-first, with revalidation, negative cache, serve-stale, and single-flight. A fresh
/// hit, a fresh negative, and a not-modified response are served inline. Everything that needs an upstream
/// fetch (a miss, an expired negative, or a stale tile) is handled by a spawned `fill` task, so a browser
/// or plugin-proxy disconnect that drops this handler cannot cancel the fetch. For a source the health
/// tracker marks slow, a stale tile is served immediately while `fill` revalidates in the background
/// (stale-while-revalidate); otherwise the handler awaits the fill so the revalidation outcome is observed
/// inline as before.
pub async fn get_tile(
    state: &AppState,
    source_id: &str,
    z: u32,
    x: u32,
    y: u32,
    if_none_match: Option<String>,
) -> TileLookup {
    let rejected = |outcome| TileLookup {
        outcome,
        max_age_seconds: None,
    };
    // Resolve everything the request needs under one read guard instead of cloning the whole source,
    // whose attribution and coverage boxes would otherwise be copied on every tile request.
    let (url, fresh_secs, max_stale_secs, max_age_seconds) = {
        let map = state.sources.read().await;
        let Some(source) = map.get(source_id) else {
            return rejected(FetchOutcome::NotAllowed);
        };
        if matches!(source.upstream, UpstreamTemplate::Style { .. }) {
            return rejected(FetchOutcome::NotAllowed);
        }
        match expand_upstream(source, z, x, y) {
            Ok(url) => (
                url,
                source.fresh_secs(state.knobs.fresh_secs),
                source.max_stale_secs(state.knobs.max_stale_secs),
                source.max_age_seconds,
            ),
            Err(e) => return rejected(FetchOutcome::BadRequest(e.0)),
        }
    };
    let now = now_secs();

    let outcome = 'serve: {
        // Cache-first: the paths served inline (no upstream fetch, so no spawn).
        if let Ok(Some(tile)) = state.cache_get(source_id, z, x, y).await {
            if tile.status != 200 {
                if now - tile.fetched_at < state.knobs.negative_ttl_secs {
                    break 'serve FetchOutcome::Empty {
                        status: tile.status as u16,
                    };
                }
                // An expired negative falls through to a fresh fill.
            } else if !is_safe_cached_200(&tile) {
                // Older versions admitted every image/* media type. Never serve a legacy active
                // payload such as SVG from the authenticated plugin origin; treat it as a miss so a
                // safe upstream response can replace the row while preserving any region pins.
                eprintln!(
                    "event=unsafe_cached_tile_ignored source={source_id} z={z} x={x} y={y} content_type={}",
                    tile.content_type
                );
            } else {
                let fresh = now - tile.fetched_at
                    < freshness(state, &tile, fresh_secs, max_age_seconds.is_some());
                let eligible = fresh
                    || now - tile.fetched_at < max_stale_secs
                    || (max_age_seconds.is_none()
                        && state.cache_is_pinned(source_id, z, x, y).await);
                if eligible {
                    // Throttle the LRU write so a pan does not write to the microSD on every warm-tile
                    // read, and run it detached on the blocking pool so the best-effort last_access bump
                    // never delays the cache hit or blocks the reactor on a SQLite write.
                    if now - tile.last_access >= TOUCH_THROTTLE_SECS {
                        if let Some(permit) = state.try_touch_permit() {
                            let cache = state.cache.clone();
                            let source_owned = source_id.to_string();
                            tokio::task::spawn_blocking(move || {
                                let _permit = permit;
                                log_cache_err(
                                    &cache,
                                    "cache_touch_failed",
                                    cache.touch(TileKey::new(&source_owned, z, x, y), now),
                                );
                            });
                        }
                    }
                    if fresh {
                        break 'serve respond_cached(&tile, if_none_match.as_deref(), false);
                    }
                    if state.upstream_health.blocked(source_id, now) {
                        break 'serve respond_cached(&tile, if_none_match.as_deref(), true);
                    }
                    if state.upstream_health.is_slow(source_id) {
                        // Stale-while-revalidate for a slow source: serve the stale tile now and revalidate
                        // in the background, so a pan does not block on a multi-second revalidation. Spawn at
                        // most one fill per hot key: a failed revalidation stores nothing, so without the
                        // guard each queued stale read refetches at the escalated timeout while holding an
                        // egress permit, and the tasks pile up. The tiny race where a second read spawns
                        // before the first fill registers the key is bounded, because the tasks serialize on
                        // the single-flight lock. The detached task outlives this handler, so a client
                        // disconnect cannot cancel it.
                        let key = inflight_key(source_id, z, x, y);
                        if !state.inflight_contains(&key).await {
                            let _ =
                                spawn_fill(state, source_id, z, x, y, url, if_none_match.clone());
                        }
                        // A matching validator answers 304 with the stale etag rather than shipping the
                        // stale body.
                        break 'serve respond_cached(&tile, if_none_match.as_deref(), true);
                    }
                    let result =
                        fill_and_await(state, source_id, z, x, y, url, if_none_match.clone()).await;
                    break 'serve if matches!(result, FetchOutcome::Unavailable)
                        && (max_age_seconds.is_none()
                            || now_secs() - tile.fetched_at < max_stale_secs)
                    {
                        respond_cached(&tile, if_none_match.as_deref(), true)
                    } else {
                        result
                    };
                }
            }
            // A stale tile on a source that is not slow (or one past the stale bound) falls through
            // to an awaited fill, so the revalidation and its 304 or 200 outcome are observed inline.
        }
        fill_and_await(state, source_id, z, x, y, url, if_none_match).await
    };
    TileLookup {
        outcome,
        max_age_seconds,
    }
}

/// Spawn a detached `fill` task, so a browser or proxy disconnect that drops the caller cannot cancel
/// the fetch. Shared by the miss path (awaited) and the slow-stale path (fire and forget).
fn spawn_fill(
    state: &AppState,
    source_id: &str,
    z: u32,
    x: u32,
    y: u32,
    url: String,
    if_none_match: Option<String>,
) -> Option<tokio::task::JoinHandle<FetchOutcome>> {
    let permit = state.try_fill_permit()?;
    let state = state.clone();
    let spec = FillSpec {
        source_id: source_id.to_string(),
        z,
        x,
        y,
        url,
        if_none_match,
    };
    state.fill_task_count.fetch_add(1, Ordering::AcqRel);
    let task_guard = FillTaskGuard(state.clone());
    Some(tokio::spawn(async move {
        let _task_guard = task_guard;
        fill(state, spec, permit).await
    }))
}

struct FillTaskGuard(AppState);

impl Drop for FillTaskGuard {
    fn drop(&mut self) {
        self.0.fill_task_count.fetch_sub(1, Ordering::AcqRel);
        self.0.fill_task_notify.notify_waiters();
    }
}

pub async fn wait_for_fills(state: &AppState, timeout: Duration) -> bool {
    tokio::time::timeout(timeout, async {
        loop {
            let notified = state.fill_task_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if state.fill_task_count.load(Ordering::Acquire) == 0 {
                break;
            }
            notified.await;
        }
    })
    .await
    .is_ok()
}

/// Whether a stored tile the upstream could not refresh may still be served. Inside the source's
/// stale window it always may. Past that window a pinned tile still may: a saved region is an
/// explicit offline download that eviction never touches, and a boat that saved charts for a
/// season-long passage must not get a blank chart on day thirty-one. A time-dynamic source is never
/// exempted, however it was stored: its declared window is the whole point of the TTL, and an
/// hours-old hazard overlay presented as the current one is worse than an empty layer.
async fn may_serve_stale(
    state: &AppState,
    source_id: &str,
    z: u32,
    x: u32,
    y: u32,
    fetched_at: i64,
    windows: TileWindows,
) -> bool {
    if now_secs() - fetched_at < windows.max_stale_secs {
        return true;
    }
    !windows.volatile && state.cache_is_pinned(source_id, z, x, y).await
}

/// Spawn a `fill` and await its outcome, mapping a task-join failure to Unavailable. Used for the miss
/// and the not-slow stale paths, where the handler serves the fill's result.
async fn fill_and_await(
    state: &AppState,
    source_id: &str,
    z: u32,
    x: u32,
    y: u32,
    url: String,
    if_none_match: Option<String>,
) -> FetchOutcome {
    let Some(handle) = spawn_fill(state, source_id, z, x, y, url, if_none_match) else {
        return FetchOutcome::Unavailable;
    };
    match handle.await {
        Ok(outcome) => outcome,
        Err(e) => {
            state
                .cache
                .record_operation_error("cache_fill_task_failed", None, &e);
            FetchOutcome::Unavailable
        }
    }
}

/// The detached fill: take the single-flight lock, re-check the cache so losers coalesce onto the
/// winner's stored tile, then revalidate a stale row or fetch a miss and store the result. `get_tile`
/// spawns this so a browser or proxy disconnect cannot cancel the fetch: the task runs to completion and
/// stores the tile, and the next request serves it from cache, so blank areas self-heal. One function
/// serves both the miss and the stale-revalidation path, so revalidation is single-flight coalesced too.
struct FillSpec {
    source_id: String,
    z: u32,
    x: u32,
    y: u32,
    url: String,
    if_none_match: Option<String>,
}

async fn fill(
    state: AppState,
    spec: FillSpec,
    _fill_permit: tokio::sync::OwnedSemaphorePermit,
) -> FetchOutcome {
    let FillSpec {
        source_id,
        z,
        x,
        y,
        url,
        if_none_match,
    } = spec;
    let key = inflight_key(&source_id, z, x, y);
    let Some(lock) = state.inflight_lock(&key).await else {
        return FetchOutcome::Unavailable;
    };
    let _guard = lock.lock().await;
    let now = now_secs();
    // Re-check under the lock: the winning flight may have filled the cache while we waited. Losers
    // coalesce onto a fresh 200 or a fresh negative here and never refetch. Resolving the window here
    // rather than threading it through the spawn keeps it correct across a config push that lands
    // while this fill was queued, and this is the slow path anyway.
    let windows = state.tile_windows_for(&source_id).await;
    let existing = state.cache_get(&source_id, z, x, y).await.ok().flatten();
    if let Some(tile) = &existing {
        if is_safe_cached_200(tile)
            && now - tile.fetched_at < freshness(&state, tile, windows.fresh_secs, windows.volatile)
        {
            state.inflight_finish(&key, &lock).await;
            return respond_cached(tile, if_none_match.as_deref(), false);
        }
        if tile.status != 200 && now - tile.fetched_at < state.knobs.negative_ttl_secs {
            state.inflight_finish(&key, &lock).await;
            return FetchOutcome::Empty {
                status: tile.status as u16,
            };
        }
    }
    let outcome = if let Some(tile) = existing.filter(is_safe_cached_200) {
        // A stale 200: revalidate with the stored validator, else serve stale within the max-stale bound.
        match fetch_upstream(&state, &source_id, &url, tile.upstream_validator.as_deref()).await {
            Ok((304, response)) => {
                let refreshed_at = now_secs();
                let mut refreshed = tile.clone();
                refreshed.max_age = response.max_age.or(tile.max_age);
                refreshed.fetched_at = refreshed_at;
                refreshed.last_access = refreshed_at;
                // Answer with the refreshed copy: the upstream just confirmed these bytes, so their
                // remaining lifetime restarts now.
                let outcome = respond_cached(&refreshed, if_none_match.as_deref(), false);
                // Off the reactor like store_200: the freshness-bump write is a SQLite write.
                let cache = state.cache.clone();
                let source_owned = source_id.clone();
                run_cache_write(&state, "revalidation refresh", move || {
                    log_cache_err(
                        &cache,
                        "cache_write_failed",
                        cache.put(
                            TileKey::new(&source_owned, z, x, y),
                            &refreshed,
                            false,
                            refreshed_at,
                        ),
                    )
                })
                .await;
                outcome
            }
            Ok((200, fetched)) => {
                store_200(
                    &state,
                    &source_id,
                    z,
                    x,
                    y,
                    fetched,
                    if_none_match.as_deref(),
                )
                .await
            }
            // A failed revalidation, including a 404 (which does not negative-cache a live tile), serves
            // the stale tile while it is still servable.
            _ => {
                if may_serve_stale(&state, &source_id, z, x, y, tile.fetched_at, windows).await {
                    respond_cached(&tile, if_none_match.as_deref(), true)
                } else {
                    FetchOutcome::Unavailable
                }
            }
        }
    } else {
        // A miss or an expired negative: fetch fresh, storing a 200 or negative-caching a 404 or 204.
        match fetch_upstream(&state, &source_id, &url, None).await {
            Ok((200, fetched)) => {
                store_200(
                    &state,
                    &source_id,
                    z,
                    x,
                    y,
                    fetched,
                    if_none_match.as_deref(),
                )
                .await
            }
            Ok((status @ (404 | 204), _)) => {
                negative_cache(&state, &source_id, z, x, y, status).await
            }
            Ok(_) => FetchOutcome::Unavailable,
            Err(_) => {
                // Offline or timed out: serve any cached 200 that is still servable. The single-flight
                // lock does not cover the warm engine's batch flush, so a concurrent region or position warm
                // can have stored a 200 for this key since the re-check. A legacy active payload that
                // routed this fill here as a miss stays unservable when the replacement fetch fails.
                match state.cache_get(&source_id, z, x, y).await {
                    Ok(Some(tile))
                        if is_safe_cached_200(&tile)
                            && may_serve_stale(
                                &state,
                                &source_id,
                                z,
                                x,
                                y,
                                tile.fetched_at,
                                windows,
                            )
                            .await =>
                    {
                        FetchOutcome::Hit(to_response(&tile, true))
                    }
                    _ => FetchOutcome::Unavailable,
                }
            }
        }
    };
    state.inflight_finish(&key, &lock).await;
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cache::TileCache;
    use crate::source::{ChartSource, UpstreamTemplate};
    use crate::state::Knobs;
    use axum::http::{header, StatusCode};
    use axum::{routing::get, Router};
    use std::net::SocketAddr;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tempfile::NamedTempFile;
    use tokio::net::TcpListener;

    #[test]
    fn low_data_ttl_accounts_for_proxy_age_and_no_cache() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert("cache-control", "public, max-age=172800".parse().unwrap());
        headers.insert("age", "3600".parse().unwrap());
        assert_eq!(max_age(&headers), Some(169200));
        headers.append("cache-control", "no-cache".parse().unwrap());
        assert_eq!(max_age(&headers), Some(0));
    }

    #[test]
    fn strong_etag_is_a_quoted_64_char_lowercase_hex_digest() {
        // Known SHA-256 vectors, so the content-address ETag stays byte-identical across the sha2
        // bump (digest output moved to a hybrid-array type with no LowerHex, forcing manual hex).
        assert_eq!(
            strong_etag(b""),
            "\"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\""
        );
        let etag = strong_etag(b"abc");
        assert_eq!(
            etag,
            "\"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\""
        );
        assert_eq!(etag.len(), 66);
        let inner = &etag[1..etag.len() - 1];
        assert_eq!(inner.len(), 64);
        assert!(inner
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
    }

    #[test]
    fn if_none_match_uses_rfc_weak_list_and_wildcard_matching() {
        assert!(etag_matches("*", "\"current\""));
        assert!(etag_matches(
            "\"other\", W/\"current\", \"third\"",
            "\"current\"",
        ));
        assert!(etag_matches("\"current\"", "W/\"current\""));
        assert!(!etag_matches("\"other\", W/\"third\"", "\"current\""));
    }

    #[test]
    fn tile_content_types_allow_only_inert_rasters_and_vector_protobuf() {
        for content_type in [
            "image/png",
            "image/jpeg; charset=binary",
            "IMAGE/WEBP",
            "image/avif",
            "application/x-protobuf",
            "application/vnd.mapbox-vector-tile; version=2",
        ] {
            assert!(acceptable_content_type(content_type), "{content_type}");
        }
        for content_type in [
            "image/svg+xml",
            "image/svg+xml; charset=utf-8",
            "image/gif",
            "text/html",
            "application/xhtml+xml",
            "image/png,text/html",
        ] {
            assert!(!acceptable_content_type(content_type), "{content_type}");
        }
    }

    // Bind an ephemeral loopback port, serve the router in the background, and pause briefly so the
    // listener is accepting before the first request.
    async fn serve_router(app: Router) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        addr
    }

    async fn spawn_stub(hits: Arc<AtomicUsize>) -> SocketAddr {
        let h = hits.clone();
        let app = Router::new()
            .route(
                "/img/{z}/{x}/{y}",
                get(move || {
                    let h = h.clone();
                    async move {
                        h.fetch_add(1, Ordering::SeqCst);
                        ([(header::CONTENT_TYPE, "image/png")], vec![1u8, 2, 3, 4])
                    }
                }),
            )
            .route(
                "/xml",
                get(|| async { ([(header::CONTENT_TYPE, "text/xml")], "<ServiceException/>") }),
            )
            .route(
                "/svg",
                get(|| async {
                    (
                        [(header::CONTENT_TYPE, "image/svg+xml")],
                        r#"<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>"#,
                    )
                }),
            )
            .route(
                "/html",
                get(|| async { ([(header::CONTENT_TYPE, "text/html")], "<script></script>") }),
            )
            .route("/missing", get(|| async { StatusCode::NOT_FOUND }));
        serve_router(app).await
    }

    fn xyz_source(url_template: String) -> ChartSource {
        ChartSource {
            id: "s".into(),
            title: "S".into(),
            upstream: UpstreamTemplate::Xyz { url_template },
            tile_size: 256,
            minzoom: 0,
            maxzoom: 18,
            vector_maxzoom: None,
            bounds: None,
            coverage: None,
            max_age_seconds: None,
            attribution: String::new(),
        }
    }

    async fn state_with(db: &NamedTempFile, knobs: Knobs, source: ChartSource) -> AppState {
        let cache = Arc::new(TileCache::open(db.path()).unwrap());
        let st = AppState::new(cache, knobs);
        st.sources.write().await.insert(source.id.clone(), source);
        st
    }

    fn dev_knobs() -> Knobs {
        Knobs {
            allow_private_egress: true,
            ..Default::default()
        }
    }

    // Prime a stored 200 for s/1/0/0 with strong etag "e" and mark the source slow (a recorded timeout),
    // so the next read serves the stale tile while a background fill revalidates.
    fn prime_stale_slow_tile(st: &AppState) {
        let now = now_secs();
        st.cache
            .put(
                TileKey::new("s", 1, 0, 0),
                &CachedTile {
                    content_type: "image/png".into(),
                    strong_etag: "e".into(),
                    max_age: None,
                    upstream_validator: None,
                    status: 200,
                    fetched_at: now,
                    last_access: now,
                    bytes: 4,
                    blob: Some(vec![1u8, 2, 3, 4].into()),
                },
                false,
                now,
            )
            .unwrap();
        st.upstream_health.record_timeout("s", now);
    }

    // A stub whose per-hit latency is driven by a hit counter: the first `slow_hits` hits sleep `slow`
    // before answering, later hits answer instantly. Keying behavior on the counter (not on wall time)
    // keeps the timing tests off a thin sleep-versus-timeout margin on a loaded Pi.
    async fn spawn_counting_stub(
        hits: Arc<AtomicUsize>,
        slow_hits: usize,
        slow: std::time::Duration,
    ) -> SocketAddr {
        let h = hits.clone();
        let app = Router::new().route(
            "/img/{z}/{x}/{y}",
            get(move || {
                let h = h.clone();
                async move {
                    // fetch_add returns the pre-increment count, so hit indices 0..slow_hits sleep.
                    let n = h.fetch_add(1, Ordering::SeqCst);
                    if n < slow_hits {
                        tokio::time::sleep(slow).await;
                    }
                    ([(header::CONTENT_TYPE, "image/png")], vec![1u8, 2, 3, 4])
                }
            }),
        );
        serve_router(app).await
    }

    // A 100ms base timeout, so a 1 second stub sleep is a forced timeout with 10x headroom.
    fn fast_timeout_knobs() -> Knobs {
        Knobs {
            upstream_base_timeout_ms: 100,
            ..dev_knobs()
        }
    }

    #[tokio::test]
    async fn fetches_caches_and_coalesces_duplicate_misses() {
        let hits = Arc::new(AtomicUsize::new(0));
        let addr = spawn_stub(hits.clone()).await;
        let db = NamedTempFile::new().unwrap();
        let st = state_with(
            &db,
            dev_knobs(),
            xyz_source(format!("http://{addr}/img/{{z}}/{{x}}/{{y}}")),
        )
        .await;

        let (a, b) = tokio::join!(
            get_tile(&st, "s", 1, 0, 0, None),
            get_tile(&st, "s", 1, 0, 0, None)
        );
        assert!(matches!(a.outcome, FetchOutcome::Hit(_)));
        assert!(matches!(b.outcome, FetchOutcome::Hit(_)));
        let c = get_tile(&st, "s", 1, 0, 0, None).await.outcome;
        assert!(matches!(c, FetchOutcome::Hit(_)));
        assert_eq!(
            hits.load(Ordering::SeqCst),
            1,
            "single-flight and the cache mean one upstream fetch"
        );
    }

    #[tokio::test]
    async fn rejects_active_or_non_tile_200_responses_and_does_not_store_them() {
        let hits = Arc::new(AtomicUsize::new(0));
        let addr = spawn_stub(hits).await;
        for path in ["xml", "svg", "html"] {
            let db = NamedTempFile::new().unwrap();
            let st = state_with(
                &db,
                dev_knobs(),
                xyz_source(format!("http://{addr}/{path}")),
            )
            .await;
            assert!(matches!(
                get_tile(&st, "s", 0, 0, 0, None).await.outcome,
                FetchOutcome::Unavailable
            ));
            assert!(
                st.cache.get(TileKey::new("s", 0, 0, 0)).unwrap().is_none(),
                "{path} response was not cached"
            );
        }
    }

    #[tokio::test]
    async fn a_legacy_cached_svg_is_never_served_and_is_replaced_by_a_safe_tile() {
        let hits = Arc::new(AtomicUsize::new(0));
        let addr = spawn_stub(hits.clone()).await;
        let db = NamedTempFile::new().unwrap();
        let st = state_with(
            &db,
            dev_knobs(),
            xyz_source(format!("http://{addr}/img/{{z}}/{{x}}/{{y}}")),
        )
        .await;
        let now = now_secs();
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>"#;
        st.cache
            .put(
                TileKey::new("s", 0, 0, 0),
                &CachedTile {
                    content_type: "image/svg+xml".into(),
                    strong_etag: strong_etag(svg),
                    max_age: None,
                    upstream_validator: None,
                    status: 200,
                    fetched_at: now,
                    last_access: now,
                    bytes: svg.len() as i64,
                    blob: Some(Bytes::copy_from_slice(svg)),
                },
                false,
                now,
            )
            .unwrap();

        let FetchOutcome::Hit(response) = get_tile(&st, "s", 0, 0, 0, None).await.outcome else {
            panic!("the safe upstream replacement should be served");
        };
        assert_eq!(response.content_type, "image/png");
        assert_eq!(response.body, Bytes::from_static(&[1, 2, 3, 4]));
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        assert_eq!(
            st.cache
                .get(TileKey::new("s", 0, 0, 0))
                .unwrap()
                .unwrap()
                .content_type,
            "image/png"
        );
    }

    // Nothing listens here, so every fetch fails as a transport error: the offline boat.
    const OFFLINE_TEMPLATE: &str = "http://127.0.0.1:1/img/{z}/{x}/{y}";

    // The unsafe row reaches the fill as a miss. When the replacement fetch then fails, the offline
    // fallback must not hand the same row back as a servable stale tile.
    #[tokio::test]
    async fn a_legacy_cached_svg_is_not_served_stale_when_the_upstream_is_offline() {
        let db = NamedTempFile::new().unwrap();
        let st = state_with(&db, dev_knobs(), xyz_source(OFFLINE_TEMPLATE.into())).await;
        let now = now_secs();
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>"#;
        st.cache
            .put(
                TileKey::new("s", 0, 0, 0),
                &CachedTile {
                    content_type: "image/svg+xml".into(),
                    strong_etag: strong_etag(svg),
                    max_age: None,
                    upstream_validator: None,
                    status: 200,
                    fetched_at: now,
                    last_access: now,
                    bytes: svg.len() as i64,
                    blob: Some(Bytes::copy_from_slice(svg)),
                },
                false,
                now,
            )
            .unwrap();

        assert!(matches!(
            get_tile(&st, "s", 0, 0, 0, None).await.outcome,
            FetchOutcome::Unavailable
        ));
    }

    fn store_aged_tile(st: &AppState, age_secs: i64, pinned: bool) -> i64 {
        let stored_at = now_secs() - age_secs;
        st.cache
            .put(
                TileKey::new("s", 1, 0, 0),
                &CachedTile {
                    content_type: "image/png".into(),
                    strong_etag: "\"e\"".into(),
                    max_age: None,
                    upstream_validator: None,
                    status: 200,
                    fetched_at: stored_at,
                    last_access: stored_at,
                    bytes: 4,
                    blob: Some(vec![1u8, 2, 3, 4].into()),
                },
                pinned,
                stored_at,
            )
            .unwrap();
        stored_at
    }

    // A saved region is an explicit offline download whose tiles are pinned and never evicted. The
    // deployment stale bound is thirty days, and a season-long passage is longer than that, so
    // bounding a pinned tile by it handed back 502 for charts that were sitting on the disk.
    #[tokio::test]
    async fn a_pinned_tile_still_serves_offline_past_the_stale_bound() {
        let db = NamedTempFile::new().unwrap();
        let st = state_with(&db, dev_knobs(), xyz_source(OFFLINE_TEMPLATE.into())).await;
        store_aged_tile(&st, st.knobs.max_stale_secs + 86_400, true);

        let FetchOutcome::Hit(response) = get_tile(&st, "s", 1, 0, 0, None).await.outcome else {
            panic!("a pinned saved-region tile must still serve while the upstream is unreachable");
        };
        assert!(response.stale, "it is served as stale, not as current");
        assert_eq!(response.body, Bytes::from_static(&[1, 2, 3, 4]));
    }

    // The exemption is for the deliberate download only. An unpinned scroll tile that far past the
    // bound is still refused, so the cache does not quietly become unbounded in time.
    #[tokio::test]
    async fn an_unpinned_tile_past_the_stale_bound_is_still_refused() {
        let db = NamedTempFile::new().unwrap();
        let st = state_with(&db, dev_knobs(), xyz_source(OFFLINE_TEMPLATE.into())).await;
        store_aged_tile(&st, st.knobs.max_stale_secs + 86_400, false);
        assert!(matches!(
            get_tile(&st, "s", 1, 0, 0, None).await.outcome,
            FetchOutcome::Unavailable
        ));
    }

    // A time-dynamic source declares how long one of its tiles stays usable. Handing back an
    // hour-old NWS watches-and-warnings overlay because the boat is offline presents expired
    // hazards as the current ones, so the declared window bounds the stale-serve path too.
    #[tokio::test]
    async fn a_time_dynamic_source_is_not_served_stale_past_its_declared_window() {
        let db = NamedTempFile::new().unwrap();
        let mut source = xyz_source(OFFLINE_TEMPLATE.into());
        source.max_age_seconds = Some(300);
        let st = state_with(&db, dev_knobs(), source).await;
        store_aged_tile(&st, 3_600, false);
        assert!(matches!(
            get_tile(&st, "s", 1, 0, 0, None).await.outcome,
            FetchOutcome::Unavailable
        ));

        // Pinning it changes nothing: the TTL is the point, whatever put the row there.
        store_aged_tile(&st, 3_600, true);
        assert!(matches!(
            get_tile(&st, "s", 1, 0, 0, None).await.outcome,
            FetchOutcome::Unavailable
        ));

        // The control: the same age on a static source is well inside the deployment bound and is
        // still served, so the declared window is what changed the outcome.
        let static_db = NamedTempFile::new().unwrap();
        let static_st =
            state_with(&static_db, dev_knobs(), xyz_source(OFFLINE_TEMPLATE.into())).await;
        store_aged_tile(&static_st, 3_600, false);
        assert!(matches!(
            get_tile(&static_st, "s", 1, 0, 0, None).await.outcome,
            FetchOutcome::Hit(_)
        ));
    }

    #[tokio::test]
    async fn negative_caches_a_404() {
        let hits = Arc::new(AtomicUsize::new(0));
        let addr = spawn_stub(hits).await;
        let db = NamedTempFile::new().unwrap();
        let st = state_with(
            &db,
            dev_knobs(),
            xyz_source(format!("http://{addr}/missing")),
        )
        .await;
        assert!(matches!(
            get_tile(&st, "s", 0, 0, 0, None).await.outcome,
            FetchOutcome::Empty { status: 404 }
        ));
        let row = st.cache.get(TileKey::new("s", 0, 0, 0)).unwrap().unwrap();
        assert_eq!(row.status, 404);
        // A second request within the negative TTL serves from the negative cache.
        assert!(matches!(
            get_tile(&st, "s", 0, 0, 0, None).await.outcome,
            FetchOutcome::Empty { status: 404 }
        ));
    }

    #[tokio::test]
    async fn an_if_none_match_on_a_fresh_tile_returns_not_modified() {
        let hits = Arc::new(AtomicUsize::new(0));
        let addr = spawn_stub(hits).await;
        let db = NamedTempFile::new().unwrap();
        let st = state_with(
            &db,
            dev_knobs(),
            xyz_source(format!("http://{addr}/img/{{z}}/{{x}}/{{y}}")),
        )
        .await;
        let first = get_tile(&st, "s", 2, 1, 1, None).await.outcome;
        let etag = match first {
            FetchOutcome::Hit(r) => r.etag,
            _ => panic!("expected a hit"),
        };
        assert!(matches!(
            get_tile(&st, "s", 2, 1, 1, Some(etag)).await.outcome,
            FetchOutcome::NotModified { .. }
        ));
    }

    #[tokio::test]
    async fn serves_stale_when_the_upstream_is_offline() {
        let hits = Arc::new(AtomicUsize::new(0));
        let addr = spawn_stub(hits).await;
        let db = NamedTempFile::new().unwrap();
        // fresh_secs 0 forces revalidation on every read, so the second read takes the offline path.
        let knobs = Knobs {
            fresh_secs: 0,
            ..dev_knobs()
        };
        let st = state_with(
            &db,
            knobs,
            xyz_source(format!("http://{addr}/img/{{z}}/{{x}}/{{y}}")),
        )
        .await;
        assert!(matches!(
            get_tile(&st, "s", 1, 0, 0, None).await.outcome,
            FetchOutcome::Hit(_)
        ));
        // Point the source at a dead port so the revalidation fetch fails (offline).
        st.sources.write().await.insert(
            "s".into(),
            xyz_source("http://127.0.0.1:1/img/{z}/{x}/{y}".into()),
        );
        match get_tile(&st, "s", 1, 0, 0, None).await.outcome {
            FetchOutcome::Hit(r) => {
                assert!(r.stale, "the offline read serves the stale cached tile")
            }
            _ => panic!("expected a stale hit"),
        }
    }

    #[tokio::test]
    async fn an_unknown_source_is_not_allowed() {
        let db = NamedTempFile::new().unwrap();
        let st = state_with(&db, dev_knobs(), xyz_source("http://x/{z}/{x}/{y}".into())).await;
        assert!(matches!(
            get_tile(&st, "nope", 0, 0, 0, None).await.outcome,
            FetchOutcome::NotAllowed
        ));
    }

    #[tokio::test]
    async fn a_timed_out_fetch_retries_once_at_the_escalated_timeout() {
        let hits = Arc::new(AtomicUsize::new(0));
        // Hit 1 sleeps 1s against the 100ms base timeout (a forced timeout); hit 2 answers instantly.
        let addr = spawn_counting_stub(hits.clone(), 1, std::time::Duration::from_secs(1)).await;
        let db = NamedTempFile::new().unwrap();
        let st = state_with(
            &db,
            fast_timeout_knobs(),
            xyz_source(format!("http://{addr}/img/{{z}}/{{x}}/{{y}}")),
        )
        .await;
        assert!(
            matches!(
                get_tile(&st, "s", 1, 0, 0, None).await.outcome,
                FetchOutcome::Hit(_)
            ),
            "the single retry at the escalated timeout succeeds"
        );
        assert_eq!(
            hits.load(Ordering::SeqCst),
            2,
            "exactly one retry: two upstream hits"
        );
    }

    #[tokio::test]
    async fn a_timeout_is_never_negative_cached() {
        let hits = Arc::new(AtomicUsize::new(0));
        // Every hit sleeps 1s against the 100ms base, so both the initial fetch and its retry time out.
        let addr = spawn_counting_stub(hits, usize::MAX, std::time::Duration::from_secs(1)).await;
        let db = NamedTempFile::new().unwrap();
        let st = state_with(
            &db,
            fast_timeout_knobs(),
            xyz_source(format!("http://{addr}/img/{{z}}/{{x}}/{{y}}")),
        )
        .await;
        assert!(matches!(
            get_tile(&st, "s", 1, 0, 0, None).await.outcome,
            FetchOutcome::Unavailable
        ));
        assert!(
            st.cache.get(TileKey::new("s", 1, 0, 0)).unwrap().is_none(),
            "a timeout leaves no cache row, unlike a 404"
        );
    }

    #[tokio::test]
    async fn repeated_timeouts_escalate_the_per_source_timeout() {
        let hits = Arc::new(AtomicUsize::new(0));
        // Hits 1 and 2 (the first request and its retry) sleep 1s; later hits answer instantly.
        let addr = spawn_counting_stub(hits, 2, std::time::Duration::from_secs(1)).await;
        let db = NamedTempFile::new().unwrap();
        let st = state_with(
            &db,
            fast_timeout_knobs(),
            xyz_source(format!("http://{addr}/img/{{z}}/{{x}}/{{y}}")),
        )
        .await;
        // The first request times out twice, so the streak reaches 2 and the schedule reads base << 2.
        assert!(matches!(
            get_tile(&st, "s", 1, 0, 0, None).await.outcome,
            FetchOutcome::Unavailable
        ));
        assert_eq!(
            st.upstream_health.timeout_ms("s"),
            400,
            "two timeouts escalate the source to base << 2"
        );
        assert!(st.upstream_health.blocked("s", now_secs()));
        assert!(matches!(
            get_tile(&st, "s", 1, 0, 0, None).await.outcome,
            FetchOutcome::Unavailable
        ));
        st.upstream_health.record_success("s", now_secs());
        assert!(matches!(
            get_tile(&st, "s", 1, 0, 0, None).await.outcome,
            FetchOutcome::Hit(_)
        ));
        assert_eq!(
            st.upstream_health.timeout_ms("s"),
            400,
            "a success within the quiet window keeps the escalated timeout"
        );
    }

    #[tokio::test]
    async fn a_detached_fill_survives_caller_cancellation() {
        let hits = Arc::new(AtomicUsize::new(0));
        // Default base (20s), so no adaptive timing is in play. The stub sleeps 200ms then serves.
        let addr =
            spawn_counting_stub(hits, usize::MAX, std::time::Duration::from_millis(200)).await;
        let db = NamedTempFile::new().unwrap();
        let st = state_with(
            &db,
            dev_knobs(),
            xyz_source(format!("http://{addr}/img/{{z}}/{{x}}/{{y}}")),
        )
        .await;
        // Cancel the caller at 50ms, before the 200ms upstream answers: the get_tile future is dropped.
        let _ = tokio::time::timeout(
            std::time::Duration::from_millis(50),
            get_tile(&st, "s", 3, 1, 2, None),
        )
        .await;
        // The detached fill completes the fetch and stores the tile, so the row appears shortly after.
        let mut appeared = false;
        for _ in 0..250 {
            if st.cache.get(TileKey::new("s", 3, 1, 2)).unwrap().is_some() {
                appeared = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(
            appeared,
            "the detached fill stored the tile despite the caller being cancelled"
        );
    }

    #[tokio::test]
    async fn a_slow_source_serves_stale_immediately() {
        let hits = Arc::new(AtomicUsize::new(0));
        // The revalidation stub sleeps 1s; fresh_secs 0 makes the primed tile immediately stale.
        let addr = spawn_counting_stub(hits, usize::MAX, std::time::Duration::from_secs(1)).await;
        let db = NamedTempFile::new().unwrap();
        let knobs = Knobs {
            fresh_secs: 0,
            ..dev_knobs()
        };
        let st = state_with(
            &db,
            knobs,
            xyz_source(format!("http://{addr}/img/{{z}}/{{x}}/{{y}}")),
        )
        .await;
        prime_stale_slow_tile(&st);
        // The stale hit returns immediately, well before the 1s revalidation would answer.
        let outcome = tokio::time::timeout(
            std::time::Duration::from_millis(500),
            get_tile(&st, "s", 1, 0, 0, None),
        )
        .await
        .map(|lookup| lookup.outcome);
        match outcome {
            Ok(FetchOutcome::Hit(r)) => {
                assert!(r.stale, "the slow source serves the stale tile immediately")
            }
            _ => panic!("expected a stale hit within 500ms"),
        }
    }

    #[tokio::test]
    async fn a_slow_source_answers_not_modified_for_a_matching_etag() {
        let hits = Arc::new(AtomicUsize::new(0));
        // The revalidation stub sleeps 1s; fresh_secs 0 makes the primed tile immediately stale.
        let addr = spawn_counting_stub(hits, usize::MAX, std::time::Duration::from_secs(1)).await;
        let db = NamedTempFile::new().unwrap();
        let knobs = Knobs {
            fresh_secs: 0,
            ..dev_knobs()
        };
        let st = state_with(
            &db,
            knobs,
            xyz_source(format!("http://{addr}/img/{{z}}/{{x}}/{{y}}")),
        )
        .await;
        prime_stale_slow_tile(&st);
        // A matching validator short-circuits to 304 immediately, well before the 1s revalidation.
        let outcome = tokio::time::timeout(
            std::time::Duration::from_millis(500),
            get_tile(&st, "s", 1, 0, 0, Some("e".into())),
        )
        .await
        .map(|lookup| lookup.outcome);
        match outcome {
            Ok(FetchOutcome::NotModified { etag, .. }) => {
                assert_eq!(
                    etag, "e",
                    "the matching etag answers 304 with the stale etag"
                )
            }
            _ => panic!("expected a not-modified within 500ms"),
        }
    }

    #[tokio::test]
    async fn concurrent_stale_reads_on_a_slow_source_spawn_one_fill() {
        let hits = Arc::new(AtomicUsize::new(0));
        // Every hit sleeps 1s; fresh_secs 0 makes the primed tile immediately stale.
        let addr =
            spawn_counting_stub(hits.clone(), usize::MAX, std::time::Duration::from_secs(1)).await;
        let db = NamedTempFile::new().unwrap();
        let knobs = Knobs {
            fresh_secs: 0,
            ..dev_knobs()
        };
        let st = state_with(
            &db,
            knobs,
            xyz_source(format!("http://{addr}/img/{{z}}/{{x}}/{{y}}")),
        )
        .await;
        prime_stale_slow_tile(&st);
        st.upstream_health.record_success("s", now_secs());
        // Both reads return the stale tile immediately; the spawn guard and the single-flight lock keep
        // the concurrent stale reads to a single in-flight upstream fetch.
        let a = get_tile(&st, "s", 1, 0, 0, None).await.outcome;
        let b = get_tile(&st, "s", 1, 0, 0, None).await.outcome;
        assert!(matches!(a, FetchOutcome::Hit(_)));
        assert!(matches!(b, FetchOutcome::Hit(_)));
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert_eq!(
            hits.load(Ordering::SeqCst),
            1,
            "concurrent stale reads coalesce to one background fill"
        );
    }
}
