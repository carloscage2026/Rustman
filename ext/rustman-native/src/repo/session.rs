use rusqlite::{Connection, TransactionBehavior, params};

use crate::error::DbResult;
use crate::repo::settings::{KEY_ACTIVE_TAB_ID, set_setting};
use crate::types::{PersistedSessionTabDto, now_millis};

pub fn save_session_in_conn(
    conn: &Connection,
    tabs: &[PersistedSessionTabDto],
    active_tab_id: Option<&str>,
) -> DbResult<()> {
    conn.execute("DELETE FROM session_tabs", [])?;
    let now = now_millis();

    let mut stmt = conn.prepare(
        "INSERT INTO session_tabs (
            id, collection_id, folder_id, saved_request_id, dirty,
            active_request_tab, active_response_tab, draft_json, sort_order, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
    )?;

    for (idx, tab) in tabs.iter().enumerate() {
        let draft_json = serde_json::to_string(&tab.draft)?;
        stmt.execute(params![
            tab.id,
            tab.collection_id,
            tab.folder_id,
            tab.saved_request_id,
            if tab.dirty { 1_i64 } else { 0_i64 },
            tab.active_request_tab,
            tab.active_response_tab,
            draft_json,
            idx as i64,
            now,
        ])?;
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
            draft,
        })
    })?;

    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}
