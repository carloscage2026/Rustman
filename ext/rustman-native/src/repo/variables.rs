use std::collections::HashMap;

use rusqlite::{Connection, TransactionBehavior, params};

use crate::error::{DbError, DbResult};
use crate::repo::settings::{KEY_ACTIVE_ENV_ID, get_string_setting, mark_workspace_initialized, set_setting};
use crate::types::{EnvVariableDto, EnvironmentDto};

pub fn validate_scope_type(scope_type: &str) -> DbResult<()> {
    match scope_type {
        "global" | "environment" | "collection" => Ok(()),
        other => Err(DbError::InvalidInput(format!(
            "Unsupported variable scope_type: {other}"
        ))),
    }
}

pub fn replace_variables_in_conn(
    conn: &Connection,
    scope_type: &str,
    scope_id: &str,
    vars: &[EnvVariableDto],
) -> DbResult<()> {
    validate_scope_type(scope_type)?;
    let effective_scope_id = if scope_type == "global" { "" } else { scope_id };
    conn.execute(
        "DELETE FROM variables WHERE scope_type = ?1 AND scope_id = ?2",
        params![scope_type, effective_scope_id],
    )?;

    let mut stmt = conn.prepare(
        "INSERT INTO variables (id, scope_type, scope_id, var_key, var_value, enabled, secret, sort_order)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(id) DO UPDATE SET
           scope_type = excluded.scope_type,
           scope_id = excluded.scope_id,
           var_key = excluded.var_key,
           var_value = excluded.var_value,
           enabled = excluded.enabled,
           secret = excluded.secret,
           sort_order = excluded.sort_order",
    )?;

    for (idx, v) in vars.iter().enumerate() {
        stmt.execute(params![
            v.id,
            scope_type,
            effective_scope_id,
            v.key,
            v.value,
            if v.enabled { 1_i64 } else { 0_i64 },
            if v.secret { 1_i64 } else { 0_i64 },
            idx as i64,
        ])?;
    }
    Ok(())
}

pub fn delete_variables_for_scope_in_conn(
    conn: &Connection,
    scope_type: &str,
    scope_id: &str,
) -> DbResult<()> {
    validate_scope_type(scope_type)?;
    let effective_scope_id = if scope_type == "global" { "" } else { scope_id };
    conn.execute(
        "DELETE FROM variables WHERE scope_type = ?1 AND scope_id = ?2",
        params![scope_type, effective_scope_id],
    )?;
    Ok(())
}

pub fn load_all_variables(
    conn: &Connection,
) -> DbResult<(
    Vec<EnvVariableDto>,
    HashMap<String, Vec<EnvVariableDto>>,
    HashMap<String, Vec<EnvVariableDto>>,
)> {
    let mut stmt = conn.prepare(
        "SELECT id, scope_type, scope_id, var_key, var_value, enabled, secret
         FROM variables
         ORDER BY sort_order ASC, rowid ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            EnvVariableDto {
                id: row.get(0)?,
                key: row.get(3)?,
                value: row.get(4)?,
                enabled: row.get::<_, i64>(5)? != 0,
                secret: row.get::<_, i64>(6)? != 0,
            },
        ))
    })?;

    let mut globals = Vec::new();
    let mut by_env: HashMap<String, Vec<EnvVariableDto>> = HashMap::new();
    let mut by_col: HashMap<String, Vec<EnvVariableDto>> = HashMap::new();

    for row in rows {
        let (scope_type, scope_id, var) = row?;
        match scope_type.as_str() {
            "global" => globals.push(var),
            "environment" => by_env.entry(scope_id).or_default().push(var),
            "collection" => by_col.entry(scope_id).or_default().push(var),
            _ => {}
        }
    }

    Ok((globals, by_env, by_col))
}

pub fn upsert_environment_in_conn(
    conn: &Connection,
    env: &EnvironmentDto,
    sort_order: i64,
    replace_vars: bool,
) -> DbResult<()> {
    conn.execute(
        "INSERT INTO environments (id, name, sort_order, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           sort_order = excluded.sort_order,
           updated_at = excluded.updated_at",
        params![env.id, env.name, sort_order, env.updated_at],
    )?;

    if replace_vars {
        replace_variables_in_conn(conn, "environment", &env.id, &env.variables)?;
    }
    Ok(())
}

pub fn upsert_environment(
    conn: &mut Connection,
    env: &EnvironmentDto,
    sort_order: i64,
) -> DbResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    upsert_environment_in_conn(&tx, env, sort_order, true)?;
    mark_workspace_initialized(&tx)?;
    tx.commit()?;
    Ok(())
}

pub fn delete_environment(conn: &mut Connection, env_id: &str) -> DbResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    delete_variables_for_scope_in_conn(&tx, "environment", env_id)?;
    tx.execute("DELETE FROM environments WHERE id = ?1", params![env_id])?;
    if get_string_setting(&tx, KEY_ACTIVE_ENV_ID)?.as_deref() == Some(env_id) {
        set_setting(&tx, KEY_ACTIVE_ENV_ID, "null")?;
    }
    mark_workspace_initialized(&tx)?;
    tx.commit()?;
    Ok(())
}

pub fn replace_variables(
    conn: &mut Connection,
    scope_type: &str,
    scope_id: &str,
    vars: &[EnvVariableDto],
) -> DbResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    replace_variables_in_conn(&tx, scope_type, scope_id, vars)?;
    mark_workspace_initialized(&tx)?;
    tx.commit()?;
    Ok(())
}
