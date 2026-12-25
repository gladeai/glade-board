use super::jsonl::file_identity;
use super::types::system_time_to_ms;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

/// Watermark for incremental SQLite store scanning across `list` and `watch`.
/// Tracks both main DB and `-wal` sidecar metadata plus `max_updated_at` so
/// unchanged DBs require zero queries and changed DBs fetch only updated rows.
///
/// Note: SQLite's `PRAGMA data_version` is per-connection and always starts at
/// `1` on a newly opened connection, so `data_version` is retained only for
/// cursor wire compatibility and must never be used to short-circuit queries
/// across fresh read-only connections.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SqliteWatermark {
    pub db_path: String,
    pub file_identity: String,
    pub mtime_ms: i64,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wal_mtime_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wal_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_version: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_updated_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DbFileProbe {
    pub db_path: String,
    pub file_identity: String,
    pub mtime_ms: i64,
    pub size: u64,
    pub wal_mtime_ms: Option<i64>,
    pub wal_size: Option<u64>,
}

fn wal_path(db_path: &Path) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push("-wal");
    PathBuf::from(os)
}

pub fn probe_db_files(db_path: &Path) -> Option<DbFileProbe> {
    let meta = fs::metadata(db_path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime_ms = meta.modified().map(system_time_to_ms).unwrap_or(0);
    let size = meta.len();
    let ident = file_identity(db_path, &meta);

    let (wal_mtime_ms, wal_size) = match fs::metadata(wal_path(db_path)) {
        Ok(wm) if wm.is_file() => (
            Some(wm.modified().map(system_time_to_ms).unwrap_or(0)),
            Some(wm.len()),
        ),
        _ => (None, None),
    };

    Some(DbFileProbe {
        db_path: db_path.to_string_lossy().to_string(),
        file_identity: ident,
        mtime_ms,
        size,
        wal_mtime_ms,
        wal_size,
    })
}

impl SqliteWatermark {
    pub fn from_probe(
        probe: &DbFileProbe,
        data_version: Option<i64>,
        max_updated_at: Option<String>,
    ) -> Self {
        Self {
            db_path: probe.db_path.clone(),
            file_identity: probe.file_identity.clone(),
            mtime_ms: probe.mtime_ms,
            size: probe.size,
            wal_mtime_ms: probe.wal_mtime_ms,
            wal_size: probe.wal_size,
            data_version,
            max_updated_at,
        }
    }

    pub fn matches_probe(&self, probe: &DbFileProbe) -> bool {
        self.db_path == probe.db_path
            && self.file_identity == probe.file_identity
            && self.mtime_ms == probe.mtime_ms
            && self.size == probe.size
            && self.wal_mtime_ms == probe.wal_mtime_ms
            && self.wal_size == probe.wal_size
    }

    pub fn same_db_file(&self, probe: &DbFileProbe) -> bool {
        self.db_path == probe.db_path && self.file_identity == probe.file_identity
    }
}

pub fn open_readonly(db_path: &Path) -> Result<Connection, rusqlite::Error> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    let _ = conn.busy_timeout(Duration::from_millis(1000));
    Ok(conn)
}

pub fn query_data_version(conn: &Connection) -> Option<i64> {
    conn.query_row("PRAGMA data_version", [], |row| row.get::<_, i64>(0))
        .ok()
}

pub fn is_sqlite_locked_error(err: &rusqlite::Error) -> bool {
    matches!(
        err.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
    )
}

/// Incremental scan outcome returned by SQLite-backed providers when resuming
/// from a persisted `SqliteWatermark` (such as `sessions watch --since`).
#[derive(Debug, Clone)]
pub enum SqliteScanDelta<T> {
    /// DB + WAL file metadata (or `PRAGMA data_version`) matched the watermark;
    /// zero rows were read from SQLite.
    Unchanged,
    /// Only rows with `updated_at >= watermark.max_updated_at` were fetched,
    /// plus IDs removed/archived since the watermark.
    Incremental {
        upserted: Vec<T>,
        removed_ids: Vec<String>,
        #[cfg_attr(not(test), allow(dead_code))]
        rows_read: usize,
    },
    /// Watermark was absent or the DB file was replaced/rotated; a full listing
    /// was performed.
    Full(Vec<T>),
}
