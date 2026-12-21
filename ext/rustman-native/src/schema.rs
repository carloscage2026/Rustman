use rusqlite::Connection;

use crate::error::DbResult;

pub const CURRENT_SCHEMA_VERSION: i64 = 2;

const MIGRATION_V1_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS collections (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    pre_request_script TEXT NOT NULL DEFAULT '',
    post_response_script TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_collections_sort
    ON collections (sort_order, created_at);

CREATE TABLE IF NOT EXISTS folders (
    id TEXT PRIMARY KEY NOT NULL,
    collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    parent_folder_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    pre_request_script TEXT NOT NULL DEFAULT '',
    post_response_script TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_folders_collection_parent
    ON folders (collection_id, parent_folder_id, sort_order);

CREATE TABLE IF NOT EXISTS requests (
    id TEXT PRIMARY KEY NOT NULL,
    collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    folder_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    method TEXT NOT NULL,
    url TEXT NOT NULL,
    draft_json TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_requests_collection_folder
    ON requests (collection_id, folder_id, sort_order);

CREATE INDEX IF NOT EXISTS idx_requests_url
    ON requests (url);

CREATE TABLE IF NOT EXISTS environments (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_environments_sort
    ON environments (sort_order, updated_at);

CREATE TABLE IF NOT EXISTS variables (
    id TEXT PRIMARY KEY NOT NULL,
    scope_type TEXT NOT NULL CHECK (scope_type IN ('global', 'environment', 'collection')),
    scope_id TEXT NOT NULL DEFAULT '',
    var_key TEXT NOT NULL,
    var_value TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    secret INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_variables_scope
    ON variables (scope_type, scope_id, sort_order);

CREATE TABLE IF NOT EXISTS history_entries (
    id TEXT PRIMARY KEY NOT NULL,
    timestamp INTEGER NOT NULL,
    method TEXT NOT NULL,
    url TEXT NOT NULL,
    resolved_url TEXT NOT NULL,
    status INTEGER,
    status_text TEXT NOT NULL DEFAULT '',
    elapsed_ms INTEGER NOT NULL DEFAULT 0,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    draft_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_history_timestamp
    ON history_entries (timestamp DESC);

CREATE INDEX IF NOT EXISTS idx_history_method_status
    ON history_entries (method, status);

CREATE TABLE IF NOT EXISTS session_tabs (
    id TEXT PRIMARY KEY NOT NULL,
    collection_id TEXT,
    folder_id TEXT,
    saved_request_id TEXT,
    dirty INTEGER NOT NULL DEFAULT 0,
    active_request_tab TEXT NOT NULL DEFAULT 'params',
    active_response_tab TEXT NOT NULL DEFAULT 'pretty',
    draft_json TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_session_tabs_sort
    ON session_tabs (sort_order);

CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY NOT NULL,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
"#;

/// Collection and folder auth (inherited by requests set to `inherit`).
const MIGRATION_V2_SQL: &str = r#"
ALTER TABLE collections ADD COLUMN auth_json TEXT NOT NULL DEFAULT '';
ALTER TABLE folders ADD COLUMN auth_json TEXT NOT NULL DEFAULT '';
"#;

#[cfg(test)]
pub fn v1_sql_for_tests() -> String {
    MIGRATION_V1_SQL.to_string()
}

pub fn user_version(conn: &Connection) -> DbResult<i64> {
    Ok(conn.query_row("PRAGMA user_version;", [], |row| row.get(0))?)
}

pub fn migrate(conn: &mut Connection) -> DbResult<()> {
    let current_version: i64 = conn.query_row("PRAGMA user_version;", [], |row| row.get(0))?;
    if current_version >= CURRENT_SCHEMA_VERSION {
        return Ok(());
    }

    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    if current_version < 1 {
        tx.execute_batch(MIGRATION_V1_SQL)?;
        tx.pragma_update(None, "user_version", 1_i64)?;
    }
    if current_version < 2 {
        tx.execute_batch(MIGRATION_V2_SQL)?;
        tx.pragma_update(None, "user_version", 2_i64)?;
    }
    tx.commit()?;
    Ok(())
}
