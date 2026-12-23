use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};

use crate::error::DbResult;
use crate::repo::settings::mark_workspace_initialized;
use crate::types::{HistoryEntryDto, clamp_history_limit};

/// Writes `entry`. An entry without a draft (a summary sent back) updates
/// what it says of an entry stored already and keeps that entry's draft; with
/// no such entry it is stored with the little it says of its request.
pub fn insert_history_in_conn(conn: &Connection, entry: &HistoryEntryDto) -> DbResult<()> {
    if entry.draft.is_none() && update_history_summary_in_conn(conn, entry)? {
        return Ok(());
    }
    let draft_json = match &entry.draft {
        Some(draft) => serde_json::to_string(draft)?,
        None => serde_json::to_string(&serde_json::json!({
            "name": entry.name.clone().unwrap_or_default(),
            "method": entry.method,
            "url": entry.url,
        }))?,
    };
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

/// Updates the summary fields of the stored entry `entry.id`, leaving its
/// draft as it is; whether there was one.
fn update_history_summary_in_conn(conn: &Connection, entry: &HistoryEntryDto) -> DbResult<bool> {
    let changed = conn.execute(
        "UPDATE history_entries SET
            timestamp = ?2, method = ?3, url = ?4, resolved_url = ?5, status = ?6,
            status_text = ?7, elapsed_ms = ?8, size_bytes = ?9, error_message = ?10
         WHERE id = ?1",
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
        ],
    )?;
    Ok(changed > 0)
}

/// Deletes the entries whose ids are not in `keep`.
pub fn retain_history_in_conn(conn: &Connection, keep: &[&str]) -> DbResult<()> {
    conn.execute(
        "DELETE FROM history_entries WHERE id NOT IN (SELECT value FROM json_each(?1))",
        params![serde_json::to_string(keep)?],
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

const SUMMARY_COLUMNS: &str =
    "id, timestamp, method, url, resolved_url, status, status_text, elapsed_ms, size_bytes, error_message";

/// An entry from a row of `SUMMARY_COLUMNS` and one more column: the draft
/// (`draft_json`) when `with_draft`, else the request's name.
fn entry_from_row(row: &Row<'_>, with_draft: bool) -> rusqlite::Result<HistoryEntryDto> {
    let (name, draft) = if with_draft {
        let draft_raw: String = row.get(10)?;
        let draft = serde_json::from_str(&draft_raw).unwrap_or_else(|_| serde_json::json!({}));
        (None, Some(draft))
    } else {
        (row.get(10)?, None)
    };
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
        name,
        draft,
    })
}

fn load_entries(conn: &Connection, limit: i64, with_draft: bool) -> DbResult<Vec<HistoryEntryDto>> {
    // A summary takes only the name from the draft (none from a draft that
    // is not valid JSON), parsed by SQLite instead of crossing to JS.
    let extra = if with_draft {
        "draft_json"
    } else {
        "CAST(CASE WHEN json_valid(draft_json) THEN json_extract(draft_json, '$.name') END AS TEXT)"
    };
    let mut stmt = conn.prepare(&format!(
        "SELECT {SUMMARY_COLUMNS}, {extra}
         FROM history_entries
         ORDER BY timestamp DESC, rowid DESC
         LIMIT ?1"
    ))?;
    let rows = stmt.query_map(params![clamp_history_limit(limit)], |row| {
        entry_from_row(row, with_draft)
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// The newest `limit` entries with their drafts (exports).
pub fn load_history(conn: &Connection, limit: i64) -> DbResult<Vec<HistoryEntryDto>> {
    load_entries(conn, limit, true)
}

/// The newest `limit` entries without their drafts, with the request's
/// name: what the history list shows. `get_history_entry` reads a draft.
pub fn load_history_summaries(conn: &Connection, limit: i64) -> DbResult<Vec<HistoryEntryDto>> {
    load_entries(conn, limit, false)
}

/// The entry `id` with its draft, `None` when there is none.
pub fn get_history_entry(conn: &Connection, id: &str) -> DbResult<Option<HistoryEntryDto>> {
    Ok(conn
        .query_row(
            &format!("SELECT {SUMMARY_COLUMNS}, draft_json FROM history_entries WHERE id = ?1"),
            params![id],
            |row| entry_from_row(row, true),
        )
        .optional()?)
}
