use std::borrow::Cow;
use std::collections::HashMap;

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::Value;

use crate::error::{DbError, DbResult};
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

/// The stored request that holds the raw body a draft was loaded without
/// (`LoadDetail::App` sets `body.rawOmitted.requestId`).
fn omitted_body_source(draft: &Value) -> Option<&str> {
    draft.get("body")?.get("rawOmitted")?.get("requestId")?.as_str()
}

/// The raw body stored for request `request_id`, if it has one.
pub fn stored_raw_body(conn: &Connection, request_id: &str) -> DbResult<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT CASE WHEN json_valid(draft_json) AND json_type(draft_json, '$.body.raw') = 'text'
                         THEN json_extract(draft_json, '$.body.raw') END
             FROM requests WHERE id = ?1",
            params![request_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten())
}

/// Raw bodies of stored requests, read before a write replaces their rows,
/// for the drafts it brings without them.
#[derive(Default)]
pub struct OmittedBodies(HashMap<String, String>);

impl OmittedBodies {
    /// Reads the bodies the drafts of `collections` were loaded without.
    pub fn read_for(conn: &Connection, collections: &[&CollectionDto]) -> DbResult<Self> {
        fn walk<'a>(requests: &'a [CollectionRequestItemDto], folders: &'a [CollectionFolderDto], out: &mut Vec<&'a str>) {
            out.extend(requests.iter().filter_map(|r| omitted_body_source(&r.draft)));
            for f in folders {
                walk(&f.requests, &f.folders, out);
            }
        }
        let mut sources = Vec::new();
        for col in collections {
            walk(&col.requests, &col.folders, &mut sources);
        }
        let mut bodies = HashMap::new();
        for source in sources {
            if !bodies.contains_key(source)
                && let Some(raw) = stored_raw_body(conn, source)?
            {
                bodies.insert(source.to_string(), raw);
            }
        }
        Ok(Self(bodies))
    }
}

/// `draft` as it is stored: with the raw body it was loaded without, from
/// `bodies` or the stored request it names. Fails rather than storing an
/// empty body when that request has none.
fn draft_to_store<'a>(conn: &Connection, draft: &'a Value, bodies: Option<&OmittedBodies>) -> DbResult<Cow<'a, Value>> {
    let Some(source) = omitted_body_source(draft) else {
        return Ok(Cow::Borrowed(draft));
    };
    let raw = match bodies.and_then(|b| b.0.get(source)) {
        Some(raw) => raw.clone(),
        None => stored_raw_body(conn, source)?.ok_or_else(|| {
            DbError::InvalidInput(format!("the body of request {source} is not stored any more"))
        })?,
    };
    let mut owned = draft.clone();
    if let Some(body) = owned.get_mut("body").and_then(Value::as_object_mut) {
        body.insert("raw".into(), Value::String(raw));
        body.remove("rawOmitted");
    }
    Ok(Cow::Owned(owned))
}

pub fn upsert_request_in_conn(
    conn: &Connection,
    collection_id: &str,
    folder_id: Option<&str>,
    req: &CollectionRequestItemDto,
    sort_order: i64,
) -> DbResult<()> {
    upsert_request_with_bodies(conn, collection_id, folder_id, req, sort_order, None)
}

/// As `upsert_request_in_conn`, with bodies read before their rows went.
pub fn upsert_request_with_bodies(
    conn: &Connection,
    collection_id: &str,
    folder_id: Option<&str>,
    req: &CollectionRequestItemDto,
    sort_order: i64,
    bodies: Option<&OmittedBodies>,
) -> DbResult<()> {
    let draft = draft_to_store(conn, &req.draft, bodies)?;
    let (method, url) = extract_method_and_url(&draft);
    let draft_json = serde_json::to_string(&*draft)?;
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
    bodies: &OmittedBodies,
) -> DbResult<()> {
    upsert_folder_in_conn(conn, collection_id, parent_folder_id, folder, sort_order)?;
    for (idx, req) in folder.requests.iter().enumerate() {
        upsert_request_with_bodies(conn, collection_id, Some(&folder.id), req, idx as i64, Some(bodies))?;
    }
    for (idx, child) in folder.folders.iter().enumerate() {
        insert_folder_subtree_in_conn(
            conn,
            collection_id,
            Some(&folder.id),
            child,
            idx as i64,
            bodies,
        )?;
    }
    Ok(())
}

pub fn upsert_collection_tree_in_conn(
    conn: &Connection,
    col: &CollectionDto,
    sort_order: i64,
) -> DbResult<()> {
    let bodies = OmittedBodies::read_for(conn, &[col])?;
    upsert_collection_tree_with_bodies(conn, col, sort_order, &bodies)
}

/// As `upsert_collection_tree_in_conn`, with bodies read before a wider
/// delete (`write_workspace_in_conn`).
pub fn upsert_collection_tree_with_bodies(
    conn: &Connection,
    col: &CollectionDto,
    sort_order: i64,
    bodies: &OmittedBodies,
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
        upsert_request_with_bodies(conn, &col.id, None, req, idx as i64, Some(bodies))?;
    }
    for (idx, folder) in col.folders.iter().enumerate() {
        insert_folder_subtree_in_conn(conn, &col.id, None, folder, idx as i64, bodies)?;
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
