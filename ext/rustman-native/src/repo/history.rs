use rusqlite::{Connection, TransactionBehavior, params};

use crate::error::DbResult;
use crate::repo::settings::mark_workspace_initialized;
use crate::types::{HistoryEntryDto, clamp_history_limit};

pub fn insert_history_in_conn(conn: &Connection, entry: &HistoryEntryDto) -> DbResult<()> {
    let draft_json = serde_json::to_string(&entry.draft)?;
    conn.execute(
        "INSERT INTO history_entries (
            id, timestamp, method, url, resolved_url,
            status, status_text, elapsed_ms, size_bytes, error_message, draft_json
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(id) DO UPDATE SET
            timestamp = excluded.timestamp,
            method = excluded.method,
            url = excluded.url,
            resolved_url = excluded.resolved_url,
            status = excluded.status,
            status_text = excluded.status_text,
            elapsed_ms = excluded.elapsed_ms,
            size_bytes = excluded.size_bytes,
            error_message = excluded.error_message,
            draft_json = excluded.draft_json",
        params![
            entry.id,
            entry.timestamp,
            entry.method,
            entry.url,
            entry.resolved_url,
            entry.status,
            entry.status_text,
            entry.elapsed_ms,
            entry.size_bytes,
            entry.error_message,
            draft_json,
        ],
    )?;
    Ok(())
}

pub fn prune_history_in_conn(conn: &Connection, limit: i64) -> DbResult<i64> {
    let safe_limit = clamp_history_limit(limit);
    let deleted = conn.execute(
        "DELETE FROM history_entries
         WHERE id NOT IN (
            SELECT id FROM history_entries
            ORDER BY timestamp DESC, rowid DESC
            LIMIT ?1
         )",
        params![safe_limit],
    )?;
    Ok(deleted as i64)
}

pub fn append_history(
    conn: &mut Connection,
    entry: &HistoryEntryDto,
    limit: i64,
) -> DbResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    insert_history_in_conn(&tx, entry)?;
    prune_history_in_conn(&tx, limit)?;
    mark_workspace_initialized(&tx)?;
    tx.commit()?;
    Ok(())
}

pub fn delete_history(conn: &mut Connection, entry_id: &str) -> DbResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute(
        "DELETE FROM history_entries WHERE id = ?1",
        params![entry_id],
    )?;
    mark_workspace_initialized(&tx)?;
    tx.commit()?;
    Ok(())
}

pub fn clear_history(conn: &mut Connection) -> DbResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute("DELETE FROM history_entries", [])?;
    mark_workspace_initialized(&tx)?;
    tx.commit()?;
    Ok(())
}

pub fn prune_history(conn: &mut Connection, limit: i64) -> DbResult<i64> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let deleted = prune_history_in_conn(&tx, limit)?;
    tx.commit()?;
    Ok(deleted)
}

pub fn load_history(conn: &Connection, limit: i64) -> DbResult<Vec<HistoryEntryDto>> {
    let safe_limit = clamp_history_limit(limit);
    let mut stmt = conn.prepare(
        "SELECT id, timestamp, method, url, resolved_url,
                status, status_text, elapsed_ms, size_bytes, error_message, draft_json
         FROM history_entries
         ORDER BY timestamp DESC, rowid DESC
         LIMIT ?1",
    )?;
    let rows = stmt.query_map(params![safe_limit], |row| {
        let draft_raw: String = row.get(10)?;
        let draft = serde_json::from_str(&draft_raw).unwrap_or_else(|_| serde_json::json!({}));
        Ok(HistoryEntryDto {
            id: row.get(0)?,
            timestamp: row.get(1)?,
            method: row.get(2)?,
            url: row.get(3)?,
            resolved_url: row.get(4)?,
            status: row.get(5)?,
            status_text: row.get(6)?,
            elapsed_ms: row.get(7)?,
            size_bytes: row.get(8)?,
            error_message: row.get(9)?,
            draft,
        })
    })?;

    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}
