use nsh_core::prelude::*;

use super::eval;
use super::model::ChecksInput;

/// Declarative assertions and extractors, evaluated off the engine thread.
#[module]
pub struct Checks;

#[module]
impl Checks {
    /// Evaluates `inputJson` (`{ response, assertions, extractors }`) against `body` on a worker thread and returns `{ assertions, extractions }` as JSON.
    pub async fn evaluate(input_json: String, body: String) -> Result<String, String> {
        blocking(move || -> Result<String, String> {
            let input: ChecksInput =
                serde_json::from_str(&input_json).map_err(|e| format!("Invalid checks input: {e}"))?;
            serde_json::to_string(&eval::evaluate(&input, &body)).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())?
    }
}
