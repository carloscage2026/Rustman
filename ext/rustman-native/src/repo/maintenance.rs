use std::path::Path;
use std::time::Duration;

use rusqlite::Connection;
use rusqlite::backup::Backup;

use crate::db::is_memory_path;
use crate::error::{DbError, DbResult};
use crate::repo::bootstrap::{HistoryDetail, load_workspace};
use crate::repo::settings::{KEY_HISTORY_LIMIT, get_i64_setting};
use crate::types::{
    DEFAULT_HISTORY_LIMIT, DatabaseBackupResultDto, DatabaseCountsDto, DatabaseIntegrityReportDto,
    DatabaseStatusDto, DatabaseVacuumResultDto, clamp_history_limit, now_millis,
};

fn file_size_or_zero(path: &Path) -> i64 {
    std::fs::metadata(path)
        .map(|m| m.len() as i64)
        .unwrap_or(0)
}

fn wal_file_path(db_path: &str) -> String {
    format!("{db_path}-wal")
}

fn count_table(conn: &Connection, table: &str) -> DbResult<i64> {
    let sql = format!("SELECT COUNT(*) FROM {table}");
    let count: i64 = conn.query_row(&sql, [], |row| row.get(0))?;
    Ok(count)
}

pub fn get_status(conn: &Connection, db_path: &str) -> DbResult<DatabaseStatusDto> {
    let schema_version: i64 =
        conn.query_row("PRAGMA user_version;", [], |row| row.get(0))?;
    let journal_mode: String =
        conn.query_row("PRAGMA journal_mode;", [], |row| row.get(0))?;
    let page_count: i64 =
        conn.query_row("PRAGMA page_count;", [], |row| row.get(0))?;
    let page_size: i64 =
        conn.query_row("PRAGMA page_size;", [], |row| row.get(0))?;
    let freelist_count: i64 =
        conn.query_row("PRAGMA freelist_count;", [], |row| row.get(0))?;

    let is_mem = is_memory_path(db_path);
    let (db_size_bytes, wal_size_bytes) = if is_mem {
        (page_count.saturating_mul(page_size), 0)
    } else {
        (
            file_size_or_zero(Path::new(db_path)),
            file_size_or_zero(Path::new(&wal_file_path(db_path))),
        )
    };

    let history_limit = clamp_history_limit(get_i64_setting(
        conn,
        KEY_HISTORY_LIMIT,
        DEFAULT_HISTORY_LIMIT,
    )?);

    let counts = DatabaseCountsDto {
        collections: count_table(conn, "collections")?,
        folders: count_table(conn, "folders")?,
        requests: count_table(conn, "requests")?,
        environments: count_table(conn, "environments")?,
        variables: count_table(conn, "variables")?,
        history: count_table(conn, "history_entries")?,
        session_tabs: count_table(conn, "session_tabs")?,
        scenarios: count_table(conn, "scenarios")?,
        data_files: count_table(conn, "data_files")?,
        run_reports: count_table(conn, "run_reports")?,
        run_steps: count_table(conn, "run_step_results")?,
        schedules: count_table(conn, "schedules")?,
        load_tests: count_table(conn, "load_tests")?,
        load_runs: count_table(conn, "load_test_runs")?,
    };

    Ok(DatabaseStatusDto {
        db_path: db_path.to_string(),
        backend: "sqlite".to_string(),
        schema_version,
        journal_mode: journal_mode.to_uppercase(),
        db_size_bytes,
        wal_size_bytes,
        page_count,
        page_size,
        freelist_count,
        history_limit,
        counts,
    })
}

pub fn check_integrity(conn: &Connection) -> DbResult<DatabaseIntegrityReportDto> {
    let mut stmt = conn.prepare("PRAGMA integrity_check;")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut messages = Vec::new();
    for row in rows {
        messages.push(row?);
    }

    let mut fk_stmt = conn.prepare("PRAGMA foreign_key_check;")?;
    let fk_rows = fk_stmt.query_map([], |row| {
        let table: String = row.get(0)?;
        let rowid: i64 = row.get(1)?;
        let parent: String = row.get(2)?;
        Ok(format!("FK violation in {table} (rowid={rowid}) -> {parent}"))
    })?;
    let mut fk_violations = 0_i64;
    for row in fk_rows {
        fk_violations += 1;
        messages.push(row?);
    }

    let integrity_ok = messages.len() == 1 && messages[0].eq_ignore_ascii_case("ok");
    let ok = integrity_ok && fk_violations == 0;

    Ok(DatabaseIntegrityReportDto {
        ok,
        messages,
        foreign_key_violations: fk_violations,
        checked_at: now_millis(),
    })
}

pub fn backup_database(
    src_conn: &Connection,
    target_path: &str,
) -> DbResult<DatabaseBackupResultDto> {
    let trimmed = target_path.trim();
    if trimmed.is_empty() {
        return Err(DbError::InvalidInput("Backup target path must not be empty".into()));
    }
    let out_path = Path::new(trimmed);
    if let Some(parent) = out_path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }

    // Use a temporary path and atomically rename on completion
    let tmp_path_str = format!("{trimmed}.tmp");
    let tmp_path = Path::new(&tmp_path_str);
    if tmp_path.exists() {
        let _ = std::fs::remove_file(tmp_path);
    }

    {
        let mut dst_conn = Connection::open(tmp_path)?;
        let backup = Backup::new(src_conn, &mut dst_conn)?;
        backup.run_to_completion(100, Duration::from_millis(5), None)?;
    }

    if let Err(_) = std::fs::rename(tmp_path, out_path) {
        std::fs::copy(tmp_path, out_path)?;
        let _ = std::fs::remove_file(tmp_path);
    }

    let size_bytes = file_size_or_zero(out_path);
    Ok(DatabaseBackupResultDto {
        path: trimmed.to_string(),
        size_bytes,
        created_at: now_millis(),
    })
}

pub fn export_workspace_json(
    conn: &Connection,
    target_path: &str,
) -> DbResult<DatabaseBackupResultDto> {
    let trimmed = target_path.trim();
    if trimmed.is_empty() {
        return Err(DbError::InvalidInput("Export target path must not be empty".into()));
    }
    let out_path = Path::new(trimmed);
    if let Some(parent) = out_path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }

    let snapshot = load_workspace(conn, HistoryDetail::Full)?;
    let mut value = serde_json::to_value(&snapshot)?;
    if let Some(obj) = value.as_object_mut() {
        // Tests, schedules and load tests go along; run reports and load test
        // results stay out (export them one by one).
        obj.insert("scenarios".into(), serde_json::Value::Array(crate::repo::testing::list_scenarios(conn)?));
        obj.insert("schedules".into(), serde_json::Value::Array(crate::repo::testing::list_schedules(conn)?));
        obj.insert("loadTests".into(), serde_json::Value::Array(crate::repo::testing::list_load_tests(conn)?));
        let mut files = Vec::new();
        for info in crate::repo::testing::list_data_files(conn)? {
            if let Some(file) = crate::repo::testing::get_data_file(conn, &info.id)? {
                files.push(serde_json::to_value(file)?);
            }
        }
        obj.insert("dataFiles".into(), serde_json::Value::Array(files));
    }
    let json = serde_json::to_string_pretty(&value)?;
    let tmp_path_str = format!("{trimmed}.tmp");
    let tmp_path = Path::new(&tmp_path_str);

    std::fs::write(tmp_path, json.as_bytes())?;
    if let Err(_) = std::fs::rename(tmp_path, out_path) {
        std::fs::write(out_path, json.as_bytes())?;
        let _ = std::fs::remove_file(tmp_path);
    }

    let size_bytes = file_size_or_zero(out_path);
    Ok(DatabaseBackupResultDto {
        path: trimmed.to_string(),
        size_bytes,
        created_at: now_millis(),
    })
}

pub fn vacuum_database(conn: &Connection, db_path: &str) -> DbResult<DatabaseVacuumResultDto> {
    let before = get_status(conn, db_path)?;
    let before_bytes = before.db_size_bytes.saturating_add(before.wal_size_bytes);

    if !is_memory_path(db_path) {
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }
    conn.execute_batch("VACUUM;")?;
    if !is_memory_path(db_path) {
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }

    let after = get_status(conn, db_path)?;
    let after_bytes = after.db_size_bytes.saturating_add(after.wal_size_bytes);
    let reclaimed_bytes = before_bytes.saturating_sub(after_bytes);

    Ok(DatabaseVacuumResultDto {
        before_bytes,
        after_bytes,
        reclaimed_bytes,
        completed_at: now_millis(),
    })
}
