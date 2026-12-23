use nsh_core::prelude::*;

mod actor;
mod auth;
mod body;
mod checks;
mod db;
mod error;
mod http;
mod load;
#[cfg(target_os = "macos")]
mod macos13;
mod repo;
mod report;
mod schema;
mod types;

use crate::actor::run_db;
use crate::error::DbError;
use crate::types::{
    CollectionDto, CollectionFolderDto, CollectionRequestItemDto, EnvVariableDto, EnvironmentDto,
    HistoryEntryDto, PersistedSessionTabDto, WorkspaceStateDto,
};

fn map_err(err: DbError) -> String {
    err.to_string()
}

/// Embedded SQLite persistence module for Rustman.
#[module]
pub struct SqliteStore;

#[module]
impl SqliteStore {
    /// Opens or initializes the SQLite database at `db_path` and returns its JSON status.
    pub async fn open(db_path: String) -> Result<String, String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            let status = repo::maintenance::get_status(conn, &db_path)?;
            Ok(serde_json::to_string(&status)?)
        })
        .await
        .map_err(map_err)
    }

    /// Closes a cached SQLite connection (or all connections when `db_path` is omitted).
    pub async fn close(db_path: Option<String>) -> Result<(), String> {
        run_db(move |reg| {
            reg.close(db_path.as_deref());
            Ok(())
        })
        .await
        .map_err(map_err)
    }

    /// Loads the normalized workspace state (collections, envs, globals, session tabs, settings)
    /// as the app keeps it: history entries without their drafts (`get_history_entry` reads one),
    /// and requests without raw bodies over 64 KB (`get_request_raw_body` reads one).
    pub async fn load_workspace(db_path: String) -> Result<String, String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            let state = repo::bootstrap::load_workspace(conn, repo::bootstrap::LoadDetail::App)?;
            Ok(serde_json::to_string(&state)?)
        })
        .await
        .map_err(map_err)
    }

    /// Reads the raw body the workspace load left out of request `request_id`
    /// (`body.rawOmitted`), as it is stored; `null` when the request or its body is gone.
    pub async fn get_request_raw_body(db_path: String, request_id: String) -> Result<Option<String>, String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            repo::collections::stored_raw_body(conn, &request_id)
        })
        .await
        .map_err(map_err)
    }

    /// Reads one history entry with the request it sent, as JSON (`null` when none has `entry_id`).
    pub async fn get_history_entry(db_path: String, entry_id: String) -> Result<String, String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            let entry = repo::history::get_history_entry(conn, &entry_id)?;
            Ok(serde_json::to_string(&entry)?)
        })
        .await
        .map_err(map_err)
    }

    /// Seeds a fresh, uninitialized workspace database atomically (no-op if already initialized).
    pub async fn seed_workspace(db_path: String, payload_json: String) -> Result<(), String> {
        run_db(move |reg| {
            let state: WorkspaceStateDto = serde_json::from_str(&payload_json)?;
            let conn = reg.get_or_open(&db_path)?;
            repo::bootstrap::seed_workspace(conn, &state)
        })
        .await
        .map_err(map_err)
    }

    /// Replaces workspace entities inside a single transaction (used by bulk migration).
    pub async fn replace_workspace(db_path: String, payload_json: String) -> Result<(), String> {
        run_db(move |reg| {
            let state: WorkspaceStateDto = serde_json::from_str(&payload_json)?;
            let conn = reg.get_or_open(&db_path)?;
            repo::bootstrap::replace_workspace(conn, &state)
        })
        .await
        .map_err(map_err)
    }

    /// Inserts or updates a collection's metadata and scripts.
    pub async fn upsert_collection(
        db_path: String,
        collection_json: String,
        sort_order: i64,
    ) -> Result<(), String> {
        run_db(move |reg| {
            let col: CollectionDto = serde_json::from_str(&collection_json)?;
            let conn = reg.get_or_open(&db_path)?;
            repo::collections::upsert_collection(conn, &col, sort_order)
        })
        .await
        .map_err(map_err)
    }

    /// Inserts or replaces an entire collection tree (metadata, nested folders, requests, and collection variables).
    pub async fn upsert_collection_tree(
        db_path: String,
        collection_json: String,
        sort_order: i64,
    ) -> Result<(), String> {
        run_db(move |reg| {
            let col: CollectionDto = serde_json::from_str(&collection_json)?;
            let conn = reg.get_or_open(&db_path)?;
            repo::collections::upsert_collection_tree(conn, &col, sort_order)
        })
        .await
        .map_err(map_err)
    }

    /// Deletes a collection, cascading its folders, requests, and scoped variables.
    pub async fn delete_collection(
        db_path: String,
        collection_id: String,
    ) -> Result<(), String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            repo::collections::delete_collection(conn, &collection_id)
        })
        .await
        .map_err(map_err)
    }

    /// Inserts or updates a folder's metadata and scripts within a collection.
    pub async fn upsert_folder(
        db_path: String,
        collection_id: String,
        parent_folder_id: Option<String>,
        folder_json: String,
        sort_order: i64,
    ) -> Result<(), String> {
        run_db(move |reg| {
            let folder: CollectionFolderDto = serde_json::from_str(&folder_json)?;
            let conn = reg.get_or_open(&db_path)?;
            repo::collections::upsert_folder(
                conn,
                &collection_id,
                parent_folder_id.as_deref(),
                &folder,
                sort_order,
            )
        })
        .await
        .map_err(map_err)
    }

    /// Deletes a folder and cascades nested subfolders and requests.
    pub async fn delete_folder(db_path: String, folder_id: String) -> Result<(), String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            repo::collections::delete_folder(conn, &folder_id)
        })
        .await
        .map_err(map_err)
    }

    /// Inserts or updates a saved request item within a collection or folder.
    pub async fn upsert_request(
        db_path: String,
        collection_id: String,
        folder_id: Option<String>,
        request_json: String,
        sort_order: i64,
    ) -> Result<(), String> {
        run_db(move |reg| {
            let req: CollectionRequestItemDto = serde_json::from_str(&request_json)?;
            let conn = reg.get_or_open(&db_path)?;
            repo::collections::upsert_request(
                conn,
                &collection_id,
                folder_id.as_deref(),
                &req,
                sort_order,
            )
        })
        .await
        .map_err(map_err)
    }

    /// Deletes a saved request by ID.
    pub async fn delete_request(db_path: String, request_id: String) -> Result<(), String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            repo::collections::delete_request(conn, &request_id)
        })
        .await
        .map_err(map_err)
    }

    /// Inserts or updates an environment and its variables.
    pub async fn upsert_environment(
        db_path: String,
        env_json: String,
        sort_order: i64,
    ) -> Result<(), String> {
        run_db(move |reg| {
            let env: EnvironmentDto = serde_json::from_str(&env_json)?;
            let conn = reg.get_or_open(&db_path)?;
            repo::variables::upsert_environment(conn, &env, sort_order)
        })
        .await
        .map_err(map_err)
    }

    /// Deletes an environment and its variables, clearing `activeEnvId` if selected.
    pub async fn delete_environment(db_path: String, env_id: String) -> Result<(), String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            repo::variables::delete_environment(conn, &env_id)
        })
        .await
        .map_err(map_err)
    }

    /// Replaces all variables for a scope (`global`, `environment`, or `collection`).
    pub async fn replace_variables(
        db_path: String,
        scope_type: String,
        scope_id: String,
        vars_json: String,
    ) -> Result<(), String> {
        run_db(move |reg| {
            let vars: Vec<EnvVariableDto> = serde_json::from_str(&vars_json)?;
            let conn = reg.get_or_open(&db_path)?;
            repo::variables::replace_variables(conn, &scope_type, &scope_id, &vars)
        })
        .await
        .map_err(map_err)
    }

    /// Appends a request history entry and trims entries beyond `limit`.
    pub async fn append_history(
        db_path: String,
        entry_json: String,
        limit: i64,
    ) -> Result<(), String> {
        run_db(move |reg| {
            let entry: HistoryEntryDto = serde_json::from_str(&entry_json)?;
            let conn = reg.get_or_open(&db_path)?;
            repo::history::append_history(conn, &entry, limit)
        })
        .await
        .map_err(map_err)
    }

    /// Lists saved test scenarios as a JSON array.
    pub async fn list_scenarios(db_path: String) -> Result<String, String> {
        run_db(move |reg| Ok(serde_json::to_string(&repo::testing::list_scenarios(reg.get_or_open(&db_path)?)?)?))
            .await
            .map_err(map_err)
    }

    /// Inserts or updates a scenario (`scenarioJson`: the whole scenario).
    pub async fn upsert_scenario(db_path: String, scenario_json: String, sort_order: i64) -> Result<(), String> {
        run_db(move |reg| {
            let value: serde_json::Value = serde_json::from_str(&scenario_json)?;
            repo::testing::upsert_scenario(reg.get_or_open(&db_path)?, &value, sort_order)
        })
        .await
        .map_err(map_err)
    }

    /// Deletes a scenario.
    pub async fn delete_scenario(db_path: String, scenario_id: String) -> Result<(), String> {
        run_db(move |reg| repo::testing::delete_scenario(reg.get_or_open(&db_path)?, &scenario_id))
            .await
            .map_err(map_err)
    }

    /// Lists schedules as a JSON array.
    pub async fn list_schedules(db_path: String) -> Result<String, String> {
        run_db(move |reg| Ok(serde_json::to_string(&repo::testing::list_schedules(reg.get_or_open(&db_path)?)?)?))
            .await
            .map_err(map_err)
    }

    /// Inserts or updates a schedule (`scheduleJson`: the whole schedule).
    pub async fn upsert_schedule(db_path: String, schedule_json: String, sort_order: i64) -> Result<(), String> {
        run_db(move |reg| {
            let value: serde_json::Value = serde_json::from_str(&schedule_json)?;
            repo::testing::upsert_schedule(reg.get_or_open(&db_path)?, &value, sort_order)
        })
        .await
        .map_err(map_err)
    }

    /// Deletes a schedule (its reports stay).
    pub async fn delete_schedule(db_path: String, schedule_id: String) -> Result<(), String> {
        run_db(move |reg| repo::testing::delete_schedule(reg.get_or_open(&db_path)?, &schedule_id))
            .await
            .map_err(map_err)
    }

    /// Lists load test configurations as a JSON array.
    pub async fn list_load_tests(db_path: String) -> Result<String, String> {
        run_db(move |reg| Ok(serde_json::to_string(&repo::testing::list_load_tests(reg.get_or_open(&db_path)?)?)?))
            .await
            .map_err(map_err)
    }

    /// Inserts or updates a load test configuration.
    pub async fn upsert_load_test(db_path: String, test_json: String, sort_order: i64) -> Result<(), String> {
        run_db(move |reg| {
            let value: serde_json::Value = serde_json::from_str(&test_json)?;
            repo::testing::upsert_load_test(reg.get_or_open(&db_path)?, &value, sort_order)
        })
        .await
        .map_err(map_err)
    }

    /// Deletes a load test and its runs.
    pub async fn delete_load_test(db_path: String, test_id: String) -> Result<(), String> {
        run_db(move |reg| repo::testing::delete_load_test(reg.get_or_open(&db_path)?, &test_id))
            .await
            .map_err(map_err)
    }

    /// Saves a finished load test run (`summaryJson` is listed, `dataJson` is the whole result).
    pub async fn save_load_test_run(db_path: String, summary_json: String, data_json: String) -> Result<(), String> {
        run_db(move |reg| {
            let summary: serde_json::Value = serde_json::from_str(&summary_json)?;
            let data: serde_json::Value = serde_json::from_str(&data_json)?;
            repo::testing::save_load_test_run(reg.get_or_open(&db_path)?, &summary, &data)
        })
        .await
        .map_err(map_err)
    }

    /// Run summaries, newest first, of one test (or all) as JSON.
    pub async fn list_load_test_runs(db_path: String, test_id: Option<String>, limit: i64) -> Result<String, String> {
        run_db(move |reg| {
            let rows = repo::testing::list_load_test_runs(reg.get_or_open(&db_path)?, test_id.as_deref(), limit)?;
            Ok(serde_json::to_string(&rows)?)
        })
        .await
        .map_err(map_err)
    }

    /// One run's whole result as JSON, or null.
    pub async fn get_load_test_run(db_path: String, run_id: String) -> Result<String, String> {
        run_db(move |reg| Ok(serde_json::to_string(&repo::testing::get_load_test_run(reg.get_or_open(&db_path)?, &run_id)?)?))
            .await
            .map_err(map_err)
    }

    /// Deletes a load test run.
    pub async fn delete_load_test_run(db_path: String, run_id: String) -> Result<(), String> {
        run_db(move |reg| repo::testing::delete_load_test_run(reg.get_or_open(&db_path)?, &run_id))
            .await
            .map_err(map_err)
    }

    /// Lists data files without their content, newest first, as JSON.
    pub async fn list_data_files(db_path: String) -> Result<String, String> {
        run_db(move |reg| Ok(serde_json::to_string(&repo::testing::list_data_files(reg.get_or_open(&db_path)?)?)?))
            .await
            .map_err(map_err)
    }

    /// One data file with its content as JSON, or null.
    pub async fn get_data_file(db_path: String, file_id: String) -> Result<String, String> {
        run_db(move |reg| Ok(serde_json::to_string(&repo::testing::get_data_file(reg.get_or_open(&db_path)?, &file_id)?)?))
            .await
            .map_err(map_err)
    }

    /// Inserts or replaces a data file.
    pub async fn upsert_data_file(db_path: String, file_json: String) -> Result<(), String> {
        run_db(move |reg| {
            let file: repo::testing::DataFileDto = serde_json::from_str(&file_json)?;
            repo::testing::upsert_data_file(reg.get_or_open(&db_path)?, &file)
        })
        .await
        .map_err(map_err)
    }

    /// Deletes a data file.
    pub async fn delete_data_file(db_path: String, file_id: String) -> Result<(), String> {
        run_db(move |reg| repo::testing::delete_data_file(reg.get_or_open(&db_path)?, &file_id))
            .await
            .map_err(map_err)
    }

    /// Inserts or updates a run report (`reportJson`: the whole report).
    pub async fn save_run_report(db_path: String, report_json: String) -> Result<(), String> {
        run_db(move |reg| {
            let value: serde_json::Value = serde_json::from_str(&report_json)?;
            repo::testing::save_run_report(reg.get_or_open(&db_path)?, &value)
        })
        .await
        .map_err(map_err)
    }

    /// Appends step results (a JSON array) to a run.
    pub async fn append_run_steps(db_path: String, run_id: String, steps_json: String) -> Result<(), String> {
        run_db(move |reg| {
            let steps: Vec<serde_json::Value> = serde_json::from_str(&steps_json)?;
            repo::testing::append_run_steps(reg.get_or_open(&db_path)?, &run_id, &steps)
        })
        .await
        .map_err(map_err)
    }

    /// Lists run reports, newest first, optionally of one source, as JSON.
    pub async fn list_run_reports(
        db_path: String,
        limit: i64,
        offset: i64,
        source_kind: Option<String>,
        source_id: Option<String>,
    ) -> Result<String, String> {
        run_db(move |reg| {
            let rows = repo::testing::list_run_reports(
                reg.get_or_open(&db_path)?,
                limit,
                offset,
                source_kind.as_deref(),
                source_id.as_deref(),
            )?;
            Ok(serde_json::to_string(&rows)?)
        })
        .await
        .map_err(map_err)
    }

    /// One run report as JSON, or null.
    pub async fn get_run_report(db_path: String, run_id: String) -> Result<String, String> {
        run_db(move |reg| Ok(serde_json::to_string(&repo::testing::get_run_report(reg.get_or_open(&db_path)?, &run_id)?)?))
            .await
            .map_err(map_err)
    }

    /// A page of a run's step results as JSON (failed and errored only, or one iteration, when asked).
    pub async fn list_run_steps(
        db_path: String,
        run_id: String,
        offset: i64,
        limit: i64,
        only_failed: bool,
        iteration: Option<i64>,
        with_detail: bool,
    ) -> Result<String, String> {
        run_db(move |reg| {
            let rows = repo::testing::list_run_steps(
                reg.get_or_open(&db_path)?,
                &run_id,
                offset,
                limit,
                only_failed,
                iteration,
                with_detail,
            )?;
            Ok(serde_json::to_string(&rows)?)
        })
        .await
        .map_err(map_err)
    }

    /// The request/response snapshot of one step as JSON, or null.
    pub async fn get_run_step_detail(db_path: String, run_id: String, seq: i64) -> Result<String, String> {
        run_db(move |reg| {
            Ok(serde_json::to_string(&repo::testing::get_run_step_detail(reg.get_or_open(&db_path)?, &run_id, seq)?)?)
        })
        .await
        .map_err(map_err)
    }

    /// Deletes a run report and its steps.
    pub async fn delete_run_report(db_path: String, run_id: String) -> Result<(), String> {
        run_db(move |reg| repo::testing::delete_run_report(reg.get_or_open(&db_path)?, &run_id))
            .await
            .map_err(map_err)
    }

    /// Keeps the newest `keep` run reports; returns how many were deleted.
    pub async fn prune_run_reports(db_path: String, keep: i64) -> Result<i64, String> {
        run_db(move |reg| repo::testing::prune_run_reports(reg.get_or_open(&db_path)?, keep))
            .await
            .map_err(map_err)
    }

    /// Writes a run report and its steps as `format` (`html`, `junit` or `json`) to `targetPath`; returns `{ path, sizeBytes }` as JSON.
    pub async fn export_run_report(
        db_path: String,
        run_id: String,
        format: String,
        target_path: String,
    ) -> Result<String, String> {
        run_db(move |reg| {
            let format = report::ReportFormat::parse(&format)
                .ok_or_else(|| DbError::InvalidInput(format!("Unknown report format \"{format}\"")))?;
            let res = repo::testing::export_run_report(reg.get_or_open(&db_path)?, &run_id, format, &target_path)?;
            Ok(serde_json::to_string(&res)?)
        })
        .await
        .map_err(map_err)
    }

    /// Deletes every run report.
    pub async fn clear_run_reports(db_path: String) -> Result<(), String> {
        run_db(move |reg| repo::testing::clear_run_reports(reg.get_or_open(&db_path)?))
            .await
            .map_err(map_err)
    }

    /// Deletes a single request history entry.
    pub async fn delete_history(db_path: String, entry_id: String) -> Result<(), String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            repo::history::delete_history(conn, &entry_id)
        })
        .await
        .map_err(map_err)
    }

    /// Clears all request history entries.
    pub async fn clear_history(db_path: String) -> Result<(), String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            repo::history::clear_history(conn)
        })
        .await
        .map_err(map_err)
    }

    /// Prunes oldest history entries beyond `limit` and returns the number of deleted rows.
    pub async fn prune_history(db_path: String, limit: i64) -> Result<i64, String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            repo::history::prune_history(conn, limit)
        })
        .await
        .map_err(map_err)
    }

    /// Persists open session tabs and the active tab ID atomically.
    pub async fn save_session(
        db_path: String,
        tabs_json: String,
        active_tab_id: Option<String>,
    ) -> Result<(), String> {
        run_db(move |reg| {
            let tabs: Vec<PersistedSessionTabDto> = serde_json::from_str(&tabs_json)?;
            let conn = reg.get_or_open(&db_path)?;
            repo::session::save_session(conn, &tabs, active_tab_id.as_deref())
        })
        .await
        .map_err(map_err)
    }

    /// Reads a JSON setting value from `app_settings`.
    pub async fn get_setting(db_path: String, key: String) -> Result<Option<String>, String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            repo::settings::get_setting(conn, &key)
        })
        .await
        .map_err(map_err)
    }

    /// Upserts a JSON setting value in `app_settings`.
    pub async fn set_setting(
        db_path: String,
        key: String,
        value_json: String,
    ) -> Result<(), String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            repo::settings::set_setting(conn, &key, &value_json)
        })
        .await
        .map_err(map_err)
    }

    /// Deletes a key from `app_settings`.
    pub async fn delete_setting(db_path: String, key: String) -> Result<(), String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            repo::settings::delete_setting(conn, &key)
        })
        .await
        .map_err(map_err)
    }

    /// Returns SQLite status metrics, file sizes, WAL mode, and table row counts as JSON.
    pub async fn get_status(db_path: String) -> Result<String, String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            let status = repo::maintenance::get_status(conn, &db_path)?;
            Ok(serde_json::to_string(&status)?)
        })
        .await
        .map_err(map_err)
    }

    /// Runs `PRAGMA integrity_check` and `PRAGMA foreign_key_check` and returns the report as JSON.
    pub async fn check_integrity(db_path: String) -> Result<String, String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            let report = repo::maintenance::check_integrity(conn)?;
            Ok(serde_json::to_string(&report)?)
        })
        .await
        .map_err(map_err)
    }

    /// Performs a WAL-safe online SQLite backup to `target_path` and returns metadata as JSON.
    pub async fn backup_database(
        db_path: String,
        target_path: String,
    ) -> Result<String, String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            let res = repo::maintenance::backup_database(conn, &target_path)?;
            Ok(serde_json::to_string(&res)?)
        })
        .await
        .map_err(map_err)
    }

    /// Exports the full normalized workspace snapshot as pretty JSON to `target_path`.
    pub async fn export_workspace_json(
        db_path: String,
        target_path: String,
    ) -> Result<String, String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            let res = repo::maintenance::export_workspace_json(conn, &target_path)?;
            Ok(serde_json::to_string(&res)?)
        })
        .await
        .map_err(map_err)
    }

    /// Checkpoints WAL and compacts the SQLite file via `VACUUM`, returning byte delta as JSON.
    pub async fn vacuum_database(db_path: String) -> Result<String, String> {
        run_db(move |reg| {
            let conn = reg.get_or_open(&db_path)?;
            let res = repo::maintenance::vacuum_database(conn, &db_path)?;
            Ok(serde_json::to_string(&res)?)
        })
        .await
        .map_err(map_err)
    }
}

#[native_module("rustman/native")]
fn register(registry: &mut Registry) {
    // The hosts call this in `main`, before the app's window: on macOS 13 the
    // display link NSH needs for frames is missing until this adds it.
    #[cfg(target_os = "macos")]
    macos13::install_display_link_fallback();
    registry
        .module::<SqliteStore>()
        .module::<body::js::BodyFormat>()
        .module::<http::js::HttpEngine>()
        .module::<checks::js::Checks>()
        .module::<report::js::Reports>()
        .module::<load::js::LoadTest>()
        .module::<auth::js::AuthSigner>()
        .module::<auth::js::OAuthCallback>()
        .class::<body::js::BodyDocument>();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stores_scenarios_data_files_and_paged_run_steps() {
        let mut conn = db::open_connection(":memory:testing-repo").unwrap();
        let scenario = serde_json::json!({ "id": "s1", "name": "Smoke", "steps": [] });
        repo::testing::upsert_scenario(&conn, &scenario, 0).unwrap();
        repo::testing::upsert_scenario(&conn, &serde_json::json!({ "id": "s1", "name": "Smoke v2", "steps": [1] }), 0).unwrap();
        let listed = repo::testing::list_scenarios(&conn).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0]["name"], "Smoke v2");

        let file = repo::testing::DataFileDto {
            id: "d1".into(),
            name: "users.csv".into(),
            format: "csv".into(),
            content: Some("id\n1\n2".into()),
            row_count: 2,
            size_bytes: 8,
            created_at: 5,
        };
        repo::testing::upsert_data_file(&conn, &file).unwrap();
        assert!(repo::testing::list_data_files(&conn).unwrap()[0].content.is_none());
        assert_eq!(repo::testing::get_data_file(&conn, "d1").unwrap().unwrap().content.as_deref(), Some("id\n1\n2"));

        for (id, started) in [("r1", 10), ("r2", 20), ("r3", 30)] {
            let report = serde_json::json!({ "id": id, "sourceKind": "scenario", "sourceId": "s1", "sourceName": "Smoke", "status": "running", "startedAt": started });
            repo::testing::save_run_report(&conn, &report).unwrap();
        }
        let steps: Vec<serde_json::Value> = (0..5)
            .map(|i| serde_json::json!({ "seq": i, "iteration": i % 2, "outcome": if i == 3 { "failed" } else { "passed" }, "name": format!("step {i}"), "detail": { "n": i } }))
            .collect();
        repo::testing::append_run_steps(&mut conn, "r3", &steps).unwrap();

        let page = repo::testing::list_run_steps(&conn, "r3", 1, 2, false, None, false).unwrap();
        assert_eq!(page.iter().map(|s| s["seq"].as_i64().unwrap()).collect::<Vec<_>>(), vec![1, 2]);
        assert!(page[0].get("detail").is_none());
        let failed = repo::testing::list_run_steps(&conn, "r3", 0, 50, true, None, true).unwrap();
        assert_eq!(failed.len(), 1);
        assert_eq!(failed[0]["detail"]["n"], 3);
        assert_eq!(repo::testing::list_run_steps(&conn, "r3", 0, 50, false, Some(1), false).unwrap().len(), 2);
        assert_eq!(repo::testing::get_run_step_detail(&conn, "r3", 4).unwrap().unwrap()["n"], 4);

        let newest = repo::testing::list_run_reports(&conn, 2, 0, None, None).unwrap();
        assert_eq!(newest.iter().map(|r| r["id"].as_str().unwrap()).collect::<Vec<_>>(), vec!["r3", "r2"]);
        assert_eq!(repo::testing::prune_run_reports(&conn, 1).unwrap(), 2);
        assert!(repo::testing::get_run_report(&conn, "r1").unwrap().is_none());
        repo::testing::upsert_load_test(&conn, &serde_json::json!({ "id": "lt1", "name": "Spike" }), 0).unwrap();
        repo::testing::save_load_test_run(
            &conn,
            &serde_json::json!({ "id": "lr1", "testId": "lt1", "startedAt": 5, "status": "finished" }),
            &serde_json::json!({ "buckets": [1, 2, 3] }),
        )
        .unwrap();
        assert_eq!(repo::testing::list_load_test_runs(&conn, Some("lt1"), 10).unwrap().len(), 1);
        assert_eq!(repo::testing::get_load_test_run(&conn, "lr1").unwrap().unwrap()["buckets"][2], 3);
        repo::testing::delete_load_test(&conn, "lt1").unwrap();
        assert!(repo::testing::list_load_test_runs(&conn, None, 10).unwrap().is_empty());
        assert!(repo::testing::list_load_tests(&conn).unwrap().is_empty());

        let schedule = serde_json::json!({ "id": "sch1", "name": "Nightly", "enabled": true, "nextRunAt": 99 });
        repo::testing::upsert_schedule(&conn, &schedule, 0).unwrap();
        repo::testing::upsert_schedule(&conn, &serde_json::json!({ "id": "sch1", "name": "Nightly", "enabled": false, "nextRunAt": null }), 0).unwrap();
        let schedules = repo::testing::list_schedules(&conn).unwrap();
        assert_eq!(schedules.len(), 1);
        assert_eq!(schedules[0]["enabled"], false);
        repo::testing::delete_schedule(&conn, "sch1").unwrap();
        assert!(repo::testing::list_schedules(&conn).unwrap().is_empty());

        let tmp_dir = std::env::temp_dir().join(format!("rustman-report-export-{}", std::process::id()));
        let target = tmp_dir.join("exports/r3.xml");
        let exported = repo::testing::export_run_report(
            &conn,
            "r3",
            report::ReportFormat::Junit,
            &target.to_string_lossy(),
        )
        .unwrap();
        let xml = std::fs::read_to_string(&exported.path).unwrap();
        assert_eq!(xml.matches("<testcase ").count(), 5);
        assert!(xml.contains("<failure "));
        assert!(exported.size_bytes as usize == xml.len());
        assert!(repo::testing::export_run_report(&conn, "missing", report::ReportFormat::Json, &target.to_string_lossy()).is_err());
        let _ = std::fs::remove_dir_all(&tmp_dir);

        repo::testing::delete_run_report(&conn, "r3").unwrap();
        assert!(repo::testing::list_run_steps(&conn, "r3", 0, 50, false, None, false).unwrap().is_empty());
    }

    #[test]
    fn migrates_v1_files_to_v2_with_a_backup_first() {
        let dir = std::env::temp_dir().join(format!("rustman-migrate-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("rustman.db");
        {
            // What Rustman 1.7 wrote: schema v1.
            let conn = rusqlite::Connection::open(&path).unwrap();
            conn.execute_batch(&schema::v1_sql_for_tests()).unwrap();
            conn.pragma_update(None, "user_version", 1_i64).unwrap();
            conn.execute(
                "INSERT INTO collections (id, name, sort_order, created_at, updated_at) VALUES ('c1', 'Old', 0, 1, 1)",
                [],
            )
            .unwrap();
        }
        let conn = db::open_connection(path.to_str().unwrap()).unwrap();
        assert_eq!(schema::user_version(&conn).unwrap(), schema::CURRENT_SCHEMA_VERSION);
        let auth: String = conn
            .query_row("SELECT auth_json FROM collections WHERE id = 'c1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(auth, "");
        let backups: Vec<_> = std::fs::read_dir(dir.join("backups")).unwrap().collect();
        assert_eq!(backups.len(), 1);
        let name = backups[0].as_ref().unwrap().file_name().into_string().unwrap();
        assert!(name.starts_with("rustman-v1-before-v5-"), "{name}");
        drop(conn);
        // Opening a current database makes no further backup.
        db::open_connection(path.to_str().unwrap()).unwrap();
        assert_eq!(std::fs::read_dir(dir.join("backups")).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
    use crate::types::ScriptConfigDto;

    fn sample_draft(name: &str, method: &str, url: &str) -> serde_json::Value {
        serde_json::json!({
            "name": name,
            "method": method,
            "url": url,
            "params": [],
            "headers": [],
            "cookies": [],
            "auth": { "type": "none" },
            "body": { "mode": "none", "rawLanguage": "json", "raw": "", "urlencoded": [], "formdata": [] },
            "settings": { "timeoutMs": 30000, "followRedirects": true },
            "scripts": { "preRequest": "", "postResponse": "" }
        })
    }

    #[test]
    fn relational_crud_cascades_and_tree_reconstruction() {
        let mut conn = db::open_connection(":memory:test-crud").unwrap();

        let col = CollectionDto {
            id: "col_1".into(),
            name: "Users API".into(),
            description: Some("Core users endpoints".into()),
            folders: vec![CollectionFolderDto {
                id: "fld_1".into(),
                name: "Admin".into(),
                folders: vec![CollectionFolderDto {
                    id: "fld_2".into(),
                    name: "Audit".into(),
                    folders: vec![],
                    requests: vec![CollectionRequestItemDto {
                        id: "req_deep".into(),
                        name: "List Logs".into(),
                        draft: sample_draft("List Logs", "GET", "https://api.test/audit"),
                        updated_at: 100,
                    }],
                    scripts: Some(ScriptConfigDto {
                        pre_request: "console.log('audit')".into(),
                        post_response: "".into(),
                    }),
                    auth: None,
                }],
                requests: vec![CollectionRequestItemDto {
                    id: "req_mid".into(),
                    name: "Ban User".into(),
                    draft: sample_draft("Ban User", "POST", "https://api.test/ban"),
                    updated_at: 100,
                }],
                scripts: None,
                auth: Some(serde_json::json!({ "type": "bearer", "bearerToken": "{{adminToken}}" })),
            }],
            requests: vec![CollectionRequestItemDto {
                id: "req_root".into(),
                name: "Get Profile".into(),
                draft: sample_draft("Get Profile", "GET", "https://api.test/me"),
                updated_at: 100,
            }],
            scripts: Some(ScriptConfigDto {
                pre_request: "pm.variables.set('a', '1')".into(),
                post_response: "pm.test('ok', () => {})".into(),
            }),
            auth: Some(serde_json::json!({ "type": "basic", "basicUsername": "u", "basicPassword": "p" })),
            variables: Some(vec![EnvVariableDto {
                id: "var_c1".into(),
                key: "colVar".into(),
                value: "hello".into(),
                enabled: true,
                secret: false,
            }]),
            created_at: 100,
            updated_at: 100,
        };

        repo::collections::upsert_collection_tree(&mut conn, &col, 0).unwrap();

        let loaded = repo::bootstrap::load_workspace(&conn, repo::bootstrap::LoadDetail::Full).unwrap();
        assert!(loaded.initialized);
        assert_eq!(loaded.collections.len(), 1);
        let c = &loaded.collections[0];
        assert_eq!(c.auth.as_ref().unwrap()["type"], "basic");
        assert_eq!(c.folders[0].auth.as_ref().unwrap()["bearerToken"], "{{adminToken}}");
        assert!(c.folders[0].folders[0].auth.is_none());
        assert_eq!(c.name, "Users API");
        assert_eq!(c.requests.len(), 1);
        assert_eq!(c.folders.len(), 1);
        assert_eq!(c.folders[0].folders.len(), 1);
        assert_eq!(c.folders[0].folders[0].requests[0].id, "req_deep");
        assert_eq!(c.variables.as_ref().unwrap()[0].key, "colVar");

        // Deleting parent folder cascades nested folders & requests
        repo::collections::delete_folder(&mut conn, "fld_1").unwrap();
        let after_fld_del = repo::bootstrap::load_workspace(&conn, repo::bootstrap::LoadDetail::Full).unwrap();
        assert!(after_fld_del.collections[0].folders.is_empty());
        assert_eq!(after_fld_del.collections[0].requests.len(), 1);

        // Deleting collection removes its variables too
        repo::collections::delete_collection(&mut conn, "col_1").unwrap();
        let status = repo::maintenance::get_status(&conn, ":memory:test-crud").unwrap();
        assert_eq!(status.counts.collections, 0);
        assert_eq!(status.counts.variables, 0);
        assert_eq!(status.counts.requests, 0);
    }

    #[test]
    fn history_retention_and_pruning_work_by_timestamp_desc() {
        let mut conn = db::open_connection(":memory:test-hist").unwrap();

        for i in 1..=65_i64 {
            let entry = HistoryEntryDto {
                id: format!("hist_{i}"),
                timestamp: 1_000 + i,
                method: "GET".into(),
                url: format!("https://example.com/{i}"),
                resolved_url: format!("https://example.com/{i}"),
                status: Some(200),
                status_text: "OK".into(),
                elapsed_ms: 10,
                size_bytes: 128,
                error_message: None,
                name: None,
                draft: Some(sample_draft("Req", "GET", &format!("https://example.com/{i}"))),
            };
            repo::history::append_history(&mut conn, &entry, 55).unwrap();
        }

        let loaded = repo::bootstrap::load_workspace(&conn, repo::bootstrap::LoadDetail::Full).unwrap();
        assert_eq!(loaded.history.len(), 55);
        assert_eq!(loaded.history[0].id, "hist_65");
        assert_eq!(loaded.history[54].id, "hist_11");

        // Lower limit and prune
        let pruned = repo::history::prune_history(&mut conn, 50).unwrap();
        assert_eq!(pruned, 5);
        let after_prune = repo::bootstrap::load_workspace(&conn, repo::bootstrap::LoadDetail::Full).unwrap();
        assert_eq!(after_prune.history.len(), 50);
        assert_eq!(after_prune.history[0].id, "hist_65");
    }

    #[test]
    fn session_tabs_environments_backup_integrity_and_vacuum() {
        let tmp_dir = std::env::temp_dir().join(format!(
            "rustman_sqlite_test_{}",
            crate::types::now_millis()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("rustman.db");
        let db_str = db_path.to_string_lossy().to_string();

        let mut conn = db::open_connection(&db_str).unwrap();

        // Environment + active env deletion resets activeEnvId
        let env = EnvironmentDto {
            id: "env_prod".into(),
            name: "Prod".into(),
            variables: vec![EnvVariableDto {
                id: "v1".into(),
                key: "token".into(),
                value: "secret-123".into(),
                enabled: true,
                secret: true,
            }],
            updated_at: 200,
        };
        repo::variables::upsert_environment(&mut conn, &env, 0).unwrap();
        repo::settings::set_setting(&conn, repo::settings::KEY_ACTIVE_ENV_ID, "\"env_prod\"")
            .unwrap();

        // Save session tabs
        let tabs = vec![
            PersistedSessionTabDto {
                id: "tab_1".into(),
                collection_id: None,
                folder_id: None,
                saved_request_id: None,
                dirty: true,
                active_request_tab: "body".into(),
                active_response_tab: "raw".into(),
                draft: Some(sample_draft("Scratch", "POST", "https://api.test/items")),
            },
            PersistedSessionTabDto {
                id: "tab_2".into(),
                collection_id: None,
                folder_id: None,
                saved_request_id: None,
                dirty: false,
                active_request_tab: "params".into(),
                active_response_tab: "pretty".into(),
                draft: Some(sample_draft("Ping", "GET", "https://api.test/ping")),
            },
        ];
        repo::session::save_session(&mut conn, &tabs, Some("tab_2")).unwrap();

        let state = repo::bootstrap::load_workspace(&conn, repo::bootstrap::LoadDetail::Full).unwrap();
        assert_eq!(state.tabs.len(), 2);
        assert_eq!(state.active_tab_id.as_deref(), Some("tab_2"));
        assert_eq!(state.tabs[0].active_request_tab, "body");
        assert!(state.tabs[0].dirty);

        // Integrity check
        let report = repo::maintenance::check_integrity(&conn).unwrap();
        assert!(report.ok);
        assert_eq!(report.foreign_key_violations, 0);

        // Hot online backup
        let backup_path = tmp_dir.join("backups/backup.db");
        let backup_res =
            repo::maintenance::backup_database(&conn, &backup_path.to_string_lossy()).unwrap();
        assert!(backup_res.size_bytes > 0);
        let backup_conn = db::open_connection(&backup_res.path).unwrap();
        let backup_state = repo::bootstrap::load_workspace(&backup_conn, repo::bootstrap::LoadDetail::Full).unwrap();
        assert_eq!(backup_state.environments.len(), 1);
        assert_eq!(backup_state.tabs.len(), 2);

        // Export JSON snapshot
        let export_path = tmp_dir.join("exports/workspace.json");
        let export_res =
            repo::maintenance::export_workspace_json(&conn, &export_path.to_string_lossy())
                .unwrap();
        assert!(export_res.size_bytes > 0);
        let exported_text = std::fs::read_to_string(&export_res.path).unwrap();
        let parsed: WorkspaceStateDto = serde_json::from_str(&exported_text).unwrap();
        assert_eq!(parsed.environments[0].name, "Prod");

        // Vacuum
        let vac = repo::maintenance::vacuum_database(&conn, &db_str).unwrap();
        assert!(vac.after_bytes > 0);

        // Delete active env resets activeEnvId
        repo::variables::delete_environment(&mut conn, "env_prod").unwrap();
        let after_env_del = repo::bootstrap::load_workspace(&conn, repo::bootstrap::LoadDetail::Full).unwrap();
        assert!(after_env_del.environments.is_empty());
        assert_eq!(after_env_del.active_env_id, None);

        drop(backup_conn);
        drop(conn);
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn websocket_requests_session_tabs_and_history_roundtrip() {
        let mut conn = db::open_connection(":memory:test-ws").unwrap();

        let ws_draft = serde_json::json!({
            "name": "Echo Socket",
            "protocol": "websocket",
            "method": "GET",
            "url": "wss://echo.websocket.events",
            "params": [],
            "headers": [{ "id": "kv_1", "key": "X-Client", "value": "rustman", "enabled": true }],
            "cookies": [],
            "auth": { "type": "none" },
            "body": { "mode": "none", "rawLanguage": "json", "raw": "", "urlencoded": [], "formdata": [] },
            "settings": { "timeoutMs": 15000, "followRedirects": true },
            "scripts": { "preRequest": "", "postResponse": "" },
            "ws": {
                "messageDraft": "{\"hello\":\"ws\"}",
                "messageFormat": "json",
                "closeCode": 1000,
                "closeReason": "done"
            }
        });

        let col = CollectionDto {
            id: "col_ws".into(),
            name: "Realtime".into(),
            description: None,
            folders: vec![],
            requests: vec![CollectionRequestItemDto {
                id: "req_ws_1".into(),
                name: "Echo Socket".into(),
                draft: ws_draft.clone(),
                updated_at: 300,
            }],
            scripts: None,
            variables: None,
            auth: None,
            created_at: 300,
            updated_at: 300,
        };
        repo::collections::upsert_collection_tree(&mut conn, &col, 0).unwrap();

        // Confirm indexed `requests.method` column stores "WS" for WebSocket drafts
        let stored_method: String = conn
            .query_row(
                "SELECT method FROM requests WHERE id = 'req_ws_1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored_method, "WS");

        // Save WebSocket session tab & history entry
        let tabs = vec![PersistedSessionTabDto {
            id: "tab_ws".into(),
            collection_id: Some("col_ws".into()),
            folder_id: None,
            saved_request_id: Some("req_ws_1".into()),
            dirty: false,
            active_request_tab: "message".into(),
            active_response_tab: "pretty".into(),
            draft: Some(ws_draft.clone()),
        }];
        repo::session::save_session(&mut conn, &tabs, Some("tab_ws")).unwrap();

        let hist = HistoryEntryDto {
            id: "hist_ws_1".into(),
            timestamp: 500,
            method: "WS".into(),
            url: "wss://echo.websocket.events".into(),
            resolved_url: "wss://echo.websocket.events".into(),
            status: Some(101),
            status_text: "Connected".into(),
            elapsed_ms: 42,
            size_bytes: 0,
            error_message: None,
            name: None,
            draft: Some(ws_draft),
        };
        repo::history::append_history(&mut conn, &hist, 100).unwrap();

        let loaded = repo::bootstrap::load_workspace(&conn, repo::bootstrap::LoadDetail::Full).unwrap();
        assert_eq!(loaded.collections[0].requests[0].draft["protocol"], "websocket");
        assert_eq!(loaded.collections[0].requests[0].draft["ws"]["messageFormat"], "json");
        assert_eq!(loaded.tabs[0].active_request_tab, "message");
        assert_eq!(loaded.tabs[0].draft.as_ref().unwrap()["protocol"], "websocket");
        assert_eq!(loaded.history[0].method, "WS");
        assert_eq!(loaded.history[0].status, Some(101));
    }

    fn history_entry(i: i64, name: &str) -> HistoryEntryDto {
        HistoryEntryDto {
            id: format!("hist_{i}"),
            timestamp: 1_000 + i,
            method: "POST".into(),
            url: format!("https://example.com/{i}"),
            resolved_url: format!("https://example.com/{i}"),
            status: Some(200),
            status_text: "OK".into(),
            elapsed_ms: 10,
            size_bytes: 128,
            error_message: None,
            name: None,
            draft: Some(sample_draft(name, "POST", &format!("https://example.com/{i}"))),
        }
    }

    #[test]
    fn history_loads_as_summaries_and_one_entry_reads_in_full() {
        use repo::bootstrap::LoadDetail;
        let mut conn = db::open_connection(":memory:test-hist-summaries").unwrap();
        for i in 1..=3 {
            repo::history::append_history(&mut conn, &history_entry(i, &format!("Req {i}")), 100).unwrap();
        }
        conn.execute("UPDATE history_entries SET draft_json = 'not json' WHERE id = 'hist_1'", [])
            .unwrap();

        let state = repo::bootstrap::load_workspace(&conn, LoadDetail::App).unwrap();
        assert_eq!(state.history.len(), 3);
        assert!(state.history.iter().all(|h| h.draft.is_none()));
        assert_eq!(state.history[0].id, "hist_3");
        assert_eq!(state.history[0].name.as_deref(), Some("Req 3"));
        assert_eq!(state.history[0].status, Some(200));
        // A draft that is not JSON gives no name, and the load still works.
        assert_eq!(state.history[2].name, None);
        // Summaries cross to JS without a `draft` key.
        let json = serde_json::to_value(&state.history[0]).unwrap();
        assert!(json.get("draft").is_none());
        assert_eq!(json["name"], "Req 3");

        let full = repo::history::get_history_entry(&conn, "hist_2").unwrap().unwrap();
        assert_eq!(full.draft.unwrap()["name"], "Req 2");
        let broken = repo::history::get_history_entry(&conn, "hist_1").unwrap().unwrap();
        assert_eq!(broken.draft, Some(serde_json::json!({})));
        assert!(repo::history::get_history_entry(&conn, "hist_404").unwrap().is_none());

        // Exports keep the drafts.
        let full_state = repo::bootstrap::load_workspace(&conn, LoadDetail::Full).unwrap();
        assert!(full_state.history.iter().all(|h| h.draft.is_some()));
        let export_path = std::env::temp_dir()
            .join(format!("rustman-history-export-{}.json", std::process::id()));
        let export_res =
            repo::maintenance::export_workspace_json(&conn, &export_path.to_string_lossy()).unwrap();
        let exported: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&export_res.path).unwrap()).unwrap();
        let _ = std::fs::remove_file(&export_res.path);
        let history = exported["history"].as_array().unwrap();
        assert_eq!(history.len(), 3);
        assert_eq!(history[0]["draft"]["name"], "Req 3");
        assert!(history.iter().all(|h| h["draft"].is_object()));
    }

    #[test]
    fn replacing_the_workspace_keeps_the_drafts_of_history_summaries() {
        use repo::bootstrap::LoadDetail;
        let mut conn = db::open_connection(":memory:test-hist-replace").unwrap();
        for i in 1..=3 {
            repo::history::append_history(&mut conn, &history_entry(i, &format!("Req {i}")), 100).unwrap();
        }

        // What the app sends back: summaries as it loaded them (one changed,
        // one left out), an imported entry with its draft, and a summary of an
        // entry the database does not have.
        let mut state = repo::bootstrap::load_workspace(&conn, LoadDetail::App).unwrap();
        let mut kept = state.history[0].clone();
        assert_eq!(kept.id, "hist_3");
        kept.status = Some(500);
        let mut unknown = history_entry(7, "Lost");
        unknown.draft = None;
        unknown.name = Some("Lost".into());
        state.history = vec![history_entry(9, "Imported"), kept, state.history[1].clone(), unknown];
        repo::bootstrap::replace_workspace(&mut conn, &state).unwrap();

        let after = repo::bootstrap::load_workspace(&conn, LoadDetail::Full).unwrap();
        let ids: Vec<&str> = after.history.iter().map(|h| h.id.as_str()).collect();
        assert_eq!(ids, ["hist_9", "hist_7", "hist_3", "hist_2"]);
        let by_id = |id: &str| after.history.iter().find(|h| h.id == id).unwrap().clone();
        assert_eq!(by_id("hist_9").draft.unwrap()["name"], "Imported");
        assert_eq!(by_id("hist_3").draft.unwrap()["name"], "Req 3");
        assert_eq!(by_id("hist_3").status, Some(500));
        assert_eq!(by_id("hist_2").draft.unwrap()["name"], "Req 2");
        let lost = by_id("hist_7").draft.unwrap();
        assert_eq!(lost["name"], "Lost");
        assert_eq!(lost["method"], "POST");
        assert_eq!(lost["url"], "https://example.com/7");
    }
    fn raw_request(id: &str, name: &str, raw: &str) -> CollectionRequestItemDto {
        let mut draft = sample_draft(name, "POST", &format!("https://api.test/{id}"));
        draft["body"]["mode"] = serde_json::json!("raw");
        draft["body"]["raw"] = serde_json::json!(raw);
        CollectionRequestItemDto { id: id.into(), name: name.into(), draft, updated_at: 1 }
    }

    fn collection_with(id: &str, requests: Vec<CollectionRequestItemDto>) -> CollectionDto {
        CollectionDto {
            id: id.into(),
            name: id.into(),
            description: None,
            folders: vec![],
            requests,
            scripts: None,
            variables: None,
            auth: None,
            created_at: 1,
            updated_at: 1,
        }
    }

    fn requests_of(state: &WorkspaceStateDto, col: &str) -> Vec<CollectionRequestItemDto> {
        state.collections.iter().find(|c| c.id == col).unwrap().requests.clone()
    }

    #[test]
    fn the_app_load_leaves_large_raw_bodies_out_and_reads_them_on_demand() {
        use repo::bootstrap::{LARGE_REQUEST_BODY_CHARS, LoadDetail};
        let mut conn = db::open_connection(":memory:test-omit-load").unwrap();
        let big = "x".repeat(LARGE_REQUEST_BODY_CHARS as usize + 1);
        let col = collection_with("col_big", vec![raw_request("req_big", "Big", &big), raw_request("req_small", "Small", "{}")]);
        repo::collections::upsert_collection_tree(&mut conn, &col, 0).unwrap();
        // A row whose draft is not JSON loads as before.
        conn.execute(
            "INSERT INTO requests (id, collection_id, folder_id, name, method, url, draft_json, sort_order, updated_at)
             VALUES ('req_broken', 'col_big', NULL, 'Broken', 'GET', '', ?1, 9, 1)",
            [format!("not json {big}")],
        )
        .unwrap();

        let app = repo::bootstrap::load_workspace(&conn, LoadDetail::App).unwrap();
        let reqs = requests_of(&app, "col_big");
        let big_req = reqs.iter().find(|r| r.id == "req_big").unwrap();
        assert_eq!(big_req.draft["body"]["raw"], "");
        assert_eq!(big_req.draft["body"]["rawOmitted"]["requestId"], "req_big");
        assert_eq!(big_req.draft["body"]["rawOmitted"]["length"], big.len());
        assert_eq!(big_req.draft["body"]["mode"], "raw");
        let small = reqs.iter().find(|r| r.id == "req_small").unwrap();
        assert_eq!(small.draft["body"]["raw"], "{}");
        assert!(small.draft["body"].get("rawOmitted").is_none());
        assert_eq!(reqs.iter().find(|r| r.id == "req_broken").unwrap().draft, serde_json::json!({}));

        let full = repo::bootstrap::load_workspace(&conn, LoadDetail::Full).unwrap();
        let full_big = requests_of(&full, "col_big").into_iter().find(|r| r.id == "req_big").unwrap();
        assert_eq!(full_big.draft["body"]["raw"].as_str().unwrap().len(), big.len());

        assert_eq!(repo::collections::stored_raw_body(&conn, "req_big").unwrap().unwrap().len(), big.len());
        assert_eq!(repo::collections::stored_raw_body(&conn, "req_small").unwrap().as_deref(), Some("{}"));
        assert!(repo::collections::stored_raw_body(&conn, "req_broken").unwrap().is_none());
        assert!(repo::collections::stored_raw_body(&conn, "req_404").unwrap().is_none());
    }

    #[test]
    fn writes_of_drafts_loaded_without_their_body_keep_the_stored_body() {
        use repo::bootstrap::{LARGE_REQUEST_BODY_CHARS, LoadDetail};
        let mut conn = db::open_connection(":memory:test-omit-write").unwrap();
        let big = "y".repeat(LARGE_REQUEST_BODY_CHARS as usize + 10);
        repo::collections::upsert_collection_tree(&mut conn, &collection_with("col_a", vec![raw_request("req_big", "Big", &big)]), 0).unwrap();
        repo::collections::upsert_collection_tree(&mut conn, &collection_with("col_b", vec![]), 1).unwrap();
        let body_of = |conn: &rusqlite::Connection, id: &str| repo::collections::stored_raw_body(conn, id).unwrap();

        let loaded = repo::bootstrap::load_workspace(&conn, LoadDetail::App).unwrap();
        let omitted = requests_of(&loaded, "col_a").remove(0);

        // Rename (same id), then move to another collection.
        let mut renamed = omitted.clone();
        renamed.name = "Renamed".into();
        renamed.draft["name"] = serde_json::json!("Renamed");
        repo::collections::upsert_request(&mut conn, "col_a", None, &renamed, 0).unwrap();
        assert_eq!(body_of(&conn, "req_big").unwrap().len(), big.len());
        repo::collections::upsert_request(&mut conn, "col_b", None, &renamed, 0).unwrap();
        assert_eq!(body_of(&conn, "req_big").unwrap().len(), big.len());
        let stored: String = conn.query_row("SELECT draft_json FROM requests WHERE id = 'req_big'", [], |r| r.get(0)).unwrap();
        assert!(!stored.contains("rawOmitted"));
        assert!(stored.contains("Renamed"));

        // A duplicate (new id) takes the original's body.
        let mut copy = omitted.clone();
        copy.id = "req_copy".into();
        repo::collections::upsert_request(&mut conn, "col_b", None, &copy, 1).unwrap();
        assert_eq!(body_of(&conn, "req_copy").unwrap().len(), big.len());

        // Whole-tree and whole-workspace rewrites keep the bodies too.
        let loaded = repo::bootstrap::load_workspace(&conn, LoadDetail::App).unwrap();
        let col_b = loaded.collections.iter().find(|c| c.id == "col_b").unwrap().clone();
        repo::collections::upsert_collection_tree(&mut conn, &col_b, 1).unwrap();
        assert_eq!(body_of(&conn, "req_big").unwrap().len(), big.len());
        assert_eq!(body_of(&conn, "req_copy").unwrap().len(), big.len());
        let loaded = repo::bootstrap::load_workspace(&conn, LoadDetail::App).unwrap();
        repo::bootstrap::replace_workspace(&mut conn, &loaded).unwrap();
        assert_eq!(body_of(&conn, "req_big").unwrap().len(), big.len());
        assert_eq!(body_of(&conn, "req_copy").unwrap().len(), big.len());

        // A draft whose body's request is gone is not stored with an empty body.
        let mut orphan = omitted.clone();
        orphan.id = "req_orphan".into();
        orphan.draft["body"]["rawOmitted"]["requestId"] = serde_json::json!("req_gone");
        assert!(repo::collections::upsert_request(&mut conn, "col_b", None, &orphan, 2).is_err());
        assert!(body_of(&conn, "req_orphan").is_none());
    }
    #[test]
    fn session_saves_keep_the_drafts_of_tabs_sent_without_one() {
        let mut conn = db::open_connection(":memory:test-session-upsert").unwrap();
        let tab = |id: &str, draft: Option<serde_json::Value>, sub: &str| PersistedSessionTabDto {
            id: id.into(),
            collection_id: None,
            folder_id: None,
            saved_request_id: None,
            dirty: false,
            active_request_tab: sub.into(),
            active_response_tab: "pretty".into(),
            draft,
        };
        let big = "b".repeat(100_000);
        let mut heavy = sample_draft("Heavy", "POST", "https://api.test/heavy");
        heavy["body"]["raw"] = serde_json::json!(big);
        repo::session::save_session(
            &mut conn,
            &[tab("t1", Some(heavy), "params"), tab("t2", Some(sample_draft("Light", "GET", "https://api.test/light")), "params")],
            Some("t1"),
        )
        .unwrap();

        // A sub-tab switch: t1's draft did not change and is not sent; t2 was closed.
        repo::session::save_session(&mut conn, &[tab("t1", None, "headers")], Some("t1")).unwrap();
        let tabs = repo::session::load_session_tabs(&conn).unwrap();
        assert_eq!(tabs.len(), 1);
        assert_eq!(tabs[0].active_request_tab, "headers");
        assert_eq!(tabs[0].draft.as_ref().unwrap()["body"]["raw"].as_str().unwrap().len(), big.len());

        // A changed draft is written; a tab that was never stored needs one.
        repo::session::save_session(
            &mut conn,
            &[tab("t1", Some(sample_draft("Edited", "GET", "https://api.test/e")), "params")],
            Some("t1"),
        )
        .unwrap();
        assert_eq!(repo::session::load_session_tabs(&conn).unwrap()[0].draft.as_ref().unwrap()["name"], "Edited");
        assert!(repo::session::save_session(&mut conn, &[tab("t1", None, "params"), tab("t9", None, "params")], None).is_err());
        assert_eq!(repo::session::load_session_tabs(&conn).unwrap()[0].draft.as_ref().unwrap()["name"], "Edited");
    }
}
