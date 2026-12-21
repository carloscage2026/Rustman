use rusqlite::{Connection, TransactionBehavior, params};

use crate::error::DbResult;
use crate::repo::settings::mark_workspace_initialized;
use crate::repo::variables::{delete_variables_for_scope_in_conn, replace_variables_in_conn};
use crate::types::{CollectionDto, CollectionFolderDto, CollectionRequestItemDto, now_millis};

fn extract_method_and_url(draft: &serde_json::Value) -> (String, String) {
    let is_ws = draft
        .get("protocol")
        .and_then(|v| v.as_str())
        .map(|p| p == "websocket")
        .unwrap_or(false);
    let method = if is_ws {
        "WS".to_string()
    } else {
        draft
            .get("method")
            .and_then(|v| v.as_str())
            .unwrap_or("GET")
            .to_string()
    };
    let url = draft
        .get("url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    (method, url)
}

/// Stored auth: JSON, or empty for none set (requests then inherit nothing).
pub fn auth_json(auth: Option<&serde_json::Value>) -> String {
    match auth {
        Some(value) if !value.is_null() => value.to_string(),
        _ => String::new(),
    }
}

pub fn parse_auth_json(text: &str) -> Option<serde_json::Value> {
    if text.trim().is_empty() {
        None
    } else {
        serde_json::from_str(text).ok()
    }
}

pub fn upsert_collection_meta_in_conn(
    conn: &Connection,
    col: &CollectionDto,
    sort_order: i64,
) -> DbResult<()> {
    let pre = col
        .scripts
        .as_ref()
        .map(|s| s.pre_request.as_str())
        .unwrap_or("");
    let post = col
        .scripts
        .as_ref()
        .map(|s| s.post_response.as_str())
        .unwrap_or("");

    conn.execute(
        "INSERT INTO collections (
            id, name, description, pre_request_script, post_response_script,
            sort_order, created_at, updated_at, auth_json
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            description = excluded.description,
            pre_request_script = excluded.pre_request_script,
            post_response_script = excluded.post_response_script,
            sort_order = excluded.sort_order,
            updated_at = excluded.updated_at,
            auth_json = excluded.auth_json",
        params![
            col.id,
            col.name,
            col.description,
            pre,
            post,
            sort_order,
            col.created_at,
            col.updated_at,
            auth_json(col.auth.as_ref()),
        ],
    )?;
    Ok(())
}

pub fn upsert_folder_in_conn(
    conn: &Connection,
    collection_id: &str,
    parent_folder_id: Option<&str>,
    folder: &CollectionFolderDto,
    sort_order: i64,
) -> DbResult<()> {
    let pre = folder
        .scripts
        .as_ref()
        .map(|s| s.pre_request.as_str())
        .unwrap_or("");
    let post = folder
        .scripts
        .as_ref()
        .map(|s| s.post_response.as_str())
        .unwrap_or("");

    conn.execute(
        "INSERT INTO folders (
            id, collection_id, parent_folder_id, name,
            pre_request_script, post_response_script, sort_order, updated_at, auth_json
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(id) DO UPDATE SET
            collection_id = excluded.collection_id,
            parent_folder_id = excluded.parent_folder_id,
            name = excluded.name,
            pre_request_script = excluded.pre_request_script,
            post_response_script = excluded.post_response_script,
            sort_order = excluded.sort_order,
            updated_at = excluded.updated_at,
            auth_json = excluded.auth_json",
        params![
            folder.id,
            collection_id,
            parent_folder_id,
            folder.name,
            pre,
            post,
            sort_order,
            now_millis(),
            auth_json(folder.auth.as_ref()),
        ],
    )?;
    Ok(())
}

pub fn upsert_request_in_conn(
    conn: &Connection,
    collection_id: &str,
    folder_id: Option<&str>,
    req: &CollectionRequestItemDto,
    sort_order: i64,
) -> DbResult<()> {
    let (method, url) = extract_method_and_url(&req.draft);
    let draft_json = serde_json::to_string(&req.draft)?;
    conn.execute(
        "INSERT INTO requests (
            id, collection_id, folder_id, name, method, url,
            draft_json, sort_order, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(id) DO UPDATE SET
            collection_id = excluded.collection_id,
            folder_id = excluded.folder_id,
            name = excluded.name,
            method = excluded.method,
            url = excluded.url,
            draft_json = excluded.draft_json,
            sort_order = excluded.sort_order,
            updated_at = excluded.updated_at",
        params![
            req.id,
            collection_id,
            folder_id,
            req.name,
            method,
            url,
            draft_json,
            sort_order,
            req.updated_at,
        ],
    )?;
    Ok(())
}

fn insert_folder_subtree_in_conn(
    conn: &Connection,
    collection_id: &str,
    parent_folder_id: Option<&str>,
    folder: &CollectionFolderDto,
    sort_order: i64,
) -> DbResult<()> {
    upsert_folder_in_conn(conn, collection_id, parent_folder_id, folder, sort_order)?;
    for (idx, req) in folder.requests.iter().enumerate() {
        upsert_request_in_conn(conn, collection_id, Some(&folder.id), req, idx as i64)?;
    }
    for (idx, child) in folder.folders.iter().enumerate() {
        insert_folder_subtree_in_conn(
            conn,
            collection_id,
            Some(&folder.id),
            child,
            idx as i64,
        )?;
    }
    Ok(())
}

pub fn upsert_collection_tree_in_conn(
    conn: &Connection,
    col: &CollectionDto,
    sort_order: i64,
) -> DbResult<()> {
    upsert_collection_meta_in_conn(conn, col, sort_order)?;
    // Replace existing subtree cleanly for full-tree upserts (imports / seed / migration)
    conn.execute(
        "DELETE FROM requests WHERE collection_id = ?1",
        params![col.id],
    )?;
    conn.execute(
        "DELETE FROM folders WHERE collection_id = ?1",
        params![col.id],
    )?;

    for (idx, req) in col.requests.iter().enumerate() {
        upsert_request_in_conn(conn, &col.id, None, req, idx as i64)?;
    }
    for (idx, folder) in col.folders.iter().enumerate() {
        insert_folder_subtree_in_conn(conn, &col.id, None, folder, idx as i64)?;
    }
    if let Some(vars) = &col.variables {
        replace_variables_in_conn(conn, "collection", &col.id, vars)?;
    }
    Ok(())
}

pub fn upsert_collection(
    conn: &mut Connection,
    col: &CollectionDto,
    sort_order: i64,
) -> DbResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    upsert_collection_meta_in_conn(&tx, col, sort_order)?;
    mark_workspace_initialized(&tx)?;
    tx.commit()?;
    Ok(())
}

pub fn upsert_collection_tree(
    conn: &mut Connection,
    col: &CollectionDto,
    sort_order: i64,
) -> DbResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    upsert_collection_tree_in_conn(&tx, col, sort_order)?;
    mark_workspace_initialized(&tx)?;
    tx.commit()?;
    Ok(())
}

pub fn delete_collection(conn: &mut Connection, collection_id: &str) -> DbResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    delete_variables_for_scope_in_conn(&tx, "collection", collection_id)?;
    tx.execute(
        "DELETE FROM collections WHERE id = ?1",
        params![collection_id],
    )?;
    mark_workspace_initialized(&tx)?;
    tx.commit()?;
    Ok(())
}

pub fn upsert_folder(
    conn: &mut Connection,
    collection_id: &str,
    parent_folder_id: Option<&str>,
    folder: &CollectionFolderDto,
    sort_order: i64,
) -> DbResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    upsert_folder_in_conn(&tx, collection_id, parent_folder_id, folder, sort_order)?;
    tx.execute(
        "UPDATE collections SET updated_at = ?2 WHERE id = ?1",
        params![collection_id, now_millis()],
    )?;
    mark_workspace_initialized(&tx)?;
    tx.commit()?;
    Ok(())
}

pub fn delete_folder(conn: &mut Connection, folder_id: &str) -> DbResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute("DELETE FROM folders WHERE id = ?1", params![folder_id])?;
    mark_workspace_initialized(&tx)?;
    tx.commit()?;
    Ok(())
}

pub fn upsert_request(
    conn: &mut Connection,
    collection_id: &str,
    folder_id: Option<&str>,
    req: &CollectionRequestItemDto,
    sort_order: i64,
) -> DbResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    upsert_request_in_conn(&tx, collection_id, folder_id, req, sort_order)?;
    tx.execute(
        "UPDATE collections SET updated_at = ?2 WHERE id = ?1",
        params![collection_id, req.updated_at.max(now_millis())],
    )?;
    mark_workspace_initialized(&tx)?;
    tx.commit()?;
    Ok(())
}

pub fn delete_request(conn: &mut Connection, request_id: &str) -> DbResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute("DELETE FROM requests WHERE id = ?1", params![request_id])?;
    mark_workspace_initialized(&tx)?;
    tx.commit()?;
    Ok(())
}
