use std::collections::HashMap;
use std::path::Path;

use rusqlite::Connection;

use crate::error::{DbError, DbResult};
use crate::schema;

pub fn is_memory_path(db_path: &str) -> bool {
    db_path == ":memory:" || db_path.starts_with(":memory:")
}

pub fn normalize_db_path(raw: &str) -> DbResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(DbError::InvalidInput("Database path must not be empty".into()));
    }
    Ok(trimmed.to_string())
}

pub fn open_connection(db_path: &str) -> DbResult<Connection> {
    let normalized = normalize_db_path(db_path)?;
    let is_mem = is_memory_path(&normalized);

    let mut conn = if is_mem {
        Connection::open_in_memory()?
    } else {
        let path = Path::new(&normalized);
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)?;
        }
        Connection::open(path)?
    };

    configure_pragmas(&conn, is_mem)?;
    if !is_mem {
        backup_before_migration(&conn, Path::new(&normalized))?;
    }
    schema::migrate(&mut conn)?;
    Ok(conn)
}

/// Copies a database that an older Rustman wrote to `backups/` next to it
/// before migrating it, so a failed or unwanted upgrade can be undone.
fn backup_before_migration(conn: &Connection, db_path: &Path) -> DbResult<()> {
    let version = schema::user_version(conn)?;
    if version == 0 || version >= schema::CURRENT_SCHEMA_VERSION {
        return Ok(());
    }
    let dir = db_path
        .parent()
        .map(|p| p.join("backups"))
        .unwrap_or_else(|| Path::new("backups").to_path_buf());
    std::fs::create_dir_all(&dir)?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let target = dir.join(format!(
        "rustman-v{version}-before-v{}-{stamp}.db",
        schema::CURRENT_SCHEMA_VERSION
    ));
    conn.backup(rusqlite::DatabaseName::Main, &target, None)?;
    Ok(())
}

fn configure_pragmas(conn: &Connection, is_mem: bool) -> DbResult<()> {
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "busy_timeout", 5000_i64)?;
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    if !is_mem {
        // Ignore return value; SQLite falls back safely if filesystem lacks WAL support
        let _: String = conn.query_row("PRAGMA journal_mode = WAL;", [], |row| row.get(0))?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
    }
    Ok(())
}

#[derive(Default)]
pub struct ConnectionRegistry {
    connections: HashMap<String, Connection>,
}

impl ConnectionRegistry {
    pub fn get_or_open(&mut self, db_path: &str) -> DbResult<&mut Connection> {
        let key = normalize_db_path(db_path)?;
        if !self.connections.contains_key(&key) {
            let conn = open_connection(&key)?;
            self.connections.insert(key.clone(), conn);
        }
        Ok(self
            .connections
            .get_mut(&key)
            .expect("connection inserted just above"))
    }

    pub fn close(&mut self, db_path: Option<&str>) {
        match db_path {
            Some(path) => {
                if let Ok(key) = normalize_db_path(path) {
                    self.connections.remove(&key);
                }
            }
            None => {
                self.connections.clear();
            }
        }
    }
}
