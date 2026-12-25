//! Portable, length-delimited region archives on the cache volume. No client paths or SQL.
//! The checksum detects interrupted copies. Import only from trusted operators.
use crate::{
    cache::{CachedTile, TileKey, WarmRow, STAGING_REGION_PREFIX},
    source::{ChartSource, UpstreamTemplate},
    state::{now_secs, AppState},
    style,
    warm::asset_owner,
};
use axum::{extract::State, http::StatusCode, Json};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::File,
    io::{BufReader, BufWriter, Read, Seek, Write},
    sync::atomic::Ordering,
};
use uuid::Uuid;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
type Reply = std::result::Result<Json<Value>, StatusCode>;
const MAGIC: &[u8] = b"ChartLocker1";
const HEADER_LIMIT: usize = 64 * 1024;
const STYLE_LIMIT: usize = 2 * 1024 * 1024;

#[derive(Deserialize)]
pub(crate) struct Import {
    archive: String,
    id: String,
}
#[derive(Serialize, Deserialize)]
struct Header {
    region: Value,
    signatures: HashMap<String, String>,
}
#[derive(Serialize, Deserialize)]
struct Entry {
    source: String,
    z: u32,
    x: u32,
    y: u32,
    content_type: String,
    status: i64,
    fetched: i64,
    asset: bool,
}

fn key(value: &str) -> Result<Uuid> {
    let id = Uuid::parse_str(value)?;
    if id.to_string() != value {
        return Err("invalid identifier".into());
    }
    Ok(id)
}
fn write_frame(writer: &mut impl Write, data: &[u8]) -> Result<()> {
    writer.write_all(&u32::try_from(data.len())?.to_be_bytes())?;
    writer.write_all(data)?;
    Ok(())
}
fn frame(reader: &mut impl Read, limit: usize) -> Result<Vec<u8>> {
    let mut len = [0; 4];
    reader.read_exact(&mut len)?;
    let n = u32::from_be_bytes(len) as usize;
    if n > limit {
        return Err("oversized record".into());
    }
    let mut data = vec![0; n];
    reader.read_exact(&mut data)?;
    Ok(data)
}
fn checksum(file: &mut File, n: u64) -> Result<Vec<u8>> {
    file.rewind()?;
    let mut hash = Sha256::new();
    let mut buf = [0; 65536];
    let mut body = file.take(n);
    while body.limit() > 0 {
        let count = body.read(&mut buf)?;
        if count == 0 {
            return Err("short archive".into());
        }
        hash.update(&buf[..count]);
    }
    Ok(hash.finalize().to_vec())
}
fn sources(
    region: &Value,
    catalog: &HashMap<String, ChartSource>,
) -> Result<HashMap<String, String>> {
    let ids = region["sourceIds"].as_array().ok_or("missing sources")?;
    if ids.is_empty() || ids.len() > 64 {
        return Err("bad source count".into());
    }
    let mut map = HashMap::new();
    for value in ids {
        let id = value.as_str().ok_or("invalid source")?;
        let src = catalog
            .get(id)
            .filter(|s| s.max_age_seconds.is_none())
            .ok_or("source unavailable")?;
        if map.contains_key(id) {
            return Err("duplicate source".into());
        }
        map.insert(
            id.to_owned(),
            style::style_source_signature(src).ok_or("invalid source")?,
        );
    }
    Ok(map)
}

fn pack(st: &AppState, region: Value, catalog: &HashMap<String, ChartSource>) -> Result<Value> {
    let id = region["id"].as_str().ok_or("missing id")?.to_owned();
    if !crate::warm::valid_region_id(&id) {
        return Err("invalid region".into());
    }
    let signatures = sources(&region, catalog)?;
    let header = Header { region, signatures };
    let needed = st
        .cache
        .region_bytes(&id)?
        .saturating_add(st.cache.region_bytes(&asset_owner(Some(&id)))?);
    if !crate::cache::has_headroom(
        st.cache.available_bytes()?,
        0,
        needed.max(0) as u64 + HEADER_LIMIT as u64,
    ) {
        return Err("disk pressure".into());
    }
    let mut conn = st.cache.reader()?;
    let tx = conn.transaction()?;
    let archive = Uuid::new_v4().to_string();
    let path = st.cache.db_path.with_file_name(format!("{archive}.clr"));
    let tmp = path.with_extension("partial");
    let mut file = File::options()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&tmp)?;
    let result = (|| -> Result<Value> {
        let mut out = BufWriter::new(&mut file);
        out.write_all(MAGIC)?;
        write_frame(&mut out, &serde_json::to_vec(&header)?)?;
        for value in header.region["sourceIds"].as_array().unwrap() {
            let source = value.as_str().unwrap();
            if matches!(catalog[source].upstream, UpstreamTemplate::Style { .. }) {
                let data: Vec<u8> = tx.query_row(
                    "SELECT state_json FROM learned_styles WHERE source=?1 AND source_signature=?2",
                    rusqlite::params![source, header.signatures[source]],
                    |r| r.get(0),
                )?;
                write_frame(&mut out, &data)?;
            }
        }
        let mut stmt=tx.prepare("SELECT t.source,t.z,t.x,t.y,t.content_type,t.status,t.fetched_at,r.region_id,t.blob FROM region_tiles r JOIN tiles t USING(source,z,x,y) WHERE r.region_id IN (?1,?2)")?;
        let mut rows = stmt.query([&id, &asset_owner(Some(&id))])?;
        let mut count = 0;
        while let Some(row) = rows.next()? {
            let e = Entry {
                source: row.get(0)?,
                z: row.get(1)?,
                x: row.get(2)?,
                y: row.get(3)?,
                content_type: row.get(4)?,
                status: row.get(5)?,
                fetched: row.get(6)?,
                asset: row.get::<_, String>(7)? != id,
            };
            let data: Option<Vec<u8>> = row.get(8)?;
            let blob = data.as_deref().unwrap_or_default();
            if !crate::cache::has_headroom(
                st.cache.available_bytes()?,
                0,
                blob.len() as u64 + HEADER_LIMIT as u64,
            ) {
                return Err("disk pressure".into());
            }
            write_frame(&mut out, &serde_json::to_vec(&e)?)?;
            write_frame(&mut out, blob)?;
            count += 1;
        }
        if count == 0 {
            return Err("region empty".into());
        }
        write_frame(&mut out, &[])?;
        out.flush()?;
        drop(out);
        let size = file.stream_position()?;
        let digest = checksum(&mut file, size)?;
        file.write_all(&digest)?;
        file.sync_all()?;
        std::fs::rename(&tmp, &path)?;
        Ok(json!({"archive":archive,"entries":count}))
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

fn unpack(st: &AppState, req: Import, catalog: &HashMap<String, ChartSource>) -> Result<Value> {
    let archive = key(&req.archive)?;
    let id = key(&req.id)?.to_string();
    let path = st.cache.db_path.with_file_name(format!("{archive}.clr"));
    if !path.symlink_metadata()?.is_file() {
        return Err("not a regular file".into());
    }
    let mut file = File::open(path)?;
    let n = file
        .metadata()?
        .len()
        .checked_sub(32)
        .ok_or("short archive")?;
    let digest = checksum(&mut file, n)?;
    let mut expected = [0; 32];
    file.read_exact(&mut expected)?;
    if digest != expected {
        return Err("checksum mismatch".into());
    }
    file.rewind()?;
    let mut reader = BufReader::new(file.take(n));
    let mut magic = [0; 12];
    reader.read_exact(&mut magic)?;
    if magic != MAGIC {
        return Err("wrong version".into());
    }
    let header: Header = serde_json::from_slice(&frame(&mut reader, HEADER_LIMIT)?)?;
    if sources(&header.region, catalog)? != header.signatures {
        return Err("catalog mismatch".into());
    }
    let existing = st.style_state.blocking_read().clone();
    let mut styles = Vec::new();
    let mut prefixes = Vec::new();
    for v in header.region["sourceIds"].as_array().unwrap() {
        let source = v.as_str().unwrap();
        if matches!(catalog[source].upstream, UpstreamTemplate::Style { .. }) {
            let data = frame(&mut reader, STYLE_LIMIT)?;
            let generation =
                style::check_archive_style(&data, &catalog[source], st.knobs.allow_private_egress)
                    .ok_or("invalid style")?;
            let local_generation = if let Some(local) = existing.get(source) {
                let encoded: Value = serde_json::from_slice(&data)?;
                if encoded["document"] != *local.document {
                    return Err("local style differs".into());
                }
                local.generation
            } else {
                styles.push((source, data));
                generation
            };
            prefixes.push((
                format!("style:{generation}:{source}:"),
                format!("style:{local_generation}:{source}:"),
            ));
        }
    }
    let cache = &st.cache;
    let cap = st.live_cap_bytes.load(Ordering::Relaxed);
    let pos = st.live_position_warm_budget.load(Ordering::Relaxed);
    let budget = st.live_regions_budget.load(Ordering::Relaxed) - pos;
    let staging = format!("{STAGING_REGION_PREFIX}import-{id}");
    let assets = format!("{staging}-assets");
    let now = now_secs();
    let result = (|| -> Result<Value> {
        let mut count = 0;
        loop {
            let metadata = frame(&mut reader, HEADER_LIMIT)?;
            if metadata.is_empty() {
                break;
            }
            let mut e: Entry = serde_json::from_slice(&metadata)?;
            let data = frame(&mut reader, st.knobs.max_blob_bytes)?;
            let replacement = prefixes.iter().find_map(|(from, to)| {
                e.source
                    .strip_prefix(from)
                    .map(|suffix| format!("{to}{suffix}"))
            });
            let is_style = replacement.is_some();
            if let Some(local_key) = replacement {
                e.source = local_key;
            }
            if (!is_style && !header.signatures.contains_key(&e.source))
                || e.source.len() > 1024
                || e.fetched < 0
                || e.fetched > now + 300
                || e.z > 24
                || e.content_type.len() > 256
                || e.content_type.chars().any(char::is_control)
                || (e.asset && !is_style)
                || (!e.asset && (e.x >= 1 << e.z || e.y >= 1 << e.z))
            {
                return Err("invalid tile".into());
            }
            let tile = match e.status {
                200 if !data.is_empty()
                    && (crate::fetcher::acceptable_content_type(&e.content_type)
                        || (e.asset
                            && e.source.ends_with(":sprite")
                            && style::valid_style_asset(
                                style::StyleAssetKind::SpriteJson,
                                &e.content_type,
                                &data,
                            ))) =>
                {
                    CachedTile {
                        content_type: e.content_type,
                        strong_etag: crate::fetcher::strong_etag(&data),
                        max_age: None,
                        upstream_validator: None,
                        status: 200,
                        fetched_at: e.fetched,
                        last_access: now,
                        bytes: data.len() as i64,
                        blob: Some(data.into()),
                    }
                }
                204 | 404 if data.is_empty() => CachedTile::negative(e.status, e.fetched),
                _ => return Err("invalid payload".into()),
            };
            let key = TileKey::new(&e.source, e.z, e.x, e.y);
            let owner = if e.asset { &assets } else { &staging };
            let tile = cache
                .get(key)?
                .filter(|t| t.status == 200 && t.blob.as_ref().is_some_and(|b| !b.is_empty()))
                .unwrap_or(tile);
            let row = WarmRow {
                source: e.source,
                z: e.z,
                x: e.x,
                y: e.y,
                tile,
            };
            if cache
                .put_many_pinned(&[row], budget, cap, Some(owner), now)?
                .capped
            {
                return Err("budget exceeded".into());
            }
            count += 1;
        }
        if count == 0 || reader.read(&mut [0])? != 0 {
            return Err("incomplete archive".into());
        }
        for (source, data) in styles {
            cache.store_learned_style(source, &header.signatures[source], &data, now)?;
        }
        if !cache.promote_staged_regions(
            &[
                (staging.clone(), id.clone()),
                (assets.clone(), asset_owner(Some(&id))),
            ],
            budget,
            pos,
            cap,
        )? {
            return Err("budget exceeded".into());
        }
        Ok(json!({"region":header.region,"bytes":cache.region_bytes(&id)?}))
    })();
    if result.is_err() {
        cache.delete_region(&staging)?;
        cache.delete_region(&assets)?;
    }
    result
}

pub(crate) async fn export(State(st): State<AppState>, Json(region): Json<Value>) -> Reply {
    let permit = st
        .archive_lock
        .clone()
        .try_lock_owned()
        .map_err(|_| StatusCode::CONFLICT)?;
    let catalog = st.sources.read().await.clone();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        pack(&st, region, &catalog)
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    .map(Json)
    .map_err(|_| StatusCode::UNPROCESSABLE_ENTITY)
}

pub(crate) async fn import(State(st): State<AppState>, Json(req): Json<Import>) -> Reply {
    let permit = st
        .archive_lock
        .clone()
        .try_lock_owned()
        .map_err(|_| StatusCode::CONFLICT)?;
    tokio::spawn(async move {
        let _permit = permit;
        let _guard = st.config_update.lock().await;
        let catalog = st.sources.read().await.clone();
        let worker = st.clone();
        let response = tokio::task::spawn_blocking(move || unpack(&worker, req, &catalog))
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .map_err(|_| StatusCode::UNPROCESSABLE_ENTITY)?;
        style::rehydrate_style_state(&st, st.config_generation.load(Ordering::Acquire)).await;
        Ok(Json(response))
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
}
