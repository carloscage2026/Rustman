use nsh_core::prelude::*;

use super::model::{self, Document};

/// One row of a body document, as the viewer draws it.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct BodyRow {
    /// 1-based line number in the formatted document.
    pub line_number: u32,
    /// The line's text (very long lines are cut; see `hiddenChars`).
    pub text: String,
    /// Characters of the line left out of `text`.
    pub hidden_chars: u32,
    /// Index of the last line of the block this line starts, or -1.
    pub fold_end: i64,
    /// While folded: the text before the summary.
    pub collapsed_prefix: Option<String>,
    /// While folded: the summary (`{ … 3 keys }`, ` … 2 nodes `).
    pub collapsed_summary: Option<String>,
    /// While folded: the text after the summary (`,`, `</tag>`).
    pub collapsed_suffix: Option<String>,
    /// XML line category, for highlighting.
    pub xml_kind: Option<String>,
}

/// A response or request body formatted and indexed natively: the text and its
/// line, fold and search data stay in Rust, and the viewer reads only the rows
/// it shows.
#[class]
pub struct BodyDocument {
    doc: Document,
}

#[class]
impl BodyDocument {
    /// `json`, `xml` or `text` (invalid JSON is `text`).
    #[getter]
    pub fn language(&self) -> String {
        self.doc.language().as_str().to_string()
    }

    /// Number of lines.
    #[getter]
    pub fn line_count(&self) -> u32 {
        self.doc.line_count()
    }

    /// Characters of the longest line.
    #[getter]
    pub fn max_line_chars(&self) -> u32 {
        self.doc.max_line_chars()
    }

    /// The row of line `index` (0-based).
    pub fn row(&self, index: u32) -> BodyRow {
        let r = self.doc.row(index);
        BodyRow {
            line_number: r.line_number,
            text: r.text,
            hidden_chars: r.hidden_chars,
            fold_end: r.fold_end.map(i64::from).unwrap_or(-1),
            collapsed_prefix: r.collapsed_prefix,
            collapsed_summary: r.collapsed_summary,
            collapsed_suffix: r.collapsed_suffix,
            xml_kind: r.xml_kind.map(|k| k.as_str().to_string()),
        }
    }

    /// Indices of the lines shown while the blocks starting at `folded` are collapsed.
    pub fn visible_lines(&self, folded: Vec<u32>) -> Vec<u32> {
        self.doc.visible_lines(&folded)
    }

    /// Indices of the lines that start a foldable block.
    pub fn foldable_lines(&self) -> Vec<u32> {
        self.doc.foldable_lines()
    }

    /// Fold start lines enclosing line `index`, outermost first.
    pub fn ancestors(&self, index: u32) -> Vec<u32> {
        self.doc.ancestors(index)
    }

    /// The whole formatted text.
    pub fn text(&self) -> String {
        self.doc.text().to_string()
    }

    /// Searches every line (folded ones too) and keeps the matches; returns how many.
    pub fn search(&mut self, query: String, case_sensitive: bool) -> u32 {
        self.doc.search(&query, case_sensitive)
    }

    /// Forgets the last search.
    pub fn clear_search(&mut self) {
        self.doc.clear_search();
    }

    /// Matches of the last search.
    #[getter]
    pub fn match_count(&self) -> u32 {
        self.doc.match_count()
    }

    /// The last search stopped at its match limit.
    #[getter]
    pub fn search_truncated(&self) -> bool {
        self.doc.search_truncated()
    }

    /// Line of match `index`, or -1.
    pub fn match_line(&self, index: u32) -> i64 {
        self.doc.match_at(index).map(|m| i64::from(m.line)).unwrap_or(-1)
    }

    /// `[matchIndex, startCol, endCol, ...]` on line `line` (UTF-16 columns).
    pub fn line_matches(&self, line: u32) -> Vec<u32> {
        self.doc.line_matches(line)
    }

    /// Matches inside the block line `line` starts.
    pub fn hidden_match_count(&self, line: u32) -> u32 {
        self.doc.hidden_match_count(line)
    }
}

/// Formatting of large bodies off the engine thread.
#[module]
pub struct BodyFormat;

#[module]
impl BodyFormat {
    /// Builds the document of `text` as `language` (`json`, `xml`, or plain text) on a worker thread.
    pub async fn build(text: String, language: String) -> Result<Instance<BodyDocument>, String> {
        let doc = blocking(move || model::build(&text, &language))
            .await
            .map_err(|e| e.to_string())?;
        Ok(Instance::new(BodyDocument { doc }))
    }

    /// Pretty-prints JSON with 2-space indentation, keeping every token as written.
    pub async fn pretty_json(text: String) -> Result<String, String> {
        blocking(move || model::build_json(&text).map(|d| d.text().to_string()))
            .await
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Invalid JSON".to_string())
    }

    /// Removes the whitespace between JSON tokens, keeping every token as written.
    pub async fn minify_json(text: String) -> Result<String, String> {
        blocking(move || model::minify_json(&text))
            .await
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Invalid JSON".to_string())
    }
}
