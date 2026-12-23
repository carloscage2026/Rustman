use std::collections::{HashMap, HashSet};

use rusqlite::{Connection, TransactionBehavior, params};

use crate::error::DbResult;
use crate::repo::collections::{OmittedBodies, upsert_collection_tree_with_bodies};
use crate::repo::history::{
    insert_history_in_conn, load_history, load_history_summaries, prune_history_in_conn,
    retain_history_in_conn,
};
use crate::repo::session::{load_session_tabs, save_session_in_conn};
use crate::repo::settings::{
    KEY_ACTIVE_ENV_ID, KEY_ACTIVE_TAB_ID, KEY_HISTORY_LIMIT, KEY_RESPONSE_WORD_WRAP,
    KEY_SIDEBAR_EXPANDED_IDS, KEY_SIDEBAR_SECTION, KEY_WORKSPACE_INITIALIZED, get_bool_setting,
    get_i64_setting, get_string_setting, get_string_vec_setting, mark_workspace_initialized,
    set_setting,
};
use crate::repo::variables::{
    load_all_variables, replace_variables_in_conn, upsert_environment_in_conn,
};
use crate::types::{
    CollectionDto, CollectionFolderDto, CollectionRequestItemDto, DEFAULT_HISTORY_LIMIT,
    EnvironmentDto, ScriptConfigDto, WorkspaceStateDto, clamp_history_limit,
};

struct RawFolderRow {
    id: String,
    collection_id: String,
    parent_folder_id: Option<String>,
    name: String,
    pre_request: String,
    post_response: String,
    auth_json: String,
}

fn build_folder_tree(
    folder_id: &str,
    folder_map: &HashMap<String, RawFolderRow>,
    children_by_parent: &HashMap<String, Vec<String>>,
    requests_by_folder: &mut HashMap<String, Vec<CollectionRequestItemDto>>,
    visited: &mut HashSet<String>,
) -> Option<CollectionFolderDto> {
    if !visited.insert(folder_id.to_string()) {
        return None;
    }
    let raw = folder_map.get(folder_id)?;
    let child_ids = children_by_parent
        .get(folder_id)
        .cloned()
        .unwrap_or_default();
    let mut sub_folders = Vec::with_capacity(child_ids.len());
    for cid in child_ids {
        if let Some(child) = build_folder_tree(
            &cid,
            folder_map,
            children_by_parent,
            requests_by_folder,
            visited,
        ) {
            sub_folders.push(child);
        }
    }
    let requests = requests_by_folder.remove(folder_id).unwrap_or_default();
    Some(CollectionFolderDto {
        id: raw.id.clone(),
        name: raw.name.clone(),
        folders: sub_folders,
        requests,
        scripts: Some(ScriptConfigDto {
            pre_request: raw.pre_request.clone(),
            post_response: raw.post_response.clone(),
        }),
        auth: crate::repo::collections::parse_auth_json(&raw.auth_json),
    })
}

/// Raw request bodies longer than this many characters are left out of the
/// app's load (`LoadDetail::App`); the app reads one when it needs it
/// (`get_request_raw_body`).
pub const LARGE_REQUEST_BODY_CHARS: i64 = 64 * 1024;

/// How much a workspace load reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoadDetail {
    /// What the app keeps in memory: history entries without their drafts,
    /// and requests without raw bodies over `LARGE_REQUEST_BODY_CHARS`
    /// (`body.raw` is empty and `body.rawOmitted` says which stored request
    /// holds it).
    App,
    /// Everything: exports.
    Full,
}

pub fn load_workspace(conn: &Connection, detail: LoadDetail) -> DbResult<WorkspaceStateDto> {
    let history_limit = clamp_history_limit(get_i64_setting(
        conn,
        KEY_HISTORY_LIMIT,
        DEFAULT_HISTORY_LIMIT,
    )?);
    let active_env_id = get_string_setting(conn, KEY_ACTIVE_ENV_ID)?;
    let active_tab_id = get_string_setting(conn, KEY_ACTIVE_TAB_ID)?;
    let sidebar_section = get_string_setting(conn, KEY_SIDEBAR_SECTION)?
        .unwrap_or_else(|| "collections".to_string());
    let sidebar_expanded_ids = get_string_vec_setting(conn, KEY_SIDEBAR_EXPANDED_IDS)?;
    let response_word_wrap = get_bool_setting(conn, KEY_RESPONSE_WORD_WRAP, true)?;
    let initialized_flag = get_bool_setting(conn, KEY_WORKSPACE_INITIALIZED, false)?;

    let (globals, mut env_vars_map, mut col_vars_map) = load_all_variables(conn)?;

    // 1. Load folders
    let mut folder_stmt = conn.prepare(
        "SELECT id, collection_id, parent_folder_id, name, pre_request_script, post_response_script, auth_json
         FROM folders
         ORDER BY sort_order ASC, rowid ASC",
    )?;
    let folder_rows = folder_stmt.query_map([], |row| {
        Ok(RawFolderRow {
            id: row.get(0)?,
            collection_id: row.get(1)?,
            parent_folder_id: row.get(2)?,
            name: row.get(3)?,
            pre_request: row.get(4)?,
            post_response: row.get(5)?,
            auth_json: row.get(6)?,
        })
    })?;

    let mut folder_map: HashMap<String, RawFolderRow> = HashMap::new();
    let mut root_folders_by_col: HashMap<String, Vec<String>> = HashMap::new();
    let mut children_by_parent: HashMap<String, Vec<String>> = HashMap::new();

    for row in folder_rows {
        let f = row?;
        match &f.parent_folder_id {
            Some(pid) => {
                children_by_parent
                    .entry(pid.clone())
                    .or_default()
                    .push(f.id.clone());
            }
            None => {
                root_folders_by_col
                    .entry(f.collection_id.clone())
                    .or_default()
                    .push(f.id.clone());
            }
        }
        folder_map.insert(f.id.clone(), f);
    }

    // 2. Load requests. SQLite leaves large raw bodies out, so they never
    // cross into Rust or JS: only drafts longer than the limit are parsed, and
    // a CASE evaluates only its chosen branch (no json_extract of invalid JSON).
    let omit_over = match detail {
        LoadDetail::App => LARGE_REQUEST_BODY_CHARS,
        LoadDetail::Full => 0,
    };
    let mut req_stmt = conn.prepare(
        "SELECT id, collection_id, folder_id, name,
                CASE WHEN ?1 > 0 AND LENGTH(draft_json) > ?1 THEN
                  CASE WHEN json_valid(draft_json) THEN
                    CASE WHEN LENGTH(json_extract(draft_json, '$.body.raw')) > ?1 THEN
                      json_set(draft_json, '$.body.raw', '', '$.body.rawOmitted',
                        json_object('length', LENGTH(json_extract(draft_json, '$.body.raw')), 'requestId', id))
                    ELSE draft_json END
                  ELSE draft_json END
                ELSE draft_json END,
                updated_at
         FROM requests
         ORDER BY sort_order ASC, rowid ASC",
    )?;
    let req_rows = req_stmt.query_map(params![omit_over], |row| {
        let draft_raw: String = row.get(4)?;
        let draft = serde_json::from_str(&draft_raw).unwrap_or_else(|_| serde_json::json!({}));
        Ok((
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            CollectionRequestItemDto {
                id: row.get(0)?,
                name: row.get(3)?,
                draft,
                updated_at: row.get(5)?,
            },
        ))
    })?;

    let mut root_requests_by_col: HashMap<String, Vec<CollectionRequestItemDto>> = HashMap::new();
    let mut requests_by_folder: HashMap<String, Vec<CollectionRequestItemDto>> = HashMap::new();

    for row in req_rows {
        let (col_id, folder_id, item) = row?;
        match folder_id {
            Some(fid) => requests_by_folder.entry(fid).or_default().push(item),
            None => root_requests_by_col.entry(col_id).or_default().push(item),
        }
    }

    // 3. Load collections and assemble trees
    let mut col_stmt = conn.prepare(
        "SELECT id, name, description, pre_request_script, post_response_script, created_at, updated_at, auth_json
         FROM collections
         ORDER BY sort_order ASC, created_at ASC, rowid ASC",
    )?;
    let col_rows = col_stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, i64>(5)?,
            row.get::<_, i64>(6)?,
            row.get::<_, String>(7)?,
        ))
    })?;

    let mut collections = Vec::new();
    let mut visited = HashSet::new();
    for row in col_rows {
        let (id, name, description, pre_request, post_response, created_at, updated_at, auth_text) = row?;
        let root_folder_ids = root_folders_by_col.remove(&id).unwrap_or_default();
        let mut folders = Vec::with_capacity(root_folder_ids.len());
        for fid in root_folder_ids {
            if let Some(tree) = build_folder_tree(
                &fid,
                &folder_map,
                &children_by_parent,
                &mut requests_by_folder,
                &mut visited,
            ) {
                folders.push(tree);
            }
        }
        let requests = root_requests_by_col.remove(&id).unwrap_or_default();
        let variables = col_vars_map.remove(&id).unwrap_or_default();

        collections.push(CollectionDto {
            id,
            name,
            description,
            folders,
            requests,
            scripts: Some(ScriptConfigDto {
                pre_request,
                post_response,
            }),
            variables: Some(variables),
            auth: crate::repo::collections::parse_auth_json(&auth_text),
            created_at,
            updated_at,
        });
    }

    // 4. Load environments
    let mut env_stmt = conn.prepare(
        "SELECT id, name, updated_at
         FROM environments
         ORDER BY sort_order ASC, updated_at ASC, rowid ASC",
    )?;
    let env_rows = env_stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, i64>(2)?,
        ))
    })?;
    let mut environments = Vec::new();
    for row in env_rows {
        let (id, name, updated_at) = row?;
        let variables = env_vars_map.remove(&id).unwrap_or_default();
        environments.push(EnvironmentDto {
            id,
            name,
            variables,
            updated_at,
        });
    }

    // 5. Load history & session tabs
    let history = match detail {
        LoadDetail::App => load_history_summaries(conn, history_limit)?,
        LoadDetail::Full => load_history(conn, history_limit)?,
    };
    let tabs = load_session_tabs(conn)?;

    let initialized = initialized_flag
        || !collections.is_empty()
        || !environments.is_empty()
        || !history.is_empty()
        || !globals.is_empty();

    Ok(WorkspaceStateDto {
        initialized,
        collections,
        history,
        environments,
        active_env_id,
        globals,
        tabs,
        active_tab_id,
        sidebar_section,
        sidebar_expanded_ids,
        response_word_wrap,
        history_limit,
    })
}

fn write_workspace_in_conn(
    conn: &Connection,
    state: &WorkspaceStateDto,
    include_session: bool,
) -> DbResult<()> {
    // Bodies the app loaded without go back with their requests: read them
    // before the rows are deleted.
    let bodies = OmittedBodies::read_for(conn, &state.collections.iter().collect::<Vec<_>>())?;
    conn.execute("DELETE FROM requests", [])?;
    conn.execute("DELETE FROM folders", [])?;
    conn.execute("DELETE FROM collections", [])?;
    conn.execute("DELETE FROM environments", [])?;
    conn.execute("DELETE FROM variables", [])?;

    for (idx, col) in state.collections.iter().enumerate() {
        upsert_collection_tree_with_bodies(conn, col, idx as i64, &bodies)?;
    }

    for (idx, env) in state.environments.iter().enumerate() {
        upsert_environment_in_conn(conn, env, idx as i64, true)?;
    }

    replace_variables_in_conn(conn, "global", "", &state.globals)?;

    // History: entries left out go; the rest keep their stored drafts unless
    // they bring one (the app holds summaries and sends them back so).
    let safe_limit = clamp_history_limit(state.history_limit);
    let keep: Vec<&str> = state.history.iter().map(|h| h.id.as_str()).collect();
    retain_history_in_conn(conn, &keep)?;
    for entry in &state.history {
        insert_history_in_conn(conn, entry)?;
    }
    prune_history_in_conn(conn, safe_limit)?;

    if include_session && !state.tabs.is_empty() {
        save_session_in_conn(conn, &state.tabs, state.active_tab_id.as_deref())?;
    }

    let active_env_json = serde_json::to_string(&state.active_env_id)?;
    set_setting(conn, KEY_ACTIVE_ENV_ID, &active_env_json)?;

    let sidebar_json = serde_json::to_string(&state.sidebar_section)?;
    set_setting(conn, KEY_SIDEBAR_SECTION, &sidebar_json)?;

    let sidebar_expanded_json = serde_json::to_string(&state.sidebar_expanded_ids)?;
    set_setting(conn, KEY_SIDEBAR_EXPANDED_IDS, &sidebar_expanded_json)?;

    let wrap_json = serde_json::to_string(&state.response_word_wrap)?;
    set_setting(conn, KEY_RESPONSE_WORD_WRAP, &wrap_json)?;

    let limit_json = serde_json::to_string(&safe_limit)?;
    set_setting(conn, KEY_HISTORY_LIMIT, &limit_json)?;

    mark_workspace_initialized(conn)?;
    Ok(())
}

pub fn seed_workspace(conn: &mut Connection, state: &WorkspaceStateDto) -> DbResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let already_init = get_bool_setting(&tx, KEY_WORKSPACE_INITIALIZED, false)?;
    let col_count: i64 =
        tx.query_row("SELECT COUNT(*) FROM collections", [], |row| row.get(0))?;
    let env_count: i64 =
        tx.query_row("SELECT COUNT(*) FROM environments", [], |row| row.get(0))?;

    if already_init || col_count > 0 || env_count > 0 {
        tx.commit()?;
        return Ok(());
    }

    write_workspace_in_conn(&tx, state, true)?;
    tx.commit()?;
    Ok(())
}

pub fn replace_workspace(conn: &mut Connection, state: &WorkspaceStateDto) -> DbResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    write_workspace_in_conn(&tx, state, !state.tabs.is_empty())?;
    tx.commit()?;
    Ok(())
}
