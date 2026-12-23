use rusqlite::{Connection, TransactionBehavior, params};

use crate::error::{DbError, DbResult};
use crate::repo::settings::{KEY_ACTIVE_TAB_ID, set_setting};
use crate::types::{PersistedSessionTabDto, now_millis};

/// Writes the open tabs: tabs no longer listed go, the others are upserted.
/// A tab sent without a draft keeps its stored one (it did not change), so
/// a tab switch does not rewrite every tab's request.
pub fn save_session_in_conn(
    conn: &Connection,
    tabs: &[PersistedSessionTabDto],
    active_tab_id: Option<&str>,
) -> DbResult<()> {
    let ids: Vec<&str> = tabs.iter().map(|t| t.id.as_str()).collect();
    conn.execute(
        "DELETE FROM session_tabs WHERE id NOT IN (SELECT value FROM json_each(?1))",
        params![serde_json::to_string(&ids)?],
    )?;
    let now = now_millis();
    for (idx, tab) in tabs.iter().enumerate() {
        let dirty = if tab.dirty { 1_i64 } else { 0_i64 };
        match &tab.draft {
            Some(draft) => {
                conn.execute(
                    "INSERT INTO session_tabs (
                        id, collection_id, folder_id, saved_request_id, dirty,
                        active_request_tab, active_response_tab, draft_json, sort_order, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                     ON CONFLICT(id) DO UPDATE SET
                        collection_id = excluded.collection_id,
                        folder_id = excluded.folder_id,
                        saved_request_id = excluded.saved_request_id,
                        dirty = excluded.dirty,
                        active_request_tab = excluded.active_request_tab,
                        active_response_tab = excluded.active_response_tab,
                        draft_json = excluded.draft_json,
                        sort_order = excluded.sort_order,
                        updated_at = excluded.updated_at",
                    params![
                        tab.id,
                        tab.collection_id,
                        tab.folder_id,
                        tab.saved_request_id,
                        dirty,
                        tab.active_request_tab,
                        tab.active_response_tab,
                        serde_json::to_string(draft)?,
                        idx as i64,
                        now,
                    ],
                )?;
            }
            None => {
                let changed = conn.execute(
                    "UPDATE session_tabs SET
                        collection_id = ?2, folder_id = ?3, saved_request_id = ?4, dirty = ?5,
                        active_request_tab = ?6, active_response_tab = ?7, sort_order = ?8, updated_at = ?9
                     WHERE id = ?1",
                    params![
                        tab.id,
                        tab.collection_id,
                        tab.folder_id,
                        tab.saved_request_id,
                        dirty,
                        tab.active_request_tab,
                        tab.active_response_tab,
                        idx as i64,
                        now,
                    ],
                )?;
                if changed == 0 {
                    return Err(DbError::InvalidInput(format!(
                        "session tab {} was sent without a draft but none is stored",
                        tab.id
                    )));
                }
            }
        }
    }
    let active_json = serde_json::to_string(&active_tab_id)?;
    set_setting(conn, KEY_ACTIVE_TAB_ID, &active_json)?;
    Ok(())
}

pub fn save_session(
    conn: &mut Connection,
    tabs: &[PersistedSessionTabDto],
    active_tab_id: Option<&str>,
) -> DbResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    save_session_in_conn(&tx, tabs, active_tab_id)?;
    tx.commit()?;
    Ok(())
}

pub fn load_session_tabs(conn: &Connection) -> DbResult<Vec<PersistedSessionTabDto>> {
    let mut stmt = conn.prepare(
        "SELECT id, collection_id, folder_id, saved_request_id, dirty,
                active_request_tab, active_response_tab, draft_json
         FROM session_tabs
         ORDER BY sort_order ASC, rowid ASC",
    )?;

    let rows = stmt.query_map([], |row| {
        let draft_raw: String = row.get(7)?;
        let draft = serde_json::from_str(&draft_raw).unwrap_or_else(|_| serde_json::json!({}));
        Ok(PersistedSessionTabDto {
            id: row.get(0)?,
            collection_id: row.get(1)?,
            folder_id: row.get(2)?,
            saved_request_id: row.get(3)?,
            dirty: row.get::<_, i64>(4)? != 0,
            active_request_tab: row.get(5)?,
            active_response_tab: row.get(6)?,
            draft: Some(draft),
        })
    })?;

    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}
