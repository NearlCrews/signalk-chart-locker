//! The tilecache binary entrypoint: a `healthcheck` subcommand for the container HEALTHCHECK,
//! env-driven port, DB path, and cap, and a graceful SIGTERM and SIGINT shutdown. The cache DB lives on the mounted volume the plugin configures.

use chart_locker_tilecache::cache::TileCache;
use chart_locker_tilecache::routes::app;
use chart_locker_tilecache::state::{AppState, Knobs};
use std::path::Path;
use std::sync::Arc;

fn main() {
    if std::env::args().nth(1).as_deref() == Some("healthcheck") {
        std::process::exit(healthcheck());
    }

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("create runtime");
    runtime.block_on(run());
    // Dropping a runtime normally waits indefinitely for blocking SQLite workers.
    runtime.shutdown_timeout(std::time::Duration::from_secs(1));
}

async fn run() {
    let port = tilecache_port();
    let db = std::env::var("TILECACHE_DB").unwrap_or_else(|_| "/data/tilecache.sqlite".to_string());
    let cap = env_parsed("TILECACHE_CAP_BYTES", 2_147_483_648i64);
    let cap = if cap > 0 {
        cap
    } else {
        eprintln!("event=invalid_environment key=TILECACHE_CAP_BYTES using_default=true");
        2_147_483_648
    };
    let scroll_ttl_secs = env_parsed("TILECACHE_SCROLL_TTL_SECS", 0i64);
    let scroll_ttl_secs = if (0..=365 * 86_400).contains(&scroll_ttl_secs) {
        scroll_ttl_secs
    } else {
        eprintln!("event=invalid_environment key=TILECACHE_SCROLL_TTL_SECS using_default=true");
        0
    };
    // Production never sets this; it exists for a same-host dev or test against a private upstream.
    let allow_private = std::env::var("TILECACHE_ALLOW_PRIVATE").as_deref() == Ok("1");

    if let Some(parent) = Path::new(&db).parent() {
        // Migrate the legacy cache dir BEFORE creating the current one: create_dir_all would otherwise
        // create the current dir first, the migration would skip, and the warmed legacy cache would be
        // orphaned and the cache would start cold.
        chart_locker_tilecache::cache::migrate_legacy_cache_dir(parent);
        if let Err(e) = std::fs::create_dir_all(parent) {
            eprintln!(
                "event=cache_directory_create_failed path={} error={e}",
                parent.display()
            );
        }
    }
    let cache = Arc::new(open_or_recreate(Path::new(&db)));
    // The first authenticated config enforces the current cap before any source is served.
    let knobs = Knobs {
        cap_bytes: cap,
        scroll_ttl_secs,
        allow_private_egress: allow_private,
        ..Default::default()
    };
    let state = AppState::new(cache, knobs);

    tokio::spawn(chart_locker_tilecache::sweep::run_sweeper(state.clone()));

    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port))
        .await
        .expect("bind the tilecache port");
    let shutdown_state = state.clone();
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let server = axum::serve(listener, app(state.clone())).with_graceful_shutdown(async move {
        let _ = rx.await;
    });
    let serving = std::future::IntoFuture::into_future(server);
    tokio::pin!(serving);
    tokio::select! {
        result=&mut serving=>{result.expect("serve");return;},
        _=shutdown_signal()=>{}
    }
    let _ = tx.send(());
    let grace = std::time::Duration::from_secs(8);
    if tokio::time::timeout(grace, async {
        chart_locker_tilecache::warm::cancel_all_warms(&shutdown_state).await;
        tokio::join!(
            async {
                let _ = serving.await;
            },
            chart_locker_tilecache::warm::wait_for_warms(&state, grace),
            chart_locker_tilecache::fetcher::wait_for_fills(&state, grace)
        );
    })
    .await
    .is_err()
    {
        eprintln!("event=shutdown_drain_timeout");
    }
}

/// Preserve corrupt files alongside the replacement for manual recovery.
fn open_or_recreate(path: &Path) -> TileCache {
    match TileCache::open(path) {
        Ok(c) => c,
        Err(e) => {
            let corrupt = matches!(
                &e,
                rusqlite::Error::SqliteFailure(sqlite, _)
                    if matches!(
                        sqlite.code,
                        rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase
                    )
            );
            if !corrupt {
                panic!(
                    "open tile cache database without deleting it after a non-corruption error: {e}"
                );
            }
            eprintln!(
                "event=cache_database_recreating path={} error={e}",
                path.display()
            );
            let backup = path.with_extension(format!("corrupt-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&backup).expect("create quarantine directory");
            for suffix in ["-wal", "-shm", ""] {
                let mut file = path.as_os_str().to_owned();
                file.push(suffix);
                let file = Path::new(&file);
                if file.try_exists().expect("inspect quarantine candidate") {
                    std::fs::rename(file, backup.join(file.file_name().unwrap()))
                        .expect("quarantine corrupt cache");
                }
            }
            eprintln!("event=cache_quarantined directory={}", backup.display());
            let cache = TileCache::open(path)
                .expect("recreate the tile cache DB after preserving the corrupt one");
            eprintln!("event=cache_database_recreated path={}", path.display());
            cache
        }
    }
}

/// Parse an env var into T, falling back to `default` when the var is unset or does not parse.
fn env_parsed<T: std::str::FromStr>(key: &str, default: T) -> T {
    std::env::var(key)
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(default)
}

fn tilecache_port() -> u16 {
    env_parsed("TILECACHE_PORT", 8080)
}

/// Connect to the local port; exit 0 if the service is listening, else 1. Used by the container
/// HEALTHCHECK on a distroless image that has no shell.
fn healthcheck() -> i32 {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::time::Duration;
    let addr = format!("127.0.0.1:{}", tilecache_port());
    match addr.parse() {
        Ok(sa) => {
            let Ok(mut stream) = TcpStream::connect_timeout(&sa, Duration::from_secs(3)) else {
                return 1;
            };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
            if stream
                .write_all(b"GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                .is_err()
            {
                return 1;
            }
            let mut response = Vec::with_capacity(128);
            let mut chunk = [0u8; 64];
            while response.len() < 1024 {
                match stream.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(count) => {
                        response.extend_from_slice(&chunk[..count]);
                        if response.windows(2).any(|window| window == b"\r\n") {
                            break;
                        }
                    }
                }
            }
            if String::from_utf8_lossy(&response).starts_with("HTTP/1.1 200") {
                0
            } else {
                1
            }
        }
        Err(_) => 1,
    }
}

async fn shutdown_signal() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = signal(SignalKind::terminate()).expect("install SIGTERM handler");
    let mut int = signal(SignalKind::interrupt()).expect("install SIGINT handler");
    tokio::select! {
        _ = term.recv() => {},
        _ = int.recv() => {},
    }
}

#[test]
fn quarantine_preserves_the_original_bytes_before_reopening() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("tilecache.sqlite");
    let bytes = [9u8; 8192];
    std::fs::write(&db, bytes).unwrap();
    let cache = open_or_recreate(&db);
    assert!(cache.integrity().unwrap());
    let backup = std::fs::read_dir(dir.path())
        .unwrap()
        .flatten()
        .find(|file| {
            file.file_name()
                .to_string_lossy()
                .starts_with("tilecache.corrupt-")
        })
        .unwrap();
    assert_eq!(
        std::fs::read(backup.path().join("tilecache.sqlite")).unwrap(),
        bytes
    );
}
