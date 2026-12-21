use rusqlite::{Connection, OptionalExtension, params};

use crate::error::DbResult;
use crate::types::now_millis;

pub const KEY_WORKSPACE_INITIALIZED: &str = "workspace.initialized";
pub const KEY_ACTIVE_ENV_ID: &str = "workspace.activeEnvId";
pub const KEY_ACTIVE_TAB_ID: &str = "workspace.activeTabId";
pub const KEY_SIDEBAR_SECTION: &str = "workspace.sidebarSection";
pub const KEY_SIDEBAR_EXPANDED_IDS: &str = "workspace.sidebarExpandedIds";
pub const KEY_RESPONSE_WORD_WRAP: &str = "workspace.responseWordWrap";
pub const KEY_HISTORY_LIMIT: &str = "workspace.historyLimit";

pub fn get_setting(conn: &Connection, key: &str) -> DbResult<Option<String>> {
    let val = conn
        .query_row(
            "SELECT value_json FROM app_settings WHERE key = ?1",
            params![key],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    Ok(val)
}

pub fn set_setting(conn: &Connection, key: &str, value_json: &str) -> DbResult<()> {
    conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at",
        params![key, value_json, now_millis()],
    )?;
    Ok(())
}

pub fn delete_setting(conn: &Connection, key: &str) -> DbResult<()> {
    conn.execute("DELETE FROM app_settings WHERE key = ?1", params![key])?;
    Ok(())
}

pub fn mark_workspace_initialized(conn: &Connection) -> DbResult<()> {
    set_setting(conn, KEY_WORKSPACE_INITIALIZED, "true")
}

pub fn get_bool_setting(conn: &Connection, key: &str, default: bool) -> DbResult<bool> {
    match get_setting(conn, key)? {
        Some(raw) => Ok(serde_json::from_str::<bool>(&raw).unwrap_or(default)),
        None => Ok(default),
    }
}

pub fn get_i64_setting(conn: &Connection, key: &str, default: i64) -> DbResult<i64> {
    match get_setting(conn, key)? {
        Some(raw) => Ok(serde_json::from_str::<i64>(&raw).unwrap_or(default)),
        None => Ok(default),
    }
}

pub fn get_string_setting(conn: &Connection, key: &str) -> DbResult<Option<String>> {
    match get_setting(conn, key)? {
        Some(raw) => Ok(serde_json::from_str::<Option<String>>(&raw).unwrap_or(None)),
        None => Ok(None),
    }
}

pub fn get_string_vec_setting(conn: &Connection, key: &str) -> DbResult<Vec<String>> {
    match get_setting(conn, key)? {
        Some(raw) => Ok(serde_json::from_str::<Vec<String>>(&raw).unwrap_or_default()),
        None => Ok(Vec::new()),
    }
}
