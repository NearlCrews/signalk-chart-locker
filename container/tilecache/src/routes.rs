//! The axum HTTP surface. The plugin (and only the plugin, over the resolved private address) reaches
//! these: GET /tile/:source/:z/:x/:y serves a cached or freshly fetched raster tile, POST /config
//! pushes the source allowlist, and /health and /cache/stats report status. The basemap /style routes
//! live in `style.rs`.

use crate::fetcher::{get_tile, FetchOutcome, TileLookup};
use crate::response::IfNoneMatch;
use crate::source::ChartSource;
use crate::state::AppState;
use axum::{
    body::{Body, Bytes, HttpBody},
    extract::{DefaultBodyLimit, Path, Request, State},
    http::{header, HeaderMap, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use std::pin::Pin;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::task::{Context, Poll};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// Build the router. The style routes are added by `crate::style::style_routes`. The two middleware
/// layers take only the fields they read, because axum clones a layer's state on every request.
pub fn app(state: AppState) -> Router {
    let admission = Admission {
        requests: state.request_semaphore.clone(),
        health: state.health_request_semaphore.clone(),
        control: Arc::new(Semaphore::new(1)),
        wait_ms: state.knobs.admission_wait_ms,
    };
    let control_token = state.control_token.clone();
    Router::new()
        .route("/health", get(health))
        .route("/archive/export", post(crate::archive::export))
        .route("/archive/import", post(crate::archive::import))
        .route("/cache/integrity", post(integrity))
        .route("/cache/stats", get(stats))
        .route("/config", post(config))
        .route("/cache/scroll-ttl", post(set_scroll_ttl))
        .route("/cache/clear-scroll", post(clear_scroll))
        .route("/cache/regions", get(all_region_bytes_route))
        .route("/tile/{source}/{z}/{x}/{y}", get(tile))
        .route("/warm", post(warm_start))
        .route("/warm/region/{region_id}", get(warm_status_for_region))
        .route("/warm/{job_id}", get(warm_status))
        .route("/warm/{job_id}/cancel", post(warm_cancel))
        .route(
            "/cache/region/{region_id}",
            axum::routing::get(region_bytes_route).delete(delete_region_route),
        )
        .merge(crate::style::style_routes())
        .merge(crate::geocode::geocode_routes())
        .with_state(state)
        .layer(DefaultBodyLimit::max(crate::state::MAX_REQUEST_BODY_BYTES))
        .layer(middleware::from_fn_with_state(
            control_token,
            require_control_token,
        ))
        .layer(middleware::from_fn_with_state(admission, request_admission))
}

/// Require the control token on every request that is not a read, before any handler or body
/// extractor runs. Every GET and HEAD route is a read, and every POST and DELETE route mutates cache
/// or configuration state, so the method decides. Checking here rather than in each handler keeps an
/// unauthenticated caller from making the container parse up to the full control body budget, and a
/// mutating route added later is covered without anyone having to remember the check.
async fn require_control_token(
    State(control_token): State<Option<Arc<str>>>,
    request: Request,
    next: Next,
) -> Response {
    let read = matches!(*request.method(), Method::GET | Method::HEAD);
    if !read && !mutation_authorized(control_token.as_deref(), request.headers()) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    next.run(request).await
}

/// The admission semaphores and wait bound, the only service state `request_admission` reads.
#[derive(Clone)]
struct Admission {
    requests: Arc<Semaphore>,
    health: Arc<Semaphore>,
    control: Arc<Semaphore>,
    wait_ms: u64,
}

/// Bound concurrent work before a handler can enqueue a SQLite blocking task. Health uses a
/// separate, bounded reserve so a tile storm cannot consume every probe slot, and health probes
/// never queue: they measure capacity, and a queued probe would report a saturated service as
/// merely slow. Ordinary requests wait a bounded time for a slot instead of shedding instantly,
/// because an HTTP/2 chart client multiplexes a whole pan or zoom burst at once and instantly
/// shed tiles become permanent holes on the chart. Parked waiters hold no request or response
/// bodies, so the retained-body budget is unchanged; the wait bound plus the transport's own
/// stream limits bound the parked set. The permit spans both the handler and the response body's
/// final frame or drop.
async fn request_admission(
    State(admission): State<Admission>,
    request: Request,
    next: Next,
) -> Response {
    let is_health = request.uri().path() == "/health";
    let wait_ms = admission.wait_ms;
    let semaphore = if is_health {
        admission.health
    } else if (request.uri().path() == "/config" || request.uri().path().starts_with("/warm"))
        && admission.requests.available_permits() == 0
    {
        admission.control
    } else {
        admission.requests
    };
    let permit = if is_health || wait_ms == 0 {
        semaphore.try_acquire_owned().ok()
    } else {
        match tokio::time::timeout(
            std::time::Duration::from_millis(wait_ms),
            semaphore.acquire_owned(),
        )
        .await
        {
            Ok(Ok(acquired)) => Some(acquired),
            _ => None,
        }
    };
    let Some(permit) = permit else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "1")],
            "tile cache is busy",
        )
            .into_response();
    };
    let response = next.run(request).await;
    let (parts, body) = response.into_parts();
    Response::from_parts(
        parts,
        Body::new(AdmissionBody {
            inner: body,
            _permit: permit,
        }),
    )
}

/// Keep request admission charged through the response body's final frame or drop. This bounds the
/// retained tile bytes for slow or disconnected consumers as well as the handler work itself.
struct AdmissionBody {
    inner: Body,
    _permit: OwnedSemaphorePermit,
}

impl HttpBody for AdmissionBody {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<http_body::Frame<Self::Data>, Self::Error>>> {
        Pin::new(&mut self.get_mut().inner).poll_frame(context)
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> http_body::SizeHint {
        self.inner.size_hint()
    }
}

pub(crate) const CONTROL_TOKEN_HEADER: &str = "x-tilecache-token";

fn mutation_authorized(expected: Option<&str>, headers: &HeaderMap) -> bool {
    control_authorized(
        expected,
        headers
            .get(CONTROL_TOKEN_HEADER)
            .and_then(|value| value.to_str().ok()),
    )
}

/// Compare the supplied control token against the expected one in time independent of where they
/// differ. No configured token authorizes nothing.
fn control_authorized(expected: Option<&str>, supplied: Option<&str>) -> bool {
    let Some(expected) = expected else {
        return false;
    };
    let supplied = supplied.unwrap_or_default().as_bytes();
    let expected = expected.as_bytes();
    let max_len = supplied.len().max(expected.len());
    let mut diff = supplied.len() ^ expected.len();
    for index in 0..max_len {
        diff |= supplied.get(index).copied().unwrap_or_default() as usize
            ^ expected.get(index).copied().unwrap_or_default() as usize;
    }
    diff == 0
}

async fn health(State(st): State<AppState>) -> Response {
    let cache = st.cache.clone();
    let database_ready = matches!(
        tokio::task::spawn_blocking(move || cache.probe()).await,
        Ok(Ok(()))
    );
    let configured = st.configured.load(Ordering::Relaxed);
    let status = if database_ready { "ok" } else { "degraded" };
    let body = Json(serde_json::json!({
        "status": status,
        "databaseReady": database_ready,
        "configured": configured
    }));
    if database_ready {
        body.into_response()
    } else {
        (StatusCode::SERVICE_UNAVAILABLE, body).into_response()
    }
}

async fn integrity(State(st): State<AppState>) -> Response {
    match st
        .cache_task("cache_integrity", None, |cache| cache.integrity())
        .await
    {
        Some(ok) => Json(serde_json::json!({"ok":ok})).into_response(),
        None => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn stats(State(st): State<AppState>) -> Response {
    let cap = st.live_cap_bytes.load(Ordering::Relaxed);
    let r = st.live_regions_budget.load(Ordering::Relaxed);
    let p = st.live_position_warm_budget.load(Ordering::Relaxed);
    let configured = st.configured.load(Ordering::Relaxed);
    // Run the SQLite and filesystem reads on a blocking thread. real_region_pinned_bytes probes
    // region_tiles per pinned tile, so on a large cache it can scan for many seconds; available_bytes
    // also performs a filesystem query. Keeping both off the async runtime stops one stats call from
    // wedging the async reactor. Any database or task failure returns 500 so callers never mistake
    // fabricated zero totals for a healthy empty cache.
    let Some((
        rows,
        bytes,
        pinned_bytes,
        pw,
        real_pinned,
        source_rows,
        reusable_bytes,
        available_bytes,
    )) = st
        .cache_task("cache_stats", None, |cache| {
            let available_bytes = cache.available_bytes().ok();
            let (rows, bytes, pinned_bytes) = cache.stats()?;
            // The position-warm pseudo-region's pinned bytes, reported as positionWarmBytes.
            let pw = cache.region_bytes(crate::state::POSITION_WARM_REGION_ID)?;
            // The exact real-region pinned bytes: a tile shared between a real region and the
            // position-warm pseudo-region counts once here, so the regions budget gate is not
            // under-counted by subtracting a shared tile fully.
            let real_pinned =
                cache.real_region_pinned_bytes(crate::state::POSITION_WARM_REGION_ID)?;
            let source_rows = cache.per_source_stats()?;
            let reusable_bytes = cache.reusable_bytes()?;
            Ok((
                rows,
                bytes,
                pinned_bytes,
                pw,
                real_pinned,
                source_rows,
                reusable_bytes,
                available_bytes,
            ))
        })
        .await
    else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let avg: serde_json::Map<String, serde_json::Value> = source_rows
        .iter()
        .filter_map(|stats| {
            stats
                .average_bytes
                .map(|value| (stats.source.clone(), serde_json::json!(value)))
        })
        .collect();
    let by_source: Vec<serde_json::Value> = source_rows
        .into_iter()
        .filter(|stats| stats.scroll_rows > 0)
        .map(|stats| {
            serde_json::json!({
                "source": stats.source,
                "bytes": stats.scroll_bytes,
                "rows": stats.scroll_rows
            })
        })
        .collect();
    // Per-source upstream health, present only for sources with a live health entry. The in-memory
    // snapshot is a fast lock, so it runs on the reactor rather than the blocking cache pool. timeoutSecs
    // is the adaptive timeout in whole seconds, rounded up so a sub-second remainder never floors to a
    // smaller reported timeout; lastTimeoutAt is Unix epoch seconds.
    let upstream: serde_json::Map<String, serde_json::Value> = st
        .upstream_health
        .snapshot()
        .into_iter()
        .map(|h| {
            (
                h.source,
                serde_json::json!({
                    "slow": h.streak > 0, "failures":h.failures, "online":h.online, "retryAt":h.retry_at,
                    "timeoutSecs": h.timeout_ms.div_ceil(1000),
                    "lastTimeoutAt": h.last_timeout_at,
                }),
            )
        })
        .collect();
    Json(serde_json::json!({
        "rows": rows,
        "bytes": bytes,
        "cap": cap,
        "pinnedBytes": pinned_bytes,
        "scrollBytes": (bytes - pinned_bytes).max(0),
        "regionsBudgetBytes": r,
        "positionWarmBudgetBytes": p,
        "positionWarmBytes": pw,
        // Each category is gated against its own logical membership slice. A tile shared between
        // position and a saved region counts in both category figures but only once in physical bytes.
        "regionsFreeBytes": ((r - p) - real_pinned).max(0),
        "perSourceAvgBytes": avg,
        "bySource": by_source,
        "upstream": upstream,
        "configured": configured,
        "availableBytes": available_bytes,
        "sqliteReusableBytes": reusable_bytes,
        "effectiveAvailableBytes": available_bytes.map(|bytes| bytes.saturating_add(reusable_bytes)),
        "minimumHeadroomBytes": crate::cache::MIN_FREE_HEADROOM_BYTES,
        "diskPressure": disk_pressure(available_bytes, reusable_bytes),
        "diagnostics": {
            "diskPressureEvents": st.cache.disk_pressure_events(),
            "warmRejections": st.warm_rejections.load(Ordering::Relaxed),
            "configPushes": st.config_pushes.load(Ordering::Relaxed),
            "cacheOperationErrors": st.cache.operation_error_events(),
        },
    })).into_response()
}

/// True when the cache is declining writes for lack of headroom, judged by the same rule the store
/// paths apply. Free SQLite pages count: the cache reuses them before it grows the file, so a full
/// filesystem with a populated freelist is still storing tiles. None when free space is unknown.
fn disk_pressure(available_bytes: Option<u64>, reusable_bytes: u64) -> Option<bool> {
    available_bytes.map(|available| !crate::cache::has_headroom(available, reusable_bytes, 0))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigBody {
    sources: Vec<ChartSource>,
    // public_base stays verbatim: serde rename_all = "camelCase" maps it to the wire key publicBase,
    // which the plugin already sends.
    #[serde(default)]
    public_base: Option<String>,
    #[serde(default)]
    cap_bytes: Option<i64>,
    #[serde(default)]
    regions_budget_bytes: Option<i64>,
    #[serde(default)]
    position_warm_budget_bytes: Option<i64>,
    #[serde(default)]
    scroll_ttl_secs: Option<i64>,
    #[serde(default)]
    geocoding_enabled: Option<bool>,
    #[serde(default)]
    low_data: bool,
}

const MAX_CONFIG_SOURCES: usize = 128;

/// The scroll-tile TTL ceiling: one year in seconds. Shared by the config push and the live
/// scroll-ttl route so the two accept the same range.
const MAX_SCROLL_TTL_SECS: i64 = 365 * 86_400;

/// Why a config push was rejected. The closed set is named so each reason string exists once; the
/// string reaches both the container log and the 400 response body.
///
/// Every reason is a fixed token carrying nothing from the request. The plugin relies on that: it
/// folds this body into the Signal K status line an operator reads, bounded but not stripped of
/// control characters. Interpolating a rejected source id here (the obvious way to make the message
/// more useful) would put attacker-influenced text into that status line and into the container log,
/// where a newline forges log lines, so it requires sanitizing at this end first.
/// `config_rejection_reasons_stay_fixed_tokens` enforces this.
enum ConfigRejection {
    TooManySources,
    TooManyStyleSources,
    InvalidSource,
    InvalidPublicBase,
    InvalidBudget,
    InvalidTtl,
}

impl ConfigRejection {
    fn as_str(&self) -> &'static str {
        match self {
            Self::TooManySources => "too_many_sources",
            Self::TooManyStyleSources => "too_many_style_sources",
            Self::InvalidSource => "invalid_source",
            Self::InvalidPublicBase => "invalid_public_base",
            Self::InvalidBudget => "invalid_budget",
            Self::InvalidTtl => "invalid_ttl",
        }
    }
}

enum CapEnforcement {
    Applied,
    Irreducible { pinned_bytes: i64 },
}

/// Replace the source allowlist (and optionally the public base and the cap and budget knobs) atomically.
///
/// Lowering R (or P) below the currently pinned bytes is the owner's deliberate action and is accepted
/// as-is. Existing pins are not retroactively trimmed; under the soft reserve a region warm only ever
/// evicts unpinned scroll tiles, so the pinned set can sit above the new R until a re-download or a
/// per-region delete converges it. The physical total stays at or below the cap throughout. This is
/// documented and acceptable, not a bug.
async fn config(State(st): State<AppState>, Json(body): Json<ConfigBody>) -> Response {
    // Only the request awaits the join. A client disconnect cannot strand an odd generation.
    tokio::spawn(apply_config(st, body))
        .await
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn apply_config(st: AppState, body: ConfigBody) -> Response {
    // Serialize the fallback reads as well as publication. Two partial config pushes must derive their
    // omitted fields from one coherent predecessor rather than racing on independently loaded atomics.
    let _config_guard = st.config_update.lock().await;
    let cap = body
        .cap_bytes
        .unwrap_or_else(|| st.live_cap_bytes.load(Ordering::Relaxed));
    let regions = body
        .regions_budget_bytes
        .unwrap_or_else(|| st.live_regions_budget.load(Ordering::Relaxed));
    let position = body
        .position_warm_budget_bytes
        .unwrap_or_else(|| st.live_position_warm_budget.load(Ordering::Relaxed));
    let ttl = body
        .scroll_ttl_secs
        .unwrap_or_else(|| st.live_scroll_ttl_secs.load(Ordering::Relaxed));
    let mut ids = std::collections::HashSet::new();
    let style_source_count = body
        .sources
        .iter()
        .filter(|source| {
            matches!(
                &source.upstream,
                crate::source::UpstreamTemplate::Style { .. }
            )
        })
        .count();
    let invalid_public_base = body.public_base.as_ref().is_some_and(|base| {
        !base.starts_with('/')
            || base.starts_with("//")
            || base.len() > 512
            || base.chars().any(|ch| ch.is_control() || ch.is_whitespace())
            || base.contains(['\\', '?', '#'])
    });
    // The rejection reason reaches the operator twice: the container log and the 400 body, which
    // the plugin's push client reads into its own error. A silent 400 leaves a failed push with no
    // way to tell which guard tripped. Source validity and dedup run before the style-count guard
    // so a payload failing both is blamed on the disqualifying condition, not the count.
    let rejection = if body.sources.len() > MAX_CONFIG_SOURCES {
        Some(ConfigRejection::TooManySources)
    } else if body.sources.iter().any(|source| {
        !source.is_valid(st.knobs.allow_private_egress) || !ids.insert(source.id.as_str())
    }) {
        Some(ConfigRejection::InvalidSource)
    } else if style_source_count > crate::style::MAX_LEARNED_STYLE_ENTRIES {
        Some(ConfigRejection::TooManyStyleSources)
    } else if invalid_public_base {
        Some(ConfigRejection::InvalidPublicBase)
    } else if cap <= 0 || regions < 0 || regions > cap || position < 0 || position > regions {
        Some(ConfigRejection::InvalidBudget)
    } else if !(0..=MAX_SCROLL_TTL_SECS).contains(&ttl) {
        Some(ConfigRejection::InvalidTtl)
    } else {
        None
    };
    if let Some(rejection) = rejection {
        let reason = rejection.as_str();
        eprintln!("event=config_rejected reason={reason}");
        return (StatusCode::BAD_REQUEST, reason).into_response();
    }
    let source_count = body.sources.len();
    let cache = st.cache.clone();
    match tokio::task::spawn_blocking(move || {
        let pinned_bytes = cache.pinned_bytes();
        if pinned_bytes > cap {
            return Ok::<CapEnforcement, rusqlite::Error>(CapEnforcement::Irreducible {
                pinned_bytes,
            });
        }
        cache.evict_to(cap)?;
        Ok::<CapEnforcement, rusqlite::Error>(CapEnforcement::Applied)
    })
    .await
    {
        Ok(Ok(CapEnforcement::Applied)) => {}
        Ok(Ok(CapEnforcement::Irreducible { pinned_bytes })) => {
            return (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "error": "capBelowPinnedBytes",
                    "capBytes": cap,
                    "pinnedBytes": pinned_bytes,
                })),
            )
                .into_response();
        }
        Ok(Err(error)) => {
            st.cache
                .record_operation_error("config_cap_enforcement_failed", None, &error);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
        Err(error) => {
            st.cache
                .record_operation_error("config_cap_task_failed", None, &error);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    let sources = body
        .sources
        .into_iter()
        .map(|source| (source.id.clone(), source))
        .collect();
    // Only a different catalog invalidates learned styles and in-flight jobs.
    let publication =
        if !st.configured.load(Ordering::Acquire) || *st.sources.read().await != sources {
            let published = st.config_generation.fetch_add(1, Ordering::AcqRel) + 2;
            *st.sources.write().await = sources;
            crate::style::rehydrate_style_state(&st, published).await;
            Some(published)
        } else {
            None
        };
    st.low_data.store(body.low_data, Ordering::Release);
    if let Some(pb) = body.public_base {
        *st.public_base.write().await = pb;
    }
    if let Some(c) = body.cap_bytes {
        st.live_cap_bytes.store(c, Ordering::Relaxed);
    }
    if let Some(r) = body.regions_budget_bytes {
        st.live_regions_budget.store(r, Ordering::Relaxed);
    }
    if let Some(p) = body.position_warm_budget_bytes {
        st.live_position_warm_budget.store(p, Ordering::Relaxed);
    }
    if let Some(t) = body.scroll_ttl_secs {
        st.live_scroll_ttl_secs.store(t, Ordering::Relaxed);
    }
    if let Some(enabled) = body.geocoding_enabled {
        st.geocoding_enabled.store(enabled, Ordering::Release);
    }
    if let Some(published) = publication {
        st.config_generation.store(published, Ordering::Release);
    }
    // Wakes the sweeper, which then sees the TTL published above.
    st.mark_configured();
    st.config_pushes.fetch_add(1, Ordering::Relaxed);
    let cache = st.cache.clone();
    tokio::task::spawn_blocking(move || {
        if let Err(e) = cache.reclaim_free_pages() {
            cache.record_operation_error("config_reclaim_failed", None, &e);
        }
    });
    eprintln!("event=config_push_applied sources={source_count}");
    StatusCode::NO_CONTENT.into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScrollTtlBody {
    ttl_secs: i64,
}

/// POST /cache/scroll-ttl: set only the live scroll TTL. A dedicated route so a live TTL edit does
/// not re-push the source allowlist or clear the learned style state, which POST /config does.
async fn set_scroll_ttl(State(st): State<AppState>, Json(body): Json<ScrollTtlBody>) -> StatusCode {
    if !(0..=MAX_SCROLL_TTL_SECS).contains(&body.ttl_secs) {
        return StatusCode::BAD_REQUEST;
    }
    st.live_scroll_ttl_secs
        .store(body.ttl_secs, Ordering::Relaxed);
    StatusCode::NO_CONTENT
}

/// POST /cache/clear-scroll: delete every unpinned scroll tile, keeping pinned region and
/// position-warm tiles. Runs on a blocking thread because the chunked delete is synchronous.
async fn clear_scroll(State(st): State<AppState>) -> Response {
    match st
        .cache_task("cache_clear_unpinned", None, |cache| cache.clear_unpinned())
        .await
    {
        Some((bytes, rows)) => {
            Json(serde_json::json!({ "freedBytes": bytes, "freedRows": rows })).into_response()
        }
        None => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// GET /cache/region/:region_id: the total bytes a region currently pins.
async fn region_bytes_route(State(st): State<AppState>, Path(region_id): Path<String>) -> Response {
    if !crate::warm::valid_region_id(&region_id) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    match st
        .cache_task("cache_region_bytes", None, move |cache| {
            cache.region_bytes(&region_id)
        })
        .await
    {
        Some(bytes) => Json(serde_json::json!({ "bytes": bytes })).into_response(),
        None => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// GET /cache/regions: all region byte totals in one SQLite query.
async fn all_region_bytes_route(State(st): State<AppState>) -> Response {
    match st
        .cache_task("cache_region_totals", None, |cache| cache.region_summary())
        .await
    {
        Some(rows) => {
            let mut regions = serde_json::Map::new();
            let mut details = serde_json::Map::new();
            for (id, bytes, count, oldest) in rows {
                if id.starts_with(crate::cache::STAGING_REGION_PREFIX) || id.contains(':') {
                    continue;
                }
                details.insert(
                    id.clone(),
                    serde_json::json!({"tileCount":count,"oldestFetchedAt":oldest}),
                );
                regions.insert(id, serde_json::json!(bytes));
            }
            Json(serde_json::json!({"regions":regions,"details":details})).into_response()
        }
        None => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// DELETE /cache/region/:region_id: drop a region's pins, then bound the scroll cache at the cap.
async fn delete_region_route(
    State(st): State<AppState>,
    Path(region_id): Path<String>,
) -> StatusCode {
    // The reserved pseudo-regions (position-warm and basemap assets) are managed by the warm engine, not
    // by the region API, so refuse to let a caller unpin them out from under it.
    if !crate::warm::valid_region_id(&region_id)
        || region_id == crate::state::POSITION_WARM_REGION_ID
        || region_id == crate::state::BASEMAP_ASSETS_REGION_ID
    {
        return StatusCode::FORBIDDEN;
    }
    if !crate::warm::cancel_region_warms(&st, &region_id).await {
        eprintln!("event=region_delete_cancel_timeout region_id={region_id}");
        return StatusCode::CONFLICT;
    }
    let cap = st.live_cap_bytes.load(Ordering::Relaxed);
    // The blocking task takes ownership of the id, and both failure events name the region an
    // operator needs to know did not go away, so the two share one allocation by reference count
    // rather than the success path copying a string it then drops untouched.
    let region_id: Arc<str> = region_id.into();
    let task_region_id = Arc::clone(&region_id);
    // delete_region walks region_tiles and can demote many pinned rows, so run it and the follow-up
    // evict_to on a blocking thread rather than on the async runtime.
    let deleted = st
        .cache_task(
            "cache_region_delete",
            Some(("region_id", &*region_id)),
            move |cache| {
                cache.delete_region(&task_region_id)?;
                // delete_region demotes refcount-zero tiles from pinned to unpinned without changing
                // total_bytes, so the total is already at or below the cap and this evict_to is
                // effectively a no-op. Kept for safety: it cannot exceed the cap and trims nothing it
                // should keep.
                crate::fetcher::log_cache_err(cache, "cache_eviction_failed", cache.evict_to(cap));
                Ok(())
            },
        )
        .await;
    if deleted.is_some() {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::INTERNAL_SERVER_ERROR
    }
}

async fn tile(
    State(st): State<AppState>,
    Path((source, z, x, y)): Path<(String, u32, u32, u32)>,
    IfNoneMatch(if_none_match): IfNoneMatch,
) -> Response {
    let TileLookup {
        outcome,
        max_age_seconds,
    } = get_tile(&st, &source, z, x, y, if_none_match).await;
    // A time-dynamic source declares how long one of its tiles stays usable, and the browser is a
    // cache as much as the container is, so it is told what is left of that same window.
    let remaining = |fetched_at| {
        crate::response::remaining_max_age(max_age_seconds, fetched_at, crate::state::now_secs())
    };
    match outcome {
        FetchOutcome::Hit(t) => crate::response::tile_http_response_with_max_age(
            &t.content_type,
            &t.etag,
            t.stale,
            t.body,
            None,
            remaining(t.fetched_at),
        ),
        FetchOutcome::NotModified {
            etag,
            stale,
            fetched_at,
        } => crate::response::tile_http_response_with_max_age(
            "",
            &etag,
            stale,
            bytes::Bytes::new(),
            Some(&etag),
            remaining(fetched_at),
        ),
        FetchOutcome::Empty { status } => StatusCode::from_u16(status)
            .unwrap_or(StatusCode::NOT_FOUND)
            .into_response(),
        FetchOutcome::NotAllowed => StatusCode::NOT_FOUND.into_response(),
        FetchOutcome::BadRequest(_) => StatusCode::BAD_REQUEST.into_response(),
        FetchOutcome::Unavailable => StatusCode::BAD_GATEWAY.into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WarmBody {
    sources: Vec<String>,
    bbox: [f64; 4],
    #[serde(default)]
    additional_bbox: Option<[f64; 4]>,
    minzoom: u32,
    maxzoom: u32,
    #[serde(default)]
    region_id: Option<String>,
}

// Build placeholder ChartSource values keyed only by id; start_warm resolves each against the
// allowlist and expands style sources from their validated learned templates. The placeholder
// fields beyond `id` are unused after resolution.
async fn warm_start(State(st): State<AppState>, Json(body): Json<WarmBody>) -> Response {
    if body.sources.is_empty() || body.sources.len() > crate::warm::MAX_WARM_SOURCES {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let placeholders: Vec<crate::source::ChartSource> = body
        .sources
        .iter()
        .map(|id| crate::source::ChartSource {
            id: id.clone(),
            title: String::new(),
            upstream: crate::source::UpstreamTemplate::Xyz {
                url_template: String::new(),
            },
            tile_size: 256,
            minzoom: body.minzoom,
            maxzoom: body.maxzoom,
            vector_maxzoom: None,
            bounds: None,
            coverage: None,
            // A placeholder carries the id only; start_warm resolves the real definition, and its
            // TTL, from the allowlist before counting or warming anything.
            max_age_seconds: None,
            attribution: String::new(),
        })
        .collect();
    let req = crate::warm::WarmRequest {
        sources: placeholders,
        bbox: body.bbox,
        additional_bbox: body.additional_bbox,
        minzoom: body.minzoom,
        maxzoom: body.maxzoom,
        region_id: body.region_id,
    };
    match crate::warm::start_warm(&st, req).await {
        Ok(job_id) => {
            (StatusCode::OK, Json(serde_json::json!({ "jobId": job_id }))).into_response()
        }
        Err(crate::warm::StartError::UnknownSource(_)) => {
            st.warm_rejections.fetch_add(1, Ordering::Relaxed);
            eprintln!("event=warm_rejected reason=unknown_source");
            StatusCode::NOT_FOUND.into_response()
        }
        Err(crate::warm::StartError::TooMany(n)) => {
            st.warm_rejections.fetch_add(1, Ordering::Relaxed);
            eprintln!("event=warm_rejected reason=tile_limit tiles={n}");
            (StatusCode::BAD_REQUEST, format!("too many tiles: {n}")).into_response()
        }
        Err(crate::warm::StartError::BadBbox(m)) | Err(crate::warm::StartError::BadZoom(m)) => {
            st.warm_rejections.fetch_add(1, Ordering::Relaxed);
            eprintln!("event=warm_rejected reason=invalid_geometry");
            (StatusCode::BAD_REQUEST, m).into_response()
        }
        Err(crate::warm::StartError::TooManyJobs) => {
            st.warm_rejections.fetch_add(1, Ordering::Relaxed);
            eprintln!("event=warm_rejected reason=job_limit");
            StatusCode::TOO_MANY_REQUESTS.into_response()
        }
        Err(crate::warm::StartError::TooManyStyleSources(count)) => {
            st.warm_rejections.fetch_add(1, Ordering::Relaxed);
            eprintln!("event=warm_rejected reason=style_source_limit styles={count}");
            (
                StatusCode::BAD_REQUEST,
                format!(
                    "a warm request may select at most {} style sources",
                    crate::style::MAX_LEARNED_STYLE_ENTRIES
                ),
            )
                .into_response()
        }
        Err(crate::warm::StartError::AllSourcesTimeDynamic(sources)) => {
            st.warm_rejections.fetch_add(1, Ordering::Relaxed);
            eprintln!("event=warm_rejected reason=time_dynamic_sources sources={sources}");
            (
                StatusCode::BAD_REQUEST,
                format!("every selected source is time-dynamic and is never warmed: {sources}"),
            )
                .into_response()
        }
        Err(crate::warm::StartError::RegionBusy) => {
            st.warm_rejections.fetch_add(1, Ordering::Relaxed);
            eprintln!("event=warm_rejected reason=region_busy");
            StatusCode::CONFLICT.into_response()
        }
        Err(crate::warm::StartError::BadRegion(message)) => {
            st.warm_rejections.fetch_add(1, Ordering::Relaxed);
            eprintln!("event=warm_rejected reason=invalid_region");
            (StatusCode::BAD_REQUEST, message).into_response()
        }
        Err(crate::warm::StartError::ShuttingDown) => {
            StatusCode::SERVICE_UNAVAILABLE.into_response()
        }
    }
}

async fn warm_status(State(st): State<AppState>, Path(job_id): Path<String>) -> Response {
    if !crate::warm::valid_job_id(&job_id) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    match crate::warm::warm_snapshot(&st, &job_id).await {
        Some(snap) => Json(snap).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn warm_status_for_region(
    State(st): State<AppState>,
    Path(region_id): Path<String>,
) -> Response {
    if !crate::warm::valid_region_id(&region_id) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    match crate::warm::warm_snapshot_for_region(&st, &region_id).await {
        Some(snapshot) => Json(snapshot).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn warm_cancel(State(st): State<AppState>, Path(job_id): Path<String>) -> Response {
    if !crate::warm::valid_job_id(&job_id) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    if crate::warm::cancel_warm(&st, &job_id).await {
        StatusCode::NO_CONTENT.into_response()
    } else {
        StatusCode::NOT_FOUND.into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cache::{CachedTile, TileCache, TileKey};
    use crate::state::Knobs;
    use axum::body::Body;
    use axum::http::Request as HttpRequest;
    use bytes::Bytes;
    use http_body_util::BodyExt;
    use std::net::SocketAddr;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tempfile::NamedTempFile;
    use tokio::net::TcpListener;
    use tower::ServiceExt;

    const TEST_CONTROL_TOKEN: &str = "test-control-token";

    struct Request;

    impl Request {
        fn get(uri: impl AsRef<str>) -> axum::http::request::Builder {
            HttpRequest::get(uri.as_ref())
        }

        fn post(uri: impl AsRef<str>) -> axum::http::request::Builder {
            HttpRequest::post(uri.as_ref()).header(CONTROL_TOKEN_HEADER, TEST_CONTROL_TOKEN)
        }
    }

    async fn spawn_stub(hits: Arc<AtomicUsize>) -> SocketAddr {
        let h = hits.clone();
        let stub = Router::new().route(
            "/img/{z}/{x}/{y}",
            get(move || {
                let h = h.clone();
                async move {
                    h.fetch_add(1, Ordering::SeqCst);
                    ([(header::CONTENT_TYPE, "image/png")], vec![9u8, 9, 9])
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, stub).await.unwrap();
        });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        addr
    }

    fn dev_state(db: &NamedTempFile) -> AppState {
        let cache = Arc::new(TileCache::open(db.path()).unwrap());
        let mut state = AppState::new(
            cache,
            Knobs {
                allow_private_egress: true,
                ..Default::default()
            },
        );
        state.control_token = Some(Arc::from(TEST_CONTROL_TOKEN));
        state
    }

    fn config_json(addr: SocketAddr) -> String {
        format!(
            r#"{{"sources":[{{"id":"s","title":"S","tileSize":256,"minzoom":0,"maxzoom":18,"attribution":"",
                "upstream":{{"mode":"xyz","urlTemplate":"http://{addr}/img/{{z}}/{{x}}/{{y}}"}}}}],"publicBase":"/plugins/p"}}"#
        )
    }

    async fn body_string(resp: Response) -> (StatusCode, String) {
        let status = resp.status();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        (status, String::from_utf8_lossy(&bytes).to_string())
    }

    // Writes reuse free SQLite pages before growing the file, so the pressure flag counts reusable
    // pages as the write gate does and reports pressure only while new tiles go uncached.
    #[test]
    fn disk_pressure_follows_the_write_gate_including_reusable_pages() {
        let headroom = crate::cache::MIN_FREE_HEADROOM_BYTES;
        assert_eq!(disk_pressure(None, headroom), None);
        assert_eq!(disk_pressure(Some(headroom), 0), Some(false));
        assert_eq!(disk_pressure(Some(headroom - 1), 0), Some(true));
        assert_eq!(
            disk_pressure(Some(headroom / 2), headroom / 2),
            Some(false),
            "reusable pages cover the shortfall, so writes are still stored"
        );
        assert_eq!(disk_pressure(Some(headroom / 2), headroom / 4), Some(true));
    }

    // The plugin folds this body into the operator-visible Signal K status line without stripping
    // control characters, so the safety of that path rests entirely on every reason being a fixed
    // token. Enforce it here rather than leaving it to hold by accident: interpolating a rejected
    // source id would be the natural way to make the message more useful, and this fails the moment
    // someone does it without sanitizing first.
    #[test]
    fn config_rejection_reasons_stay_fixed_tokens() {
        for rejection in [
            ConfigRejection::TooManySources,
            ConfigRejection::TooManyStyleSources,
            ConfigRejection::InvalidSource,
            ConfigRejection::InvalidPublicBase,
            ConfigRejection::InvalidBudget,
            ConfigRejection::InvalidTtl,
        ] {
            let reason = rejection.as_str();
            assert!(!reason.is_empty());
            assert!(
                reason
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte == b'_'),
                "{reason} must stay a bare lowercase token: it reaches an operator's status line and the container log unsanitized",
            );
        }
    }

    #[tokio::test]
    async fn health_is_ok_with_an_empty_allowlist() {
        let db = NamedTempFile::new().unwrap();
        let resp = app(dev_state(&db))
            .oneshot(Request::get("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let (status, body) = body_string(resp).await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.contains("\"status\":\"ok\""));
        assert!(body.contains("\"databaseReady\":true"));
        assert!(body.contains("\"configured\":false"));
    }

    #[tokio::test]
    async fn request_admission_sheds_excess_work_but_reserves_health_capacity() {
        let db = NamedTempFile::new().unwrap();
        let mut state = dev_state(&db);
        state.request_semaphore = Arc::new(tokio::sync::Semaphore::new(1));
        state.health_request_semaphore = Arc::new(tokio::sync::Semaphore::new(1));
        // Zero wait exercises the instant-shed path this test pins.
        state.knobs.admission_wait_ms = 0;
        let router = app(state);

        // Keep the first ordinary response body unread. Its admission permit must remain charged after
        // the handler returns, or slow consumers could retain unbounded cached tile bodies.
        let ordinary = router
            .clone()
            .oneshot(Request::get("/cache/regions").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(ordinary.status(), StatusCode::OK);

        let overloaded = router
            .clone()
            .oneshot(Request::get("/cache/stats").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(overloaded.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(overloaded.headers().get(header::RETRY_AFTER).unwrap(), "1");

        // General saturation does not consume the dedicated health reserve, but the same body-lifetime
        // rule applies within that reserve.
        let health = router
            .clone()
            .oneshot(Request::get("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(health.status(), StatusCode::OK);

        let overloaded_health = router
            .clone()
            .oneshot(Request::get("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(overloaded_health.status(), StatusCode::SERVICE_UNAVAILABLE);

        ordinary.into_body().collect().await.unwrap();
        health.into_body().collect().await.unwrap();
        let recovered = router
            .clone()
            .oneshot(Request::get("/cache/regions").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(recovered.status(), StatusCode::OK);
        let recovered_health = router
            .oneshot(Request::get("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(recovered_health.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn request_admission_queues_a_burst_until_a_slot_frees() {
        let db = NamedTempFile::new().unwrap();
        let mut state = dev_state(&db);
        state.request_semaphore = Arc::new(tokio::sync::Semaphore::new(1));
        state.knobs.admission_wait_ms = 2_000;
        let router = app(state);

        // Hold the only slot by leaving the first response body unread.
        let holding = router
            .clone()
            .oneshot(Request::get("/cache/regions").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(holding.status(), StatusCode::OK);

        // The regression this pins: an over-burst request parks for a slot instead of shedding
        // with 503 and leaving a permanent hole on the chart. Freeing the held body must let the
        // parked request complete successfully within its wait budget.
        let queued = tokio::spawn({
            let router = router.clone();
            async move {
                router
                    .oneshot(Request::get("/cache/stats").body(Body::empty()).unwrap())
                    .await
                    .unwrap()
            }
        });
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        holding.into_body().collect().await.unwrap();
        let queued = queued.await.unwrap();
        assert_eq!(queued.status(), StatusCode::OK);
    }

    // The token is checked before any extractor reads the body, so an unauthenticated caller learns
    // nothing about the body grammar and cannot make the container buffer and parse a large payload.
    #[tokio::test]
    async fn an_unauthenticated_mutation_is_refused_before_its_body_is_read() {
        let db = NamedTempFile::new().unwrap();
        let router = app(dev_state(&db));
        for body in [
            Body::from("{not json"),
            Body::from(vec![b' '; crate::state::MAX_REQUEST_BODY_BYTES + 1]),
        ] {
            let response = router
                .clone()
                .oneshot(
                    HttpRequest::post("/config")
                        .header(header::CONTENT_TYPE, "application/json")
                        .body(body)
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        }
        for request in [
            HttpRequest::post("/warm/warm-0-0/cancel"),
            HttpRequest::post("/cache/scroll-ttl"),
            HttpRequest::delete("/cache/region/r1"),
        ] {
            let response = router
                .clone()
                .oneshot(request.body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        }
    }

    #[tokio::test]
    async fn control_json_body_is_rejected_above_the_memory_budget_cap() {
        let db = NamedTempFile::new().unwrap();
        let response = app(dev_state(&db))
            .oneshot(
                Request::post("/config")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(vec![
                        b' ';
                        crate::state::MAX_REQUEST_BODY_BYTES + 1
                    ]))
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn control_token_protects_mutations_but_not_read_routes() {
        let db = NamedTempFile::new().unwrap();
        let mut state = dev_state(&db);
        state.control_token = Some(Arc::from("correct-token"));
        let router = app(state.clone());

        let health = router
            .clone()
            .oneshot(Request::get("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(
            health.status(),
            StatusCode::OK,
            "read routes do not require the mutation token",
        );

        for token in [None, Some("wrong-token")] {
            let mut request =
                HttpRequest::post("/config").header("content-type", "application/json");
            if let Some(token) = token {
                request = request.header(CONTROL_TOKEN_HEADER, token);
            }
            let response = router
                .clone()
                .oneshot(request.body(Body::from(r#"{"sources":[]}"#)).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        }

        let accepted = router
            .clone()
            .oneshot(
                HttpRequest::post("/config")
                    .header("content-type", "application/json")
                    .header(CONTROL_TOKEN_HEADER, "correct-token")
                    .body(Body::from(r#"{"sources":[]}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(accepted.status(), StatusCode::NO_CONTENT);

        let unprotected_clear = router
            .clone()
            .oneshot(
                HttpRequest::post("/cache/clear-scroll")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unprotected_clear.status(), StatusCode::UNAUTHORIZED);
        let protected_clear = router
            .oneshot(
                HttpRequest::post("/cache/clear-scroll")
                    .header(CONTROL_TOKEN_HEADER, "correct-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(protected_clear.status(), StatusCode::OK);

        let mut missing_state = dev_state(&db);
        missing_state.control_token = None;
        let missing = app(missing_state)
            .oneshot(
                HttpRequest::post("/config")
                    .header("content-type", "application/json")
                    .header(CONTROL_TOKEN_HEADER, "correct-token")
                    .body(Body::from(r#"{"sources":[]}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            missing.status(),
            StatusCode::UNAUTHORIZED,
            "a missing server-side token fails closed",
        );
    }

    #[tokio::test]
    async fn config_caps_source_count_and_controls_geocoding() {
        let db = NamedTempFile::new().unwrap();
        let state = dev_state(&db);
        let router = app(state.clone());
        let sources: Vec<_> = (0..=MAX_CONFIG_SOURCES)
            .map(|index| {
                serde_json::json!({
                    "id": format!("s{index}"),
                    "title": "S",
                    "tileSize": 256,
                    "minzoom": 0,
                    "maxzoom": 1,
                    "attribution": "",
                    "upstream": {
                        "mode": "xyz",
                        "urlTemplate": "http://127.0.0.1/t/{z}/{x}/{y}"
                    }
                })
            })
            .collect();
        let too_many = router
            .clone()
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "sources": sources }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(too_many.status(), StatusCode::BAD_REQUEST);
        assert!(state.sources.read().await.is_empty());

        let disable = router
            .clone()
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"sources":[],"geocodingEnabled":false}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(disable.status(), StatusCode::NO_CONTENT);
        assert!(!state.geocoding_enabled.load(Ordering::Acquire));
        let geocode = router
            .oneshot(
                Request::get("/geocode?lat=1&lon=1")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(geocode.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn config_accepts_style_sources_up_to_the_learned_limit_then_caps() {
        let db = NamedTempFile::new().unwrap();
        let state = dev_state(&db);
        let router = app(state.clone());
        // The shipped catalog carries a light and a dark basemap; both must fit one config push.
        let accepted = router
            .clone()
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "sources": [
                            crate::style::style_source_json("basemap", 1),
                            crate::style::style_source_json("basemap-dark", 1)
                        ] })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(accepted.status(), StatusCode::NO_CONTENT);
        assert_eq!(state.sources.read().await.len(), 2);

        // The learned set admits exactly MAX distinct ids; pin the accept side of the boundary so a
        // guard flipped from > to >= cannot silently shrink capacity below the learn-side bound.
        let at_limit: Vec<_> = (0..crate::style::MAX_LEARNED_STYLE_ENTRIES)
            .map(|index| crate::style::style_source_json(&format!("style{index}"), 1))
            .collect();
        let accepted_at_limit = router
            .clone()
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "sources": at_limit }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(accepted_at_limit.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            state.sources.read().await.len(),
            crate::style::MAX_LEARNED_STYLE_ENTRIES
        );

        let too_many: Vec<_> = (0..=crate::style::MAX_LEARNED_STYLE_ENTRIES)
            .map(|index| crate::style::style_source_json(&format!("style{index}"), 1))
            .collect();
        let rejected = router
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "sources": too_many }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(rejected.status(), StatusCode::BAD_REQUEST);
        // The reason reaches the push client through the 400 body, not only the container log.
        let body = rejected.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(body.as_ref(), b"too_many_style_sources");
        assert_eq!(
            state.sources.read().await.len(),
            crate::style::MAX_LEARNED_STYLE_ENTRIES,
            "a rejected push leaves the previously accepted config in place",
        );
    }

    #[tokio::test]
    async fn warm_route_rejects_more_than_the_source_limit_before_resolution() {
        let db = NamedTempFile::new().unwrap();
        let router = app(dev_state(&db));
        let sources: Vec<String> = (0..=crate::warm::MAX_WARM_SOURCES)
            .map(|index| format!("s{index}"))
            .collect();
        let response = router
            .oneshot(
                Request::post("/warm")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "sources": sources,
                            "bbox": [-1.0, -1.0, 1.0, 1.0],
                            "minzoom": 0,
                            "maxzoom": 0
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn config_rejects_invalid_sources_and_budget_relationships_without_mutating_state() {
        let hits = Arc::new(AtomicUsize::new(0));
        let addr = spawn_stub(hits).await;
        let db = NamedTempFile::new().unwrap();
        let state = dev_state(&db);
        let router = app(state.clone());
        let valid = router
            .clone()
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(config_json(addr)))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(valid.status(), StatusCode::NO_CONTENT);

        let invalid_source = r#"{"sources":[{"id":"s","title":"S","tileSize":256,"minzoom":0,"maxzoom":18,"attribution":"","upstream":{"mode":"xyz","urlTemplate":"file:///tmp/{z}/{x}/{y}"}}}]}"#.to_string();
        let invalid = [
            r#"{"sources":[],"capBytes":0}"#.to_string(),
            r#"{"sources":[],"capBytes":100,"regionsBudgetBytes":101}"#.to_string(),
            r#"{"sources":[],"capBytes":100,"regionsBudgetBytes":90,"positionWarmBudgetBytes":91}"#
                .to_string(),
            r#"{"sources":[],"scrollTtlSecs":-1}"#.to_string(),
            r#"{"sources":[],"publicBase":"https://example.test/plugins/p"}"#.to_string(),
            invalid_source,
        ];
        for body in invalid {
            let response = router
                .clone()
                .oneshot(
                    Request::post("/config")
                        .header("content-type", "application/json")
                        .body(Body::from(body))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        }
        assert_eq!(state.config_pushes.load(Ordering::Relaxed), 1);
        assert!(state.sources.read().await.contains_key("s"));
    }

    // A region delete that fails in SQLite leaves its pins behind, so the failure is counted toward
    // the diagnostics counter as well as logged.
    #[tokio::test]
    async fn a_failed_region_delete_counts_as_a_cache_operation_error() {
        let db = NamedTempFile::new().unwrap();
        let state = dev_state(&db);
        state.cache.set_query_only_for_test();
        let response = app(state.clone())
            .oneshot(
                HttpRequest::delete("/cache/region/r1")
                    .header(CONTROL_TOKEN_HEADER, TEST_CONTROL_TOKEN)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(state.cache.operation_error_events(), 1);
    }

    #[tokio::test]
    async fn a_failed_cap_eviction_does_not_publish_the_candidate_config() {
        let db = NamedTempFile::new().unwrap();
        let state = dev_state(&db);
        let now = crate::state::now_secs();
        state
            .cache
            .put(
                TileKey::new("existing", 0, 0, 0),
                &CachedTile {
                    content_type: "image/png".into(),
                    strong_etag: "\"existing\"".into(),
                    max_age: None,
                    upstream_validator: None,
                    status: 200,
                    fetched_at: now,
                    last_access: now,
                    bytes: 4,
                    blob: Some(Bytes::from_static(&[1, 2, 3, 4])),
                },
                false,
                now,
            )
            .unwrap();
        let original_cap = state.live_cap_bytes.load(Ordering::Relaxed);
        state.cache.set_query_only_for_test();

        let response = app(state.clone())
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"sources":[],"capBytes":1}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(!state.configured.load(Ordering::Relaxed));
        assert_eq!(state.config_pushes.load(Ordering::Relaxed), 0);
        assert_eq!(state.live_cap_bytes.load(Ordering::Relaxed), original_cap);
        assert!(state.sources.read().await.is_empty());
        assert!(state
            .config_generation
            .load(Ordering::Acquire)
            .is_multiple_of(2));
        assert!(
            state
                .cache
                .get(TileKey::new("existing", 0, 0, 0))
                .unwrap()
                .is_some(),
            "the failed eviction transaction leaves the previous cache row intact"
        );
    }

    #[tokio::test]
    async fn disconnected_config_finishes_and_compatible_edits_keep_the_generation() {
        let db = NamedTempFile::new().unwrap();
        let state = dev_state(&db);
        let lock = state.config_update.lock().await;
        let body = || serde_json::from_str(r#"{"sources":[]}"#).unwrap();
        let mut request = Box::pin(config(State(state.clone()), Json(body())));
        tokio::select! {
            biased;
            _ = &mut request => panic!("publication should be blocked"),
            _ = tokio::task::yield_now() => {}
        }
        drop(request);
        drop(lock);
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while state.config_pushes.load(Ordering::Acquire) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let generation = state.config_generation.load(Ordering::Acquire);
        assert_eq!(generation % 2, 0);
        let mut update: ConfigBody = body();
        update.low_data = true;
        let response = config(State(state.clone()), Json(update)).await;
        assert!(response.status().is_success());
        assert!(state.low_data.load(Ordering::Acquire));
        assert_eq!(state.config_generation.load(Ordering::Acquire), generation);
    }

    #[tokio::test]
    async fn a_cap_below_pinned_bytes_is_rejected_and_region_deletion_allows_retry() {
        let db = NamedTempFile::new().unwrap();
        let state = dev_state(&db);
        let now = crate::state::now_secs();
        let key = TileKey::new("existing", 0, 0, 0);
        state
            .cache
            .put(
                key,
                &CachedTile {
                    content_type: "image/png".into(),
                    strong_etag: "\"existing\"".into(),
                    max_age: None,
                    upstream_validator: None,
                    status: 200,
                    fetched_at: now,
                    last_access: now,
                    bytes: 4,
                    blob: Some(Bytes::from_static(&[1, 2, 3, 4])),
                },
                false,
                now,
            )
            .unwrap();
        assert!(state
            .cache
            .pin_for_region(key, i64::MAX, Some("r1"))
            .unwrap());
        let original_cap = state.live_cap_bytes.load(Ordering::Relaxed);
        let router = app(state.clone());

        let rejected = router
            .clone()
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"sources":[],"capBytes":3}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        let (status, body) = body_string(rejected).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(state.config_generation.load(Ordering::Acquire), 0);
        assert!(body.contains("\"error\":\"capBelowPinnedBytes\""));
        assert!(body.contains("\"pinnedBytes\":4"));
        assert!(!state.configured.load(Ordering::Relaxed));
        assert_eq!(state.config_pushes.load(Ordering::Relaxed), 0);
        assert_eq!(state.live_cap_bytes.load(Ordering::Relaxed), original_cap);

        // Recovery routes remain usable even though the first config has not been accepted.
        let stats = router
            .clone()
            .oneshot(Request::get("/cache/stats").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(stats.status(), StatusCode::OK);
        let deleted = router
            .clone()
            .oneshot(
                HttpRequest::delete("/cache/region/r1")
                    .header(CONTROL_TOKEN_HEADER, TEST_CONTROL_TOKEN)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(deleted.status(), StatusCode::NO_CONTENT);

        let accepted = router
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"sources":[],"capBytes":3}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(accepted.status(), StatusCode::NO_CONTENT);
        assert!(state.configured.load(Ordering::Relaxed));
        assert_eq!(state.live_cap_bytes.load(Ordering::Relaxed), 3);
    }

    #[tokio::test]
    async fn config_then_tile_serves_bytes_with_an_etag() {
        let hits = Arc::new(AtomicUsize::new(0));
        let addr = spawn_stub(hits).await;
        let db = NamedTempFile::new().unwrap();
        let router = app(dev_state(&db));

        let cfg = router
            .clone()
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(config_json(addr)))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(cfg.status(), StatusCode::NO_CONTENT);

        let resp = router
            .clone()
            .oneshot(Request::get("/tile/s/1/0/0").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(resp.headers().get(header::ETAG).is_some());
        assert_eq!(
            resp.headers().get(header::CONTENT_TYPE).unwrap(),
            "image/png"
        );

        // Unknown source 404s.
        let unknown = router
            .clone()
            .oneshot(
                Request::get("/tile/nope/0/0/0")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unknown.status(), StatusCode::NOT_FOUND);

        // Out-of-range tile 400s (x 2 at z 1).
        let oob = router
            .oneshot(Request::get("/tile/s/1/2/0").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(oob.status(), StatusCode::BAD_REQUEST);
    }

    // A cached radar frame already 200 seconds into its 300 second window has 100 seconds left. The
    // browser holds whatever lifetime it is told, so it is told only the remaining window and never
    // keeps the frame on the chart past the source's own limit.
    #[tokio::test]
    async fn a_cached_time_dynamic_tile_tells_the_browser_only_its_remaining_window() {
        let db = NamedTempFile::new().unwrap();
        let state = dev_state(&db);
        let source: ChartSource = serde_json::from_value(serde_json::json!({
            "id": "radar", "title": "Radar", "tileSize": 256, "minzoom": 0, "maxzoom": 18,
            "attribution": "", "maxAgeSeconds": 300,
            "upstream": {"mode": "xyz", "urlTemplate": "http://127.0.0.1:1/{z}/{x}/{y}"}
        }))
        .unwrap();
        state.sources.write().await.insert("radar".into(), source);
        let fetched_at = crate::state::now_secs() - 200;
        state
            .cache
            .put(
                TileKey::new("radar", 1, 0, 0),
                &CachedTile {
                    content_type: "image/png".into(),
                    strong_etag: "\"frame\"".into(),
                    max_age: None,
                    upstream_validator: None,
                    status: 200,
                    fetched_at,
                    last_access: fetched_at,
                    bytes: 3,
                    blob: Some(Bytes::from_static(&[1, 2, 3])),
                },
                false,
                fetched_at,
            )
            .unwrap();

        let response = app(state)
            .oneshot(
                Request::get("/tile/radar/1/0/0")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let cache_control = response.headers()[header::CACHE_CONTROL].to_str().unwrap();
        assert!(
            matches!(cache_control, "public, max-age=100" | "public, max-age=99"),
            "{cache_control}"
        );
    }

    #[tokio::test]
    async fn a_removed_source_stops_resolving() {
        let hits = Arc::new(AtomicUsize::new(0));
        let addr = spawn_stub(hits).await;
        let db = NamedTempFile::new().unwrap();
        let router = app(dev_state(&db));
        router
            .clone()
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(config_json(addr)))
                    .unwrap(),
            )
            .await
            .unwrap();
        // Re-push an empty allowlist.
        router
            .clone()
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"sources":[]}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        let resp = router
            .oneshot(Request::get("/tile/s/1/0/0").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn warm_route_rejects_too_many_tiles_with_400() {
        let hits = Arc::new(AtomicUsize::new(0));
        let addr = spawn_stub(hits).await;
        let db = NamedTempFile::new().unwrap();
        let router = app(dev_state(&db));
        router
            .clone()
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(config_json(addr)))
                    .unwrap(),
            )
            .await
            .unwrap();
        // Global bbox at maxzoom 12 projects far past the 2_000_000 tile hard cap, triggering TooMany.
        let warm = router.oneshot(
            Request::post("/warm").header("content-type", "application/json")
                .body(Body::from(r#"{"sources":["s"],"bbox":[-180.0,-85.0,180.0,85.0],"minzoom":0,"maxzoom":12}"#)).unwrap()
        ).await.unwrap();
        assert_eq!(warm.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn warm_route_rejects_bad_bbox_and_bad_zoom_with_400() {
        let hits = Arc::new(AtomicUsize::new(0));
        let addr = spawn_stub(hits).await;
        let db = NamedTempFile::new().unwrap();
        let router = app(dev_state(&db));
        router
            .clone()
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(config_json(addr)))
                    .unwrap(),
            )
            .await
            .unwrap();
        // Equal west and east has zero area and triggers BadBbox. West greater than east is a valid
        // antimeridian-crossing box.
        let bad_bbox = router
            .clone()
            .oneshot(
                Request::post("/warm")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"sources":["s"],"bbox":[10.0,-1.0,10.0,1.0],"minzoom":0,"maxzoom":0}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_bbox.status(), StatusCode::BAD_REQUEST);
        // minzoom > maxzoom triggers BadZoom.
        let bad_zoom = router
            .oneshot(
                Request::post("/warm")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"sources":["s"],"bbox":[-1.0,-1.0,1.0,1.0],"minzoom":5,"maxzoom":2}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_zoom.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn cache_stats_reports_counters() {
        let db = NamedTempFile::new().unwrap();
        let resp = app(dev_state(&db))
            .oneshot(Request::get("/cache/stats").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let (status, body) = body_string(resp).await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.contains("\"rows\":0"));
        assert!(body.contains("\"diagnostics\""));
        assert!(body.contains("\"availableBytes\""));
    }

    #[tokio::test]
    async fn all_region_bytes_route_returns_one_batched_map() {
        let db = NamedTempFile::new().unwrap();
        let resp = app(dev_state(&db))
            .oneshot(Request::get("/cache/regions").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let (status, body) = body_string(resp).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, r#"{"details":{},"regions":{}}"#);
    }

    #[tokio::test]
    async fn region_and_warm_status_routes_reject_malformed_identifiers() {
        let db = NamedTempFile::new().unwrap();
        let router = app(dev_state(&db));
        for uri in [
            "/cache/region/bad%20region",
            "/warm/region/bad%20region",
            "/warm/not-a-generated-job-id",
        ] {
            let response = router
                .clone()
                .oneshot(Request::get(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{uri}");
        }
        let cancel = router
            .clone()
            .oneshot(
                Request::post("/warm/not-a-generated-job-id/cancel")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(cancel.status(), StatusCode::BAD_REQUEST);

        let unknown_but_well_formed = router
            .oneshot(
                Request::get("/warm/warm-00000000000000000000000000000000-1")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unknown_but_well_formed.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn warm_route_starts_a_job_and_reports_status() {
        let hits = Arc::new(AtomicUsize::new(0));
        let addr = spawn_stub(hits).await;
        let db = NamedTempFile::new().unwrap();
        let router = app(dev_state(&db));
        router
            .clone()
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(config_json(addr)))
                    .unwrap(),
            )
            .await
            .unwrap();

        let warm = router
            .clone()
            .oneshot(
                Request::post("/warm")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"sources":["s"],"bbox":[-1.0,-1.0,1.0,1.0],"minzoom":0,"maxzoom":1}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        let (status, body) = body_string(warm).await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.contains("\"jobId\""));
        let job_id = body
            .split("\"jobId\":\"")
            .nth(1)
            .unwrap()
            .split('"')
            .next()
            .unwrap()
            .to_string();

        let status_resp = router
            .clone()
            .oneshot(
                Request::get(format!("/warm/{job_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let (status_code, status_body) = body_string(status_resp).await;
        assert_eq!(status_code, StatusCode::OK);
        assert!(
            status_body.contains("\"total\""),
            "status snapshot contains total field"
        );
        assert!(
            status_body.contains("\"state\""),
            "status snapshot contains state field"
        );

        let cancel = router
            .clone()
            .oneshot(
                Request::post(format!("/warm/{job_id}/cancel"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(cancel.status(), StatusCode::NO_CONTENT);

        let unknown = router
            .clone()
            .oneshot(
                Request::get("/warm/warm-00000000000000000000000000000000-1")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unknown.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn warm_route_returns_429_when_job_cap_is_reached() {
        use axum::routing::get as aget;
        // Slow stub keeps jobs in Running state long enough to fill the cap.
        let slow = Router::new().route(
            "/slow/{z}/{x}/{y}",
            aget(|| async {
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                ([(header::CONTENT_TYPE, "image/png")], vec![1u8])
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, slow).await.unwrap();
        });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;

        let db = NamedTempFile::new().unwrap();
        let slow_cfg = format!(
            r#"{{"sources":[{{"id":"s","title":"S","tileSize":256,"minzoom":0,"maxzoom":4,"attribution":"",
                "upstream":{{"mode":"xyz","urlTemplate":"http://{addr}/slow/{{z}}/{{x}}/{{y}}"}}}}],"publicBase":"/p"}}"#
        );
        let router = app(dev_state(&db));
        router
            .clone()
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(slow_cfg))
                    .unwrap(),
            )
            .await
            .unwrap();

        // Fill all MAX_ACTIVE_WARM_JOBS slots with large-bbox jobs that won't finish quickly.
        for _ in 0..crate::warm::MAX_ACTIVE_WARM_JOBS {
            let r = router.clone().oneshot(
                Request::post("/warm").header("content-type","application/json")
                    .body(Body::from(r#"{"sources":["s"],"bbox":[-180.0,-85.0,180.0,85.0],"minzoom":0,"maxzoom":4}"#)).unwrap()
            ).await.unwrap();
            assert_eq!(r.status(), StatusCode::OK);
        }

        // The next start must return 429.
        let extra = router
            .clone()
            .oneshot(
                Request::post("/warm")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"sources":["s"],"bbox":[-1.0,-1.0,1.0,1.0],"minzoom":0,"maxzoom":0}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(extra.status(), StatusCode::TOO_MANY_REQUESTS);
    }

    #[tokio::test]
    async fn warm_route_rejects_an_unknown_source_with_404() {
        let hits = Arc::new(AtomicUsize::new(0));
        let addr = spawn_stub(hits).await;
        let db = NamedTempFile::new().unwrap();
        let router = app(dev_state(&db));
        router
            .clone()
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(config_json(addr)))
                    .unwrap(),
            )
            .await
            .unwrap();
        let warm = router.oneshot(
            Request::post("/warm").header("content-type", "application/json")
                .body(Body::from(r#"{"sources":["nope"],"bbox":[-1.0,-1.0,1.0,1.0],"minzoom":0,"maxzoom":0}"#)).unwrap()
        ).await.unwrap();
        assert_eq!(warm.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn cache_stats_reports_cap_and_per_source_average() {
        let hits = Arc::new(AtomicUsize::new(0));
        let addr = spawn_stub(hits).await;
        let db = NamedTempFile::new().unwrap();
        let router = app(dev_state(&db));
        router
            .clone()
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(config_json(addr)))
                    .unwrap(),
            )
            .await
            .unwrap();
        // Warm one tile through the live path so a real 200 row exists.
        router
            .clone()
            .oneshot(Request::get("/tile/s/1/0/0").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let resp = router
            .oneshot(Request::get("/cache/stats").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let (status, body) = body_string(resp).await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.contains("\"cap\":"), "stats reports the byte cap");
        assert!(
            body.contains("\"perSourceAvgBytes\""),
            "stats reports the per-source average"
        );
        assert!(body.contains("\"s\":"), "the warmed source has an average");
    }

    #[tokio::test]
    async fn cache_stats_reports_by_source() {
        let hits = Arc::new(AtomicUsize::new(0));
        let addr = spawn_stub(hits).await;
        let db = NamedTempFile::new().unwrap();
        let router = app(dev_state(&db));
        router
            .clone()
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(config_json(addr)))
                    .unwrap(),
            )
            .await
            .unwrap();
        router
            .clone()
            .oneshot(Request::get("/tile/s/1/0/0").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let resp = router
            .oneshot(Request::get("/cache/stats").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let (status, body) = body_string(resp).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            body.contains("\"bySource\""),
            "stats reports the per-source totals array"
        );
        assert!(
            body.contains("\"source\":\"s\""),
            "the warmed source appears in the per-source totals"
        );
    }

    #[tokio::test]
    async fn cache_stats_reports_upstream_health() {
        let db = NamedTempFile::new().unwrap();
        let state = dev_state(&db);
        // Record a timeout so the source has a live entry: streak 1 at the 20s default base is a 40s timeout.
        state
            .upstream_health
            .record_timeout("depth-noaa", crate::state::now_secs());
        let resp = app(state.clone())
            .oneshot(Request::get("/cache/stats").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let (status, body) = body_string(resp).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            body.contains("\"upstream\""),
            "stats reports the upstream health map"
        );
        assert!(
            body.contains("\"depth-noaa\""),
            "the slow source appears under upstream"
        );
        assert!(body.contains("\"slow\":true"));
        assert!(
            body.contains("\"timeoutSecs\":40"),
            "the escalated timeout is reported in seconds"
        );
    }

    #[tokio::test]
    async fn config_sets_the_live_scroll_ttl() {
        let hits = Arc::new(AtomicUsize::new(0));
        let addr = spawn_stub(hits).await;
        let db = NamedTempFile::new().unwrap();
        let state = dev_state(&db);
        let router = app(state.clone());
        let cfg = format!(
            r#"{{"sources":[{{"id":"s","title":"S","tileSize":256,"minzoom":0,"maxzoom":18,"attribution":"",
                "upstream":{{"mode":"xyz","urlTemplate":"http://{addr}/img/{{z}}/{{x}}/{{y}}"}}}}],"publicBase":"/p","scrollTtlSecs":86400}}"#
        );
        let resp = router
            .oneshot(
                Request::post("/config")
                    .header("content-type", "application/json")
                    .body(Body::from(cfg))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            state.live_scroll_ttl_secs.load(Ordering::Relaxed),
            86_400,
            "the pushed TTL reaches the live field"
        );
    }

    #[tokio::test]
    async fn scroll_ttl_route_sets_the_live_ttl_and_sweep_uses_it() {
        let db = NamedTempFile::new().unwrap();
        let state = dev_state(&db);
        state
            .cache
            .put(
                crate::cache::TileKey::new("s", 0, 0, 0),
                &crate::cache::CachedTile {
                    content_type: "image/png".into(),
                    strong_etag: "e".into(),
                    max_age: None,
                    upstream_validator: None,
                    status: 200,
                    fetched_at: 0,
                    last_access: 0,
                    bytes: 10,
                    blob: Some(bytes::Bytes::from(vec![0u8; 10])),
                },
                false,
                0,
            )
            .unwrap();
        let router = app(state.clone());
        let set = router
            .clone()
            .oneshot(
                Request::post("/cache/scroll-ttl")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"ttlSecs":1}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(set.status(), StatusCode::NO_CONTENT);
        assert_eq!(state.live_scroll_ttl_secs.load(Ordering::Relaxed), 1);
        let (freed, rows) = state
            .cache
            .sweep_aged_unpinned(
                state.live_scroll_ttl_secs.load(Ordering::Relaxed),
                1_000_000,
            )
            .unwrap();
        assert_eq!((freed, rows), (10, 1));
    }

    #[tokio::test]
    async fn clear_scroll_route_reports_freed_and_keeps_pinned() {
        let db = NamedTempFile::new().unwrap();
        let state = dev_state(&db);
        state
            .cache
            .put(
                crate::cache::TileKey::new("s", 0, 0, 0),
                &crate::cache::CachedTile {
                    content_type: "image/png".into(),
                    strong_etag: "e".into(),
                    max_age: None,
                    upstream_validator: None,
                    status: 200,
                    fetched_at: 0,
                    last_access: 0,
                    bytes: 25,
                    blob: Some(bytes::Bytes::from(vec![0u8; 25])),
                },
                false,
                0,
            )
            .unwrap();
        let router = app(state.clone());
        let resp = router
            .oneshot(
                Request::post("/cache/clear-scroll")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let (status, body) = body_string(resp).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            body.contains("\"freedBytes\":25"),
            "reports the freed bytes"
        );
        assert!(body.contains("\"freedRows\":1"), "reports the freed rows");
    }
}
