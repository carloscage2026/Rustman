//! Line-based, foldable and searchable document model for large HTTP bodies.
//!
//! The whole document (formatted text, line index and fold metadata) lives in
//! Rust; the UI asks for the rows it shows. Built off the engine thread.

/// Longest part of a line handed to the UI; the rest is reported as hidden.
pub const MAX_DISPLAY_CHARS: usize = 4_000;
/// Raw/plain documents split longer lines into rows of this many chars.
pub const PLAIN_CHUNK_CHARS: usize = 4_000;
/// Search stops collecting after this many matches.
pub const MAX_SEARCH_MATCHES: usize = 10_000;

const NO_LINE: u32 = u32::MAX;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Language {
    Json,
    Xml,
    Text,
}

impl Language {
    pub fn as_str(self) -> &'static str {
        match self {
            Language::Json => "json",
            Language::Xml => "xml",
            Language::Text => "text",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContainerKind {
    Object,
    Array,
    Element,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum XmlLineKind {
    Open,
    Close,
    Inline,
    SelfClose,
    Comment,
    Cdata,
    Decl,
    Text,
}

impl XmlLineKind {
    pub fn as_str(self) -> &'static str {
        match self {
            XmlLineKind::Open => "open",
            XmlLineKind::Close => "close",
            XmlLineKind::Inline => "inline",
            XmlLineKind::SelfClose => "selfClose",
            XmlLineKind::Comment => "comment",
            XmlLineKind::Cdata => "cdata",
            XmlLineKind::Decl => "decl",
            XmlLineKind::Text => "text",
        }
    }
}

#[derive(Debug, Clone)]
struct LineMeta {
    /// Line index where this line's foldable block ends (inclusive).
    fold_end: u32,
    /// Line index of the innermost enclosing fold start.
    parent: u32,
    kind: Option<ContainerKind>,
    child_count: u32,
    xml_kind: Option<XmlLineKind>,
}

impl LineMeta {
    fn plain(parent: u32) -> Self {
        LineMeta {
            fold_end: NO_LINE,
            parent,
            kind: None,
            child_count: 0,
            xml_kind: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchMatch {
    pub line: u32,
    /// UTF-16 columns, as JS strings count them.
    pub start: u32,
    pub end: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    pub line_number: u32,
    pub text: String,
    /// Chars of the line left out of `text` (very long lines).
    pub hidden_chars: u32,
    pub fold_end: Option<u32>,
    pub collapsed_prefix: Option<String>,
    pub collapsed_summary: Option<String>,
    pub collapsed_suffix: Option<String>,
    pub xml_kind: Option<XmlLineKind>,
}

#[derive(Debug, Default)]
pub struct Document {
    language: Option<Language>,
    text: String,
    /// Byte offset of each line start in `text`; lines are joined by `\n`.
    starts: Vec<u32>,
    meta: Vec<LineMeta>,
    max_line_chars: u32,
    matches: Vec<SearchMatch>,
    search_truncated: bool,
}

impl Document {
    pub fn language(&self) -> Language {
        self.language.unwrap_or(Language::Text)
    }

    pub fn line_count(&self) -> u32 {
        self.starts.len() as u32
    }

    pub fn max_line_chars(&self) -> u32 {
        self.max_line_chars
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn line(&self, index: u32) -> &str {
        let i = index as usize;
        if i >= self.starts.len() {
            return "";
        }
        let start = self.starts[i] as usize;
        let end = if i + 1 < self.starts.len() {
            self.starts[i + 1] as usize - 1
        } else {
            self.text.len()
        };
        &self.text[start..end]
    }

    pub fn foldable_lines(&self) -> Vec<u32> {
        self.meta
            .iter()
            .enumerate()
            .filter(|(_, m)| m.fold_end != NO_LINE)
            .map(|(i, _)| i as u32)
            .collect()
    }

    /// Line indices shown with `folded` (fold start lines) collapsed.
    pub fn visible_lines(&self, folded: &[u32]) -> Vec<u32> {
        let n = self.meta.len();
        let mut is_folded = vec![false; n];
        for &f in folded {
            if let Some(slot) = is_folded.get_mut(f as usize) {
                *slot = self.meta[f as usize].fold_end != NO_LINE;
            }
        }
        let mut out = Vec::with_capacity(n);
        let mut i = 0usize;
        while i < n {
            out.push(i as u32);
            let end = self.meta[i].fold_end;
            if is_folded[i] && end != NO_LINE {
                i = end as usize + 1;
            } else {
                i += 1;
            }
        }
        out
    }

    /// Fold start lines enclosing `index`, outermost first.
    pub fn ancestors(&self, index: u32) -> Vec<u32> {
        let mut out = Vec::new();
        let mut cursor = self
            .meta
            .get(index as usize)
            .map(|m| m.parent)
            .unwrap_or(NO_LINE);
        while cursor != NO_LINE && out.len() < self.meta.len() {
            out.push(cursor);
            cursor = self.meta[cursor as usize].parent;
        }
        out.reverse();
        out
    }

    pub fn row(&self, index: u32) -> Row {
        let i = index as usize;
        let line = self.line(index);
        let (text, hidden_chars) = truncate_chars(line, MAX_DISPLAY_CHARS);
        let Some(meta) = self.meta.get(i) else {
            return Row {
                line_number: index + 1,
                text,
                hidden_chars,
                fold_end: None,
                collapsed_prefix: None,
                collapsed_summary: None,
                collapsed_suffix: None,
                xml_kind: None,
            };
        };
        let mut row = Row {
            line_number: index + 1,
            text,
            hidden_chars,
            fold_end: None,
            collapsed_prefix: None,
            collapsed_summary: None,
            collapsed_suffix: None,
            xml_kind: meta.xml_kind,
        };
        if meta.fold_end != NO_LINE {
            row.fold_end = Some(meta.fold_end);
            let close = self.line(meta.fold_end);
            let n = meta.child_count;
            match meta.kind {
                Some(ContainerKind::Object) | Some(ContainerKind::Array) => {
                    let prefix = &line[..line.len().saturating_sub(1)];
                    row.collapsed_prefix = Some(truncate_chars(prefix, MAX_DISPLAY_CHARS).0);
                    let is_obj = meta.kind == Some(ContainerKind::Object);
                    row.collapsed_summary = Some(if is_obj {
                        format!("{{ … {n} {} }}", if n == 1 { "key" } else { "keys" })
                    } else {
                        format!("[ … {n} {} ]", if n == 1 { "item" } else { "items" })
                    });
                    let trimmed = close.trim_start();
                    row.collapsed_suffix = Some(trimmed.get(1..).unwrap_or("").to_string());
                }
                Some(ContainerKind::Element) => {
                    row.collapsed_prefix = Some(truncate_chars(line, MAX_DISPLAY_CHARS).0);
                    row.collapsed_summary = Some(if n > 0 {
                        format!(" … {n} {} ", if n == 1 { "node" } else { "nodes" })
                    } else {
                        " … ".to_string()
                    });
                    row.collapsed_suffix =
                        Some(truncate_chars(close.trim_start(), MAX_DISPLAY_CHARS).0);
                }
                None => {}
            }
        }
        row
    }

    // ---------------------------------------------------------------------
    // Search
    // ---------------------------------------------------------------------

    /// Finds `query` in every line (folded ones too). Returns the count.
    pub fn search(&mut self, query: &str, case_sensitive: bool) -> u32 {
        self.matches.clear();
        self.search_truncated = false;
        if query.is_empty() {
            return 0;
        }
        let needle: Vec<char> = if case_sensitive {
            query.chars().collect()
        } else {
            query.chars().map(lower_char).collect()
        };
        let mut matches: Vec<SearchMatch> = Vec::new();
        let mut truncated = false;
        let ascii_needle: Option<Vec<u8>> = query
            .is_ascii()
            .then(|| needle.iter().map(|&c| c as u8).collect());
        let mut hay: Vec<char> = Vec::new();
        let mut utf16: Vec<u32> = Vec::new();
        'lines: for li in 0..self.starts.len() {
            let line = self.line(li as u32);
            if line.len() < needle.len() {
                continue;
            }
            // ASCII line: byte offsets are UTF-16 columns.
            if let (Some(nb), true) = (&ascii_needle, line.is_ascii()) {
                let hb = line.as_bytes();
                let m = nb.len();
                let mut i = 0usize;
                while i + m <= hb.len() {
                    let hit = if case_sensitive {
                        &hb[i..i + m] == nb.as_slice()
                    } else {
                        hb[i..i + m].eq_ignore_ascii_case(nb)
                    };
                    if hit {
                        if matches.len() >= MAX_SEARCH_MATCHES {
                            truncated = true;
                            break 'lines;
                        }
                        matches.push(SearchMatch {
                            line: li as u32,
                            start: i as u32,
                            end: (i + m) as u32,
                        });
                        i += m.max(1);
                    } else {
                        i += 1;
                    }
                }
                continue;
            }
            hay.clear();
            utf16.clear();
            let mut pos16 = 0u32;
            for c in line.chars() {
                utf16.push(pos16);
                pos16 += c.len_utf16() as u32;
                hay.push(if case_sensitive { c } else { lower_char(c) });
            }
            utf16.push(pos16);
            let m = needle.len();
            let mut i = 0usize;
            while i + m <= hay.len() {
                if hay[i] == needle[0] && hay[i..i + m] == needle[..] {
                    if matches.len() >= MAX_SEARCH_MATCHES {
                        truncated = true;
                        break 'lines;
                    }
                    matches.push(SearchMatch {
                        line: li as u32,
                        start: utf16[i],
                        end: utf16[i + m],
                    });
                    i += m.max(1);
                } else {
                    i += 1;
                }
            }
        }
        self.matches = matches;
        self.search_truncated = truncated;
        self.matches.len() as u32
    }

    pub fn clear_search(&mut self) {
        self.matches.clear();
        self.search_truncated = false;
    }

    pub fn match_count(&self) -> u32 {
        self.matches.len() as u32
    }

    pub fn search_truncated(&self) -> bool {
        self.search_truncated
    }

    pub fn match_at(&self, index: u32) -> Option<&SearchMatch> {
        self.matches.get(index as usize)
    }

    fn first_match_at_or_after_line(&self, line: u32) -> usize {
        self.matches.partition_point(|m| m.line < line)
    }

    /// `[matchIndex, start, end, ...]` for the matches on `line`.
    pub fn line_matches(&self, line: u32) -> Vec<u32> {
        let mut out = Vec::new();
        let mut i = self.first_match_at_or_after_line(line);
        while let Some(m) = self.matches.get(i) {
            if m.line != line {
                break;
            }
            out.extend_from_slice(&[i as u32, m.start, m.end]);
            i += 1;
        }
        out
    }

    /// Matches inside the block that `line` starts (excluding `line`).
    pub fn hidden_match_count(&self, line: u32) -> u32 {
        let Some(meta) = self.meta.get(line as usize) else {
            return 0;
        };
        if meta.fold_end == NO_LINE {
            return 0;
        }
        let a = self.first_match_at_or_after_line(line + 1);
        let b = self.first_match_at_or_after_line(meta.fold_end + 1);
        (b - a) as u32
    }

    // ---------------------------------------------------------------------
    // Building helpers
    // ---------------------------------------------------------------------

    fn push_line(&mut self, line: &str, meta: LineMeta) -> u32 {
        if !self.starts.is_empty() {
            self.text.push('\n');
        }
        self.starts.push(self.text.len() as u32);
        self.text.push_str(line);
        let chars = line.chars().count() as u32;
        if chars > self.max_line_chars {
            self.max_line_chars = chars;
        }
        self.meta.push(meta);
        (self.starts.len() - 1) as u32
    }

    fn finish(mut self, language: Language) -> Self {
        self.language = Some(language);
        if self.starts.is_empty() {
            self.push_line("", LineMeta::plain(NO_LINE));
        }
        self
    }
}

fn lower_char(c: char) -> char {
    if c.is_ascii() {
        c.to_ascii_lowercase()
    } else {
        let mut it = c.to_lowercase();
        match (it.next(), it.next()) {
            (Some(l), None) if l.len_utf16() == c.len_utf16() => l,
            _ => c,
        }
    }
}

fn truncate_chars(s: &str, max: usize) -> (String, u32) {
    if s.len() <= max {
        return (s.to_string(), 0);
    }
    match s.char_indices().nth(max) {
        Some((byte, _)) => {
            let hidden = s[byte..].chars().count() as u32;
            (s[..byte].to_string(), hidden)
        }
        None => (s.to_string(), 0),
    }
}

// -------------------------------------------------------------------------
// Plain text
// -------------------------------------------------------------------------

/// Lines as they are, long ones split into rows of `PLAIN_CHUNK_CHARS`.
pub fn build_plain(input: &str) -> Document {
    let mut doc = Document::default();
    for raw in input.split('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if line.len() <= PLAIN_CHUNK_CHARS {
            doc.push_line(line, LineMeta::plain(NO_LINE));
            continue;
        }
        let mut rest = line;
        while !rest.is_empty() {
            let cut = rest
                .char_indices()
                .nth(PLAIN_CHUNK_CHARS)
                .map(|(b, _)| b)
                .unwrap_or(rest.len());
            doc.push_line(&rest[..cut], LineMeta::plain(NO_LINE));
            rest = &rest[cut..];
        }
    }
    doc.finish(Language::Text)
}

// -------------------------------------------------------------------------
// JSON: re-indents the original tokens (numbers, escapes and key order stay
// exactly as sent), in the layout of `JSON.stringify(value, null, 2)`.
// -------------------------------------------------------------------------

pub fn is_valid_json(input: &str) -> bool {
    serde_json::from_str::<serde::de::IgnoredAny>(input).is_ok()
}

struct JsonFrame {
    start_line: u32,
    kind: ContainerKind,
    count: u32,
}

pub fn build_json(input: &str) -> Option<Document> {
    if !is_valid_json(input) {
        return None;
    }
    let bytes = input.as_bytes();
    let mut doc = Document::default();
    let mut stack: Vec<JsonFrame> = Vec::new();
    let mut line = String::new();
    let mut depth = 0usize;
    let mut i = 0usize;

    let skip_ws = |mut j: usize| {
        while j < bytes.len() && matches!(bytes[j], b' ' | b'\t' | b'\n' | b'\r') {
            j += 1;
        }
        j
    };
    let parent_of = |stack: &Vec<JsonFrame>| stack.last().map(|f| f.start_line).unwrap_or(NO_LINE);
    let indent = |line: &mut String, depth: usize| {
        for _ in 0..depth {
            line.push_str("  ");
        }
    };

    // A value begins: count it in its container (arrays count items; objects
    // count keys, done when the key is read).
    fn note_array_item(stack: &mut [JsonFrame]) {
        if let Some(top) = stack.last_mut() {
            if top.kind == ContainerKind::Array {
                top.count += 1;
            }
        }
    }

    while i < bytes.len() {
        i = skip_ws(i);
        if i >= bytes.len() {
            break;
        }
        match bytes[i] {
            b'{' | b'[' => {
                let open = bytes[i];
                let close = if open == b'{' { b'}' } else { b']' };
                note_array_item(&mut stack);
                let j = skip_ws(i + 1);
                if j < bytes.len() && bytes[j] == close {
                    line.push(open as char);
                    line.push(close as char);
                    i = j + 1;
                    continue;
                }
                line.push(open as char);
                let parent = parent_of(&stack);
                let kind = if open == b'{' {
                    ContainerKind::Object
                } else {
                    ContainerKind::Array
                };
                let start = doc.push_line(
                    &line,
                    LineMeta {
                        fold_end: NO_LINE,
                        parent,
                        kind: Some(kind),
                        child_count: 0,
                        xml_kind: None,
                    },
                );
                stack.push(JsonFrame {
                    start_line: start,
                    kind,
                    count: 0,
                });
                depth += 1;
                line.clear();
                indent(&mut line, depth);
                i += 1;
            }
            b'}' | b']' => {
                let frame = stack.pop()?;
                depth = depth.saturating_sub(1);
                if !line.trim().is_empty() {
                    let parent = frame.start_line;
                    doc.push_line(&line, LineMeta::plain(parent));
                }
                line.clear();
                indent(&mut line, depth);
                line.push(bytes[i] as char);
                let j = skip_ws(i + 1);
                let comma = j < bytes.len() && bytes[j] == b',';
                if comma {
                    line.push(',');
                }
                let end = doc.push_line(&line, LineMeta::plain(frame.start_line));
                let start_meta = &mut doc.meta[frame.start_line as usize];
                start_meta.fold_end = end;
                start_meta.child_count = frame.count;
                line.clear();
                indent(&mut line, depth);
                i = if comma { j + 1 } else { i + 1 };
            }
            b',' => {
                line.push(',');
                let parent = parent_of(&stack);
                doc.push_line(&line, LineMeta::plain(parent));
                line.clear();
                indent(&mut line, depth);
                i += 1;
            }
            b':' => {
                line.push_str(": ");
                i += 1;
            }
            b'"' => {
                let start = i;
                i += 1;
                while i < bytes.len() {
                    match bytes[i] {
                        b'\\' => i += 2,
                        b'"' => {
                            i += 1;
                            break;
                        }
                        _ => i += 1,
                    }
                }
                i = i.min(bytes.len());
                let j = skip_ws(i);
                if j < bytes.len() && bytes[j] == b':' {
                    if let Some(top) = stack.last_mut() {
                        top.count += 1;
                    }
                } else {
                    note_array_item(&mut stack);
                }
                line.push_str(&input[start..i]);
            }
            _ => {
                let start = i;
                while i < bytes.len()
                    && !matches!(bytes[i], b',' | b'}' | b']' | b':' | b' ' | b'\t' | b'\n' | b'\r')
                {
                    i += 1;
                }
                note_array_item(&mut stack);
                line.push_str(&input[start..i]);
            }
        }
    }
    if !line.trim().is_empty() {
        doc.push_line(&line, LineMeta::plain(NO_LINE));
    }
    Some(doc.finish(Language::Json))
}

// -------------------------------------------------------------------------
// XML (ported from the JS `tokenizeXml` / `buildXmlDocument`)
// -------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum XmlTokKind {
    Decl,
    Comment,
    Cdata,
    Open,
    Close,
    SelfClose,
    Text,
}

struct XmlTok<'a> {
    kind: XmlTokKind,
    value: &'a str,
    tag: &'a str,
}

fn xml_tag_name(tag: &str) -> &str {
    let t = tag.strip_prefix("</").or_else(|| tag.strip_prefix('<')).unwrap_or(tag);
    let t = t.trim_start();
    let end = t
        .find(|c: char| c.is_whitespace() || c == '/' || c == '>')
        .unwrap_or(t.len());
    &t[..end]
}

fn tokenize_xml(input: &str) -> Vec<XmlTok<'_>> {
    let b = input.as_bytes();
    let len = b.len();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < len {
        if b[i] != b'<' {
            let end = input[i..].find('<').map(|p| i + p).unwrap_or(len);
            out.push(XmlTok { kind: XmlTokKind::Text, value: &input[i..end], tag: "" });
            i = end;
            continue;
        }
        let rest = &input[i..];
        let simple = |open: &str, close: &str, kind: XmlTokKind| -> Option<(XmlTokKind, usize)> {
            if rest.starts_with(open) {
                let end = rest[open.len()..]
                    .find(close)
                    .map(|p| open.len() + p + close.len())
                    .unwrap_or(rest.len());
                Some((kind, end))
            } else {
                None
            }
        };
        if let Some((kind, n)) = simple("<!--", "-->", XmlTokKind::Comment)
            .or_else(|| simple("<![CDATA[", "]]>", XmlTokKind::Cdata))
            .or_else(|| simple("<?", "?>", XmlTokKind::Decl))
        {
            out.push(XmlTok { kind, value: &input[i..i + n], tag: "" });
            i += n;
            continue;
        }
        if rest.starts_with("<!") {
            let mut j = i + 2;
            let mut depth = 0i32;
            let mut quote: u8 = 0;
            while j < len {
                let ch = b[j];
                if quote != 0 {
                    if ch == quote {
                        quote = 0;
                    }
                } else if ch == b'"' || ch == b'\'' {
                    quote = ch;
                } else if ch == b'[' {
                    depth += 1;
                } else if ch == b']' {
                    depth = (depth - 1).max(0);
                } else if ch == b'>' && depth == 0 {
                    j += 1;
                    break;
                }
                j += 1;
            }
            let j = j.min(len);
            out.push(XmlTok { kind: XmlTokKind::Decl, value: &input[i..j], tag: "" });
            i = j;
            continue;
        }
        let mut j = i + 1;
        let mut quote: u8 = 0;
        while j < len {
            let ch = b[j];
            if quote != 0 {
                if ch == quote {
                    quote = 0;
                }
            } else if ch == b'"' || ch == b'\'' {
                quote = ch;
            } else if ch == b'>' {
                j += 1;
                break;
            }
            j += 1;
        }
        let j = j.min(len);
        let raw = &input[i..j];
        let tag = xml_tag_name(raw);
        let kind = if raw.starts_with("</") {
            XmlTokKind::Close
        } else if raw.ends_with("/>") {
            XmlTokKind::SelfClose
        } else {
            XmlTokKind::Open
        };
        out.push(XmlTok { kind, value: raw, tag });
        i = j;
    }
    out
}

struct XmlFrame<'a> {
    tag: &'a str,
    start_line: u32,
    depth: usize,
    children: u32,
}

pub fn build_xml(input: &str) -> Document {
    let trimmed = input.trim();
    if trimmed.is_empty() || !trimmed.contains('<') {
        let mut doc = build_plain(input);
        for m in &mut doc.meta {
            m.xml_kind = Some(XmlLineKind::Text);
        }
        doc.language = Some(Language::Xml);
        return doc;
    }
    let toks = tokenize_xml(trimmed);
    let mut doc = Document::default();
    let mut stack: Vec<XmlFrame> = Vec::new();
    let pad = |depth: usize| "  ".repeat(depth);

    fn note_child(stack: &mut [XmlFrame]) {
        if let Some(top) = stack.last_mut() {
            top.children += 1;
        }
    }
    let leaf = |doc: &mut Document, text: String, parent: u32, kind: XmlLineKind| {
        let mut meta = LineMeta::plain(parent);
        meta.xml_kind = Some(kind);
        doc.push_line(&text, meta);
    };
    let multi = |doc: &mut Document, raw: &str, depth: usize, parent: u32, kind: XmlLineKind| {
        for (p, part) in raw.split('\n').enumerate() {
            let part = part.strip_suffix('\r').unwrap_or(part);
            let part = if p == 0 { part } else { part.trim_start() };
            let mut meta = LineMeta::plain(parent);
            meta.xml_kind = Some(kind);
            doc.push_line(&format!("{}{}", "  ".repeat(depth), part), meta);
        }
    };

    let mut i = 0usize;
    while i < toks.len() {
        let tok = &toks[i];
        let depth = stack.len();
        let parent = stack.last().map(|f| f.start_line).unwrap_or(NO_LINE);
        match tok.kind {
            XmlTokKind::Text => {
                let text = tok.value.trim();
                if !text.is_empty() {
                    note_child(&mut stack);
                    multi(&mut doc, text, depth, parent, XmlLineKind::Text);
                }
                i += 1;
            }
            XmlTokKind::Open => {
                let next = toks.get(i + 1);
                let next2 = toks.get(i + 2);
                if let Some(n) = next {
                    if n.kind == XmlTokKind::Close && n.tag == tok.tag {
                        note_child(&mut stack);
                        leaf(&mut doc, format!("{}{}{}", pad(depth), tok.value, n.value), parent, XmlLineKind::Inline);
                        i += 2;
                        continue;
                    }
                }
                if let (Some(n), Some(n2)) = (next, next2) {
                    if n2.kind == XmlTokKind::Close && n2.tag == tok.tag {
                        let inner = if n.kind == XmlTokKind::Text { n.value.trim() } else { n.value };
                        let single = !inner.contains('\n') && !inner.contains('\r');
                        if single && (n.kind == XmlTokKind::Text || n.kind == XmlTokKind::Cdata) {
                            note_child(&mut stack);
                            leaf(
                                &mut doc,
                                format!("{}{}{}{}", pad(depth), tok.value, inner, n2.value),
                                parent,
                                XmlLineKind::Inline,
                            );
                            i += 3;
                            continue;
                        }
                    }
                }
                note_child(&mut stack);
                let start = doc.push_line(
                    &format!("{}{}", pad(depth), tok.value),
                    LineMeta {
                        fold_end: NO_LINE,
                        parent,
                        kind: Some(ContainerKind::Element),
                        child_count: 0,
                        xml_kind: Some(XmlLineKind::Open),
                    },
                );
                stack.push(XmlFrame { tag: tok.tag, start_line: start, depth, children: 0 });
                i += 1;
            }
            XmlTokKind::Close => {
                match stack.iter().rposition(|f| f.tag == tok.tag) {
                    Some(at) => {
                        while stack.len() - 1 > at {
                            let orphan = stack.pop().unwrap();
                            let m = &mut doc.meta[orphan.start_line as usize];
                            m.fold_end = NO_LINE;
                            m.kind = None;
                        }
                        let frame = stack.pop().unwrap();
                        let mut meta = LineMeta::plain(frame.start_line);
                        meta.xml_kind = Some(XmlLineKind::Close);
                        let end = doc.push_line(&format!("{}{}", pad(frame.depth), tok.value), meta);
                        let m = &mut doc.meta[frame.start_line as usize];
                        m.fold_end = end;
                        m.child_count = frame.children;
                    }
                    None => {
                        leaf(&mut doc, format!("{}{}", pad(depth), tok.value), parent, XmlLineKind::Close);
                    }
                }
                i += 1;
            }
            kind => {
                note_child(&mut stack);
                let line_kind = match kind {
                    XmlTokKind::SelfClose => XmlLineKind::SelfClose,
                    XmlTokKind::Comment => XmlLineKind::Comment,
                    XmlTokKind::Cdata => XmlLineKind::Cdata,
                    _ => XmlLineKind::Decl,
                };
                multi(&mut doc, tok.value, depth, parent, line_kind);
                i += 1;
            }
        }
    }
    while let Some(unclosed) = stack.pop() {
        let m = &mut doc.meta[unclosed.start_line as usize];
        m.fold_end = NO_LINE;
        m.kind = None;
    }
    doc.finish(Language::Xml)
}

/// Builds the document for `language` (`json`, `xml`; anything else is plain
/// text). Invalid JSON falls back to plain text.
pub fn build(input: &str, language: &str) -> Document {
    match language {
        "json" => build_json(input).unwrap_or_else(|| build_plain(input)),
        "xml" => build_xml(input),
        _ => build_plain(input),
    }
}

/// `JSON.stringify(value)`-style minified JSON, keeping the original tokens.
pub fn minify_json(input: &str) -> Option<String> {
    if !is_valid_json(input) {
        return None;
    }
    let b = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < b.len() {
        match b[i] {
            b' ' | b'\t' | b'\n' | b'\r' => i += 1,
            b'"' => {
                let start = i;
                i += 1;
                while i < b.len() {
                    match b[i] {
                        b'\\' => i += 2,
                        b'"' => {
                            i += 1;
                            break;
                        }
                        _ => i += 1,
                    }
                }
                let end = i.min(b.len());
                out.push_str(&input[start..end]);
                i = end;
            }
            _ => {
                let start = i;
                while i < b.len() && !matches!(b[i], b' ' | b'\t' | b'\n' | b'\r' | b'"') {
                    i += 1;
                }
                out.push_str(&input[start..i]);
            }
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"{"user":{"name":"Ada Lovelace","roles":["admin","architect"]},"emptyObj":{},"emptyArr":[],"active":true,"notes":null,"n":1.50,"u":"\u00e9"}"#;

    fn lines(doc: &Document) -> Vec<&str> {
        (0..doc.line_count()).map(|i| doc.line(i)).collect()
    }

    #[test]
    fn json_matches_stringify_layout_and_keeps_tokens() {
        let doc = build_json(SAMPLE).unwrap();
        assert_eq!(
            lines(&doc),
            vec![
                "{",
                "  \"user\": {",
                "    \"name\": \"Ada Lovelace\",",
                "    \"roles\": [",
                "      \"admin\",",
                "      \"architect\"",
                "    ]",
                "  },",
                "  \"emptyObj\": {},",
                "  \"emptyArr\": [],",
                "  \"active\": true,",
                "  \"notes\": null,",
                "  \"n\": 1.50,",
                "  \"u\": \"\\u00e9\"",
                "}",
            ]
        );
        assert_eq!(doc.foldable_lines(), vec![0, 1, 3]);
        let root = doc.row(0);
        assert_eq!(root.fold_end, Some(14));
        assert_eq!(root.collapsed_summary.as_deref(), Some("{ … 7 keys }"));
        assert_eq!(root.collapsed_suffix.as_deref(), Some(""));
        let user = doc.row(1);
        assert_eq!(user.collapsed_prefix.as_deref(), Some("  \"user\": "));
        assert_eq!(user.collapsed_summary.as_deref(), Some("{ … 2 keys }"));
        assert_eq!(user.collapsed_suffix.as_deref(), Some(","));
        assert_eq!(doc.row(3).collapsed_summary.as_deref(), Some("[ … 2 items ]"));
        assert_eq!(doc.visible_lines(&[1]), vec![0, 1, 8, 9, 10, 11, 12, 13, 14]);
        assert_eq!(doc.ancestors(4), vec![0, 1, 3]);
    }

    #[test]
    fn json_scalar_and_nested_arrays() {
        assert_eq!(lines(&build_json("42").unwrap()), vec!["42"]);
        let doc = build_json("[[1,2],[]]").unwrap();
        assert_eq!(lines(&doc), vec!["[", "  [", "    1,", "    2", "  ],", "  []", "]"]);
        assert_eq!(doc.row(0).collapsed_summary.as_deref(), Some("[ … 2 items ]"));
    }

    #[test]
    fn invalid_json_falls_back_to_plain_text() {
        let doc = build("{bad json", "json");
        assert_eq!(doc.language(), Language::Text);
        assert_eq!(lines(&doc), vec!["{bad json"]);
    }

    #[test]
    fn search_counts_hidden_matches_and_uses_utf16_columns() {
        let mut doc = build_json(r#"{"a":{"x":"Alpha","y":"alpha"},"é":"alpha"}"#).unwrap();
        assert_eq!(doc.search("alpha", false), 3);
        assert_eq!(doc.search("alpha", true), 2);
        assert_eq!(doc.search("Alpha", false), 3);
        assert_eq!(doc.hidden_match_count(1), 2);
        let last = doc.match_at(2).unwrap().clone();
        assert_eq!(doc.line(last.line), "  \"é\": \"alpha\"");
        assert_eq!((last.start, last.end), (8, 13));
        assert_eq!(doc.line_matches(last.line), vec![2, 8, 13]);
    }

    #[test]
    fn plain_text_chunks_long_lines() {
        let long = "x".repeat(PLAIN_CHUNK_CHARS * 2 + 5);
        let doc = build_plain(&format!("a\r\n{long}\nb"));
        assert_eq!(doc.line_count(), 5);
        assert_eq!(doc.line(0), "a");
        assert_eq!(doc.line(3).len(), 5);
        assert_eq!(doc.line(4), "b");
    }

    #[test]
    fn long_lines_are_truncated_for_display() {
        let value = "y".repeat(MAX_DISPLAY_CHARS + 50);
        let doc = build_json(&format!("[\"{value}\"]")).unwrap();
        let row = doc.row(1);
        assert_eq!(row.text.chars().count(), MAX_DISPLAY_CHARS);
        assert_eq!(row.hidden_chars, 54);
    }

    #[test]
    fn xml_folds_elements_and_summarizes() {
        let src = "<?xml version=\"1.0\"?>\n<feed xmlns=\"a\">\n  <!-- c -->\n  <title>Rustman</title>\n  <entries>\n    <entry id=\"1\">\n      <author>Ada</author>\n      <summary><![CDATA[Hi <w>]]></summary>\n    </entry>\n    <empty/>\n  </entries>\n</feed>";
        let doc = build_xml(src);
        assert_eq!(doc.foldable_lines(), vec![1, 4, 5]);
        let feed = doc.row(1);
        assert_eq!(feed.collapsed_suffix.as_deref(), Some("</feed>"));
        assert_eq!(feed.collapsed_summary.as_deref(), Some(" … 3 nodes "));
        assert_eq!(doc.row(4).collapsed_summary.as_deref(), Some(" … 2 nodes "));
        assert_eq!(doc.line(3).trim(), "<title>Rustman</title>");
        assert_eq!(doc.ancestors(6), vec![1, 4, 5]);
        let malformed = build_xml("<root><unclosed><ok>hi</ok></root>");
        for l in malformed.foldable_lines() {
            assert!(malformed.row(l).fold_end.unwrap() > l);
        }
    }

    #[test]
    fn minify_keeps_tokens() {
        assert_eq!(
            minify_json("{\n  \"a b\": [1.50, \"x \\\" y\"]\n}").unwrap(),
            "{\"a b\":[1.50,\"x \\\" y\"]}"
        );
        assert!(minify_json("{bad").is_none());
    }
}
