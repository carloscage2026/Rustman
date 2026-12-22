//! Scenarios, data files and run reports (schema v3).
//!
//! Rows keep the fields queries filter or sort by in columns and the rest as
//! JSON the TypeScript side owns. Run tables reference collections and
//! requests by id only (with names copied), so replacing a collection tree
//! never deletes reports.

use std::path::Path;

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{DbError, DbResult};
use crate::report::{ReportFormat, ReportRenderer};

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn string_field(value: &Value, key: &str) -> DbResult<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| DbError::InvalidInput(format!("missing \"{key}\"")))
}

// --- Scenarios ---------------------------------------------------------------

pub fn list_scenarios(conn: &Connection) -> DbResult<Vec<Value>> {
    let mut stmt = conn.prepare("SELECT data_json FROM scenarios ORDER BY sort_order ASC, rowid ASC")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut out = Vec::new();
    for row in rows {
        if let Ok(value) = serde_json::from_str(&row?) {
            out.push(value);
        }
    }
    Ok(out)
}

pub fn upsert_scenario(conn: &Connection, scenario: &Value, sort_order: i64) -> DbResult<()> {
    conn.execute(
        "INSERT INTO scenarios (id, name, data_json, sort_order, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, data_json = excluded.data_json,
            sort_order = excluded.sort_order, updated_at = excluded.updated_at",
        params![
            string_field(scenario, "id")?,
            string_field(scenario, "name").unwrap_or_default(),
            scenario.to_string(),
            sort_order,
            now_millis(),
        ],
    )?;
    Ok(())
}

pub fn delete_scenario(conn: &Connection, id: &str) -> DbResult<()> {
    conn.execute("DELETE FROM scenarios WHERE id = ?1", params![id])?;
    Ok(())
}

// --- Schedules ------------------------------------------------------------------

pub fn list_schedules(conn: &Connection) -> DbResult<Vec<Value>> {
    let mut stmt = conn.prepare("SELECT data_json FROM schedules ORDER BY sort_order ASC, rowid ASC")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut out = Vec::new();
    for row in rows {
        if let Ok(value) = serde_json::from_str(&row?) {
            out.push(value);
        }
    }
    Ok(out)
}

pub fn upsert_schedule(conn: &Connection, schedule: &Value, sort_order: i64) -> DbResult<()> {
    conn.execute(
        "INSERT INTO schedules (id, name, enabled, next_run_at, data_json, sort_order, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, enabled = excluded.enabled,
            next_run_at = excluded.next_run_at, data_json = excluded.data_json,
            sort_order = excluded.sort_order, updated_at = excluded.updated_at",
        params![
            string_field(schedule, "id")?,
            string_field(schedule, "name").unwrap_or_default(),
            schedule.get("enabled").and_then(Value::as_bool).unwrap_or(false) as i64,
            schedule.get("nextRunAt").and_then(Value::as_i64),
            schedule.to_string(),
            sort_order,
            now_millis(),
        ],
    )?;
    Ok(())
}

pub fn delete_schedule(conn: &Connection, id: &str) -> DbResult<()> {
    conn.execute("DELETE FROM schedules WHERE id = ?1", params![id])?;
    Ok(())
}

// --- Load tests -------------------------------------------------------------------

pub fn list_load_tests(conn: &Connection) -> DbResult<Vec<Value>> {
    let mut stmt = conn.prepare("SELECT data_json FROM load_tests ORDER BY sort_order ASC, rowid ASC")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut out = Vec::new();
    for row in rows {
        if let Ok(value) = serde_json::from_str(&row?) {
            out.push(value);
        }
    }
    Ok(out)
}

pub fn upsert_load_test(conn: &Connection, test: &Value, sort_order: i64) -> DbResult<()> {
    conn.execute(
        "INSERT INTO load_tests (id, name, data_json, sort_order, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, data_json = excluded.data_json,
            sort_order = excluded.sort_order, updated_at = excluded.updated_at",
        params![
            string_field(test, "id")?,
            string_field(test, "name").unwrap_or_default(),
            test.to_string(),
            sort_order,
            now_millis(),
        ],
    )?;
    Ok(())
}

pub fn delete_load_test(conn: &Connection, id: &str) -> DbResult<()> {
    conn.execute("DELETE FROM load_test_runs WHERE test_id = ?1", params![id])?;
    conn.execute("DELETE FROM load_tests WHERE id = ?1", params![id])?;
    Ok(())
}

/// Saves a finished run: `summary` (listed) and `data` (the whole result, read one at a time).
pub fn save_load_test_run(conn: &Connection, summary: &Value, data: &Value) -> DbResult<()> {
    conn.execute(
        "INSERT OR REPLACE INTO load_test_runs (id, test_id, started_at, status, summary_json, data_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            string_field(summary, "id")?,
            string_field(summary, "testId")?,
            summary.get("startedAt").and_then(Value::as_i64).unwrap_or_else(now_millis),
            string_field(summary, "status").unwrap_or_else(|_| "finished".into()),
            summary.to_string(),
            data.to_string(),
        ],
    )?;
    Ok(())
}

/// Summaries of a test's runs (or every test's), newest first.
pub fn list_load_test_runs(conn: &Connection, test_id: Option<&str>, limit: i64) -> DbResult<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT summary_json FROM load_test_runs WHERE (?1 IS NULL OR test_id = ?1)
         ORDER BY started_at DESC, rowid DESC LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![test_id, limit.clamp(1, 1000)], |row| row.get::<_, String>(0))?;
    let mut out = Vec::new();
    for row in rows {
        if let Ok(value) = serde_json::from_str(&row?) {
            out.push(value);
        }
    }
    Ok(out)
}

pub fn get_load_test_run(conn: &Connection, id: &str) -> DbResult<Option<Value>> {
    let text: Option<String> = conn
        .query_row("SELECT data_json FROM load_test_runs WHERE id = ?1", params![id], |row| row.get(0))
        .optional()?;
    Ok(text.and_then(|t| serde_json::from_str(&t).ok()))
}

pub fn delete_load_test_run(conn: &Connection, id: &str) -> DbResult<()> {
    conn.execute("DELETE FROM load_test_runs WHERE id = ?1", params![id])?;
    Ok(())
}

// --- Data files ---------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataFileDto {
    pub id: String,
    pub name: String,
    pub format: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default)]
    pub row_count: i64,
    #[serde(default)]
    pub size_bytes: i64,
    #[serde(default)]
    pub created_at: i64,
}

pub fn list_data_files(conn: &Connection) -> DbResult<Vec<DataFileDto>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, format, row_count, size_bytes, created_at FROM data_files ORDER BY created_at DESC, rowid DESC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(DataFileDto {
            id: row.get(0)?,
            name: row.get(1)?,
            format: row.get(2)?,
            content: None,
            row_count: row.get(3)?,
            size_bytes: row.get(4)?,
            created_at: row.get(5)?,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub fn get_data_file(conn: &Connection, id: &str) -> DbResult<Option<DataFileDto>> {
    Ok(conn
        .query_row(
            "SELECT id, name, format, content, row_count, size_bytes, created_at FROM data_files WHERE id = ?1",
            params![id],
            |row| {
                Ok(DataFileDto {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    format: row.get(2)?,
                    content: Some(row.get(3)?),
                    row_count: row.get(4)?,
                    size_bytes: row.get(5)?,
                    created_at: row.get(6)?,
                })
            },
        )
        .optional()?)
}

pub fn upsert_data_file(conn: &Connection, file: &DataFileDto) -> DbResult<()> {
    conn.execute(
        "INSERT INTO data_files (id, name, format, content, row_count, size_bytes, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, format = excluded.format, content = excluded.content,
            row_count = excluded.row_count, size_bytes = excluded.size_bytes",
        params![
            file.id,
            file.name,
            file.format,
            file.content.as_deref().unwrap_or(""),
            file.row_count,
            file.size_bytes,
            if file.created_at > 0 { file.created_at } else { now_millis() },
        ],
    )?;
    Ok(())
}

pub fn delete_data_file(conn: &Connection, id: &str) -> DbResult<()> {
    conn.execute("DELETE FROM data_files WHERE id = ?1", params![id])?;
    Ok(())
}

// --- Run reports ----------------------------------------------------------------

/// Inserts or updates a report (its row is written when a run starts and again when it ends).
pub fn save_run_report(conn: &Connection, report: &Value) -> DbResult<()> {
    let int = |key: &str| report.get(key).and_then(Value::as_i64);
    conn.execute(
        "INSERT INTO run_reports (id, source_kind, source_id, source_name, trigger_kind, schedule_id, status, started_at, finished_at, data_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, finished_at = excluded.finished_at,
            source_name = excluded.source_name, data_json = excluded.data_json",
        params![
            string_field(report, "id")?,
            string_field(report, "sourceKind")?,
            string_field(report, "sourceId").unwrap_or_default(),
            string_field(report, "sourceName").unwrap_or_default(),
            string_field(report, "trigger").unwrap_or_else(|_| "manual".into()),
            report.get("scheduleId").and_then(Value::as_str),
            string_field(report, "status")?,
            int("startedAt").unwrap_or_else(now_millis),
            int("finishedAt"),
            report.to_string(),
        ],
    )?;
    Ok(())
}

/// Appends step results; `detail` (request/response snapshot) goes to its own column.
pub fn append_run_steps(conn: &mut Connection, run_id: &str, steps: &[Value]) -> DbResult<()> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    {
        let mut stmt = tx.prepare(
            "INSERT OR REPLACE INTO run_step_results (run_id, seq, outcome, iteration, data_json, detail_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )?;
        for step in steps {
            let mut data = step.clone();
            let detail = data.as_object_mut().and_then(|o| o.remove("detail"));
            stmt.execute(params![
                run_id,
                data.get("seq").and_then(Value::as_i64).unwrap_or(0),
                data.get("outcome").and_then(Value::as_str).unwrap_or("error"),
                data.get("iteration").and_then(Value::as_i64).unwrap_or(0),
                data.to_string(),
                detail.filter(|d| !d.is_null()).map(|d| d.to_string()),
            ])?;
        }
    }
    tx.commit()?;
    Ok(())
}

pub fn list_run_reports(
    conn: &Connection,
    limit: i64,
    offset: i64,
    source_kind: Option<&str>,
    source_id: Option<&str>,
) -> DbResult<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT data_json FROM run_reports
         WHERE (?1 IS NULL OR source_kind = ?1) AND (?2 IS NULL OR source_id = ?2)
         ORDER BY started_at DESC, rowid DESC LIMIT ?3 OFFSET ?4",
    )?;
    let rows = stmt.query_map(params![source_kind, source_id, limit.clamp(1, 1000), offset.max(0)], |row| {
        row.get::<_, String>(0)
    })?;
    let mut out = Vec::new();
    for row in rows {
        if let Ok(value) = serde_json::from_str(&row?) {
            out.push(value);
        }
    }
    Ok(out)
}

pub fn get_run_report(conn: &Connection, id: &str) -> DbResult<Option<Value>> {
    let text: Option<String> = conn
        .query_row("SELECT data_json FROM run_reports WHERE id = ?1", params![id], |row| row.get(0))
        .optional()?;
    Ok(text.and_then(|t| serde_json::from_str(&t).ok()))
}

pub fn list_run_steps(
    conn: &Connection,
    run_id: &str,
    offset: i64,
    limit: i64,
    only_failed: bool,
    iteration: Option<i64>,
    with_detail: bool,
) -> DbResult<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT data_json, detail_json FROM run_step_results
         WHERE run_id = ?1 AND (?2 = 0 OR outcome IN ('failed', 'error')) AND (?3 IS NULL OR iteration = ?3)
         ORDER BY seq ASC LIMIT ?4 OFFSET ?5",
    )?;
    let rows = stmt.query_map(
        params![run_id, only_failed as i64, iteration, limit.clamp(1, 100_000), offset.max(0)],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
    )?;
    let mut out = Vec::new();
    for row in rows {
        let (data, detail) = row?;
        let Ok(mut value) = serde_json::from_str::<Value>(&data) else { continue };
        if with_detail
            && let (Some(detail), Some(obj)) = (detail, value.as_object_mut())
            && let Ok(parsed) = serde_json::from_str::<Value>(&detail)
        {
            obj.insert("detail".into(), parsed);
        }
        out.push(value);
    }
    Ok(out)
}

pub fn get_run_step_detail(conn: &Connection, run_id: &str, seq: i64) -> DbResult<Option<Value>> {
    let text: Option<Option<String>> = conn
        .query_row(
            "SELECT detail_json FROM run_step_results WHERE run_id = ?1 AND seq = ?2",
            params![run_id, seq],
            |row| row.get(0),
        )
        .optional()?;
    Ok(text.flatten().and_then(|t| serde_json::from_str(&t).ok()))
}

pub fn delete_run_report(conn: &Connection, id: &str) -> DbResult<()> {
    conn.execute("DELETE FROM run_reports WHERE id = ?1", params![id])?;
    Ok(())
}

/// Keeps the newest `keep` reports; returns how many were deleted.
pub fn prune_run_reports(conn: &Connection, keep: i64) -> DbResult<i64> {
    let deleted = conn.execute(
        "DELETE FROM run_reports WHERE id NOT IN (
            SELECT id FROM run_reports ORDER BY started_at DESC, rowid DESC LIMIT ?1
         )",
        params![keep.max(1)],
    )?;
    Ok(deleted as i64)
}

pub fn clear_run_reports(conn: &Connection) -> DbResult<()> {
    conn.execute("DELETE FROM run_reports", [])?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportExportDto {
    pub path: String,
    pub size_bytes: i64,
}

const EXPORT_PAGE: i64 = 500;

/// Writes a report and all its steps (details included) to `target_path`, a page of steps at a time.
pub fn export_run_report(
    conn: &Connection,
    run_id: &str,
    format: ReportFormat,
    target_path: &str,
) -> DbResult<ReportExportDto> {
    let trimmed = target_path.trim();
    if trimmed.is_empty() {
        return Err(DbError::InvalidInput("Export target path must not be empty".into()));
    }
    let report = get_run_report(conn, run_id)?
        .ok_or_else(|| DbError::InvalidInput(format!("Run report \"{run_id}\" not found")))?;
    let out_path = Path::new(trimmed);
    if let Some(parent) = out_path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    let tmp_path = format!("{trimmed}.tmp");
    let write = || -> DbResult<()> {
        let file = std::fs::File::create(&tmp_path)?;
        let mut renderer = ReportRenderer::new(format, &report, std::io::BufWriter::new(file))?;
        let mut offset = 0;
        loop {
            let page = list_run_steps(conn, run_id, offset, EXPORT_PAGE, false, None, true)?;
            if page.is_empty() {
                break;
            }
            for step in &page {
                renderer.push_step(step)?;
            }
            offset += page.len() as i64;
        }
        let writer = renderer.finish()?;
        writer.into_inner().map_err(|e| e.into_error())?.sync_all()?;
        Ok(())
    };
    if let Err(err) = write() {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }
    std::fs::rename(&tmp_path, out_path)?;
    let size_bytes = std::fs::metadata(out_path).map(|m| m.len() as i64).unwrap_or(0);
    Ok(ReportExportDto { path: trimmed.to_string(), size_bytes })
}
