use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEFAULT_HISTORY_LIMIT: i64 = 2000;
pub const MIN_HISTORY_LIMIT: i64 = 50;
pub const MAX_HISTORY_LIMIT: i64 = 10_000;

pub fn clamp_history_limit(limit: i64) -> i64 {
    limit.clamp(MIN_HISTORY_LIMIT, MAX_HISTORY_LIMIT)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptConfigDto {
    #[serde(default)]
    pub pre_request: String,
    #[serde(default)]
    pub post_response: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvVariableDto {
    pub id: String,
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub value: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub secret: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionRequestItemDto {
    pub id: String,
    pub name: String,
    pub draft: Value,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionFolderDto {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub folders: Vec<CollectionFolderDto>,
    #[serde(default)]
    pub requests: Vec<CollectionRequestItemDto>,
    #[serde(default)]
    pub scripts: Option<ScriptConfigDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionDto {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub folders: Vec<CollectionFolderDto>,
    #[serde(default)]
    pub requests: Vec<CollectionRequestItemDto>,
    #[serde(default)]
    pub scripts: Option<ScriptConfigDto>,
    #[serde(default)]
    pub variables: Option<Vec<EnvVariableDto>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<Value>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentDto {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub variables: Vec<EnvVariableDto>,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntryDto {
    pub id: String,
    pub timestamp: i64,
    pub method: String,
    pub url: String,
    pub resolved_url: String,
    pub status: Option<i64>,
    #[serde(default)]
    pub status_text: String,
    #[serde(default)]
    pub elapsed_ms: i64,
    #[serde(default)]
    pub size_bytes: i64,
    pub error_message: Option<String>,
    /// The request's name (`draft.name`), as a summary carries it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The request as it was sent. Summaries (the history list's load) leave
    /// it out, and so may entries sent back to a replace: theirs is kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedSessionTabDto {
    pub id: String,
    pub collection_id: Option<String>,
    pub folder_id: Option<String>,
    pub saved_request_id: Option<String>,
    #[serde(default)]
    pub dirty: bool,
    #[serde(default = "default_request_tab")]
    pub active_request_tab: String,
    #[serde(default = "default_response_tab")]
    pub active_response_tab: String,
    /// The tab's request. A save leaves it out for a tab whose draft did not
    /// change since it was last stored, which then keeps the stored one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft: Option<Value>,
}

fn default_request_tab() -> String {
    "params".to_string()
}

fn default_response_tab() -> String {
    "pretty".to_string()
}

fn default_sidebar_section() -> String {
    "collections".to_string()
}

fn default_history_limit() -> i64 {
    DEFAULT_HISTORY_LIMIT
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStateDto {
    #[serde(default)]
    pub initialized: bool,
    #[serde(default)]
    pub collections: Vec<CollectionDto>,
    #[serde(default)]
    pub history: Vec<HistoryEntryDto>,
    #[serde(default)]
    pub environments: Vec<EnvironmentDto>,
    pub active_env_id: Option<String>,
    #[serde(default)]
    pub globals: Vec<EnvVariableDto>,
    #[serde(default)]
    pub tabs: Vec<PersistedSessionTabDto>,
    pub active_tab_id: Option<String>,
    #[serde(default = "default_sidebar_section")]
    pub sidebar_section: String,
    #[serde(default)]
    pub sidebar_expanded_ids: Vec<String>,
    #[serde(default = "default_true")]
    pub response_word_wrap: bool,
    #[serde(default = "default_history_limit")]
    pub history_limit: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseCountsDto {
    pub collections: i64,
    pub folders: i64,
    pub requests: i64,
    pub environments: i64,
    pub variables: i64,
    pub history: i64,
    pub session_tabs: i64,
    #[serde(default)]
    pub scenarios: i64,
    #[serde(default)]
    pub data_files: i64,
    #[serde(default)]
    pub run_reports: i64,
    #[serde(default)]
    pub run_steps: i64,
    #[serde(default)]
    pub schedules: i64,
    #[serde(default)]
    pub load_tests: i64,
    #[serde(default)]
    pub load_runs: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseStatusDto {
    pub db_path: String,
    pub backend: String,
    pub schema_version: i64,
    pub journal_mode: String,
    pub db_size_bytes: i64,
    pub wal_size_bytes: i64,
    pub page_count: i64,
    pub page_size: i64,
    pub freelist_count: i64,
    pub history_limit: i64,
    pub counts: DatabaseCountsDto,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseIntegrityReportDto {
    pub ok: bool,
    pub messages: Vec<String>,
    pub foreign_key_violations: i64,
    pub checked_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseBackupResultDto {
    pub path: String,
    pub size_bytes: i64,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseVacuumResultDto {
    pub before_bytes: i64,
    pub after_bytes: i64,
    pub reclaimed_bytes: i64,
    pub completed_at: i64,
}

pub fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
