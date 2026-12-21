//! Cookie jars by id: the persistent `workspace` jar of manual sends, and
//! short-lived jars of runs (one per run, so runs and schedules do not leak
//! sessions into each other or into manual requests).

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};

use cookie_store::{CookieDomain, CookieExpiration, CookieStore, RawCookie};
use url::Url;

pub const WORKSPACE_JAR: &str = "workspace";

pub type Jar = Arc<Mutex<CookieStore>>;

static JARS: LazyLock<Mutex<HashMap<String, Jar>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_JAR: AtomicU64 = AtomicU64::new(1);

fn jars() -> MutexGuard<'static, HashMap<String, Jar>> {
    JARS.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn lock(jar: &Jar) -> MutexGuard<'_, CookieStore> {
    jar.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The jar `id`; the workspace jar always exists.
pub fn get(id: &str) -> Option<Jar> {
    let mut all = jars();
    if id == WORKSPACE_JAR {
        let jar = all
            .entry(WORKSPACE_JAR.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(CookieStore::new())));
        return Some(jar.clone());
    }
    all.get(id).cloned()
}

/// Makes an empty jar, or a copy of `copy_from`, and returns its id.
pub fn create(copy_from: Option<&str>) -> Result<String, String> {
    let store = match copy_from {
        Some(source) => {
            let jar = get(source).ok_or_else(|| format!("Unknown cookie jar `{source}`"))?;
            lock(&jar).clone()
        }
        None => CookieStore::new(),
    };
    let id = format!("jar-{}", NEXT_JAR.fetch_add(1, Ordering::Relaxed));
    jars().insert(id.clone(), Arc::new(Mutex::new(store)));
    Ok(id)
}

/// Forgets jar `id`. The workspace jar is cleared instead.
pub fn drop_jar(id: &str) -> bool {
    if id == WORKSPACE_JAR {
        if let Some(jar) = get(id) {
            lock(&jar).clear();
        }
        return true;
    }
    jars().remove(id).is_some()
}

/// Cookie name/value pairs the jar sends to `url`.
pub fn request_pairs(jar: &Jar, url: &Url) -> Vec<(String, String)> {
    lock(jar)
        .get_request_values(url)
        .map(|(name, value)| (name.to_string(), value.to_string()))
        .collect()
}

/// Stores the `Set-Cookie` values of a response from `url`.
pub fn store_response(jar: &Jar, url: &Url, set_cookie_values: &[String]) {
    if set_cookie_values.is_empty() {
        return;
    }
    let cookies = set_cookie_values
        .iter()
        .filter_map(|value| RawCookie::parse(value.clone()).ok());
    lock(jar).store_response_cookies(cookies, url);
}

/// The request's own `Cookie` header with the jar's cookies appended; a
/// cookie the request names itself wins over the jar's.
pub fn merge_header(explicit: Option<&str>, jar_pairs: &[(String, String)]) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    let mut names: HashSet<String> = HashSet::new();
    if let Some(header) = explicit {
        for part in header.split(';') {
            let part = part.trim();
            if part.is_empty() {
                continue;
            }
            let name = part.split('=').next().unwrap_or("").trim();
            names.insert(name.to_string());
            parts.push(part.to_string());
        }
    }
    for (name, value) in jar_pairs {
        if names.contains(name) {
            continue;
        }
        parts.push(format!("{name}={value}"));
    }
    if parts.is_empty() { None } else { Some(parts.join("; ")) }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CookieRecord {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub host_only: bool,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    pub same_site: Option<String>,
    /// Unix time in milliseconds; `None`: a session cookie.
    pub expires_ms: Option<f64>,
}

fn domain_of(domain: &CookieDomain) -> (String, bool) {
    match domain {
        CookieDomain::HostOnly(d) => (d.clone(), true),
        CookieDomain::Suffix(d) => (d.clone(), false),
        CookieDomain::NotPresent | CookieDomain::Empty => (String::new(), true),
    }
}

/// The jar's unexpired cookies, sorted by domain, path and name.
pub fn list(jar: &Jar) -> Vec<CookieRecord> {
    let store = lock(jar);
    let mut out: Vec<CookieRecord> = store
        .iter_unexpired()
        .map(|c| {
            let (domain, host_only) = domain_of(&c.domain);
            let expires_ms = match &c.expires {
                CookieExpiration::AtUtc(at) => Some((at.unix_timestamp_nanos() / 1_000_000) as f64),
                CookieExpiration::SessionEnd => None,
            };
            CookieRecord {
                name: c.name().to_string(),
                value: c.value().to_string(),
                domain,
                host_only,
                path: String::from(&c.path),
                secure: c.secure().unwrap_or(false),
                http_only: c.http_only().unwrap_or(false),
                same_site: c.same_site().map(|s| s.to_string()),
                expires_ms,
            }
        })
        .collect();
    out.sort_by(|a, b| {
        (a.domain.as_str(), a.path.as_str(), a.name.as_str())
            .cmp(&(b.domain.as_str(), b.path.as_str(), b.name.as_str()))
    });
    out
}

/// Stores `set_cookie` (a `Set-Cookie` header value) as if `url` sent it.
pub fn set(jar: &Jar, url: &str, set_cookie: &str) -> Result<(), String> {
    let url = Url::parse(url).map_err(|e| format!("Invalid cookie URL `{url}`: {e}"))?;
    let raw = RawCookie::parse(set_cookie.to_string()).map_err(|e| format!("Invalid cookie: {e}"))?;
    lock(jar)
        .insert_raw(&raw, &url)
        .map(|_| ())
        .map_err(|e| format!("Cookie rejected: {e}"))
}

pub fn remove(jar: &Jar, domain: &str, path: &str, name: &str) -> bool {
    lock(jar).remove(domain, path, name).is_some()
}

/// Removes every cookie, or those of `domain`; returns how many.
pub fn clear(jar: &Jar, domain: Option<&str>) -> u32 {
    let mut store = lock(jar);
    match domain {
        None => {
            let count = store.iter_any().count() as u32;
            store.clear();
            count
        }
        Some(target) => {
            let doomed: Vec<(String, String, String)> = store
                .iter_any()
                .filter(|c| domain_of(&c.domain).0 == target)
                .map(|c| (domain_of(&c.domain).0, String::from(&c.path), c.name().to_string()))
                .collect();
            for (d, p, n) in &doomed {
                store.remove(d, p, n);
            }
            doomed.len() as u32
        }
    }
}

/// The jar as JSON, session cookies included, expired ones left out.
pub fn export_json(jar: &Jar) -> Result<String, String> {
    let mut store = lock(jar).clone();
    let expired: Vec<(String, String, String)> = store
        .iter_any()
        .filter(|c| c.is_expired())
        .map(|c| (domain_of(&c.domain).0, String::from(&c.path), c.name().to_string()))
        .collect();
    for (d, p, n) in &expired {
        store.remove(d, p, n);
    }
    let mut buf = Vec::new();
    cookie_store::serde::json::save_incl_expired_and_nonpersistent(&store, &mut buf)
        .map_err(|e| e.to_string())?;
    String::from_utf8(buf).map_err(|e| e.to_string())
}

/// Replaces the jar's cookies with those of `json` (from `export_json`),
/// skipping expired ones; returns how many it holds.
pub fn import_json(jar: &Jar, json: &str) -> Result<u32, String> {
    let loaded = cookie_store::serde::json::load(std::io::Cursor::new(json.as_bytes()))
        .map_err(|e| e.to_string())?;
    let count = loaded.iter_unexpired().count() as u32;
    *lock(jar) = loaded;
    Ok(count)
}

/// The `Cookie` header value the jar sends to `url` (`ws:`/`wss:` match as
/// `http:`/`https:`).
pub fn header_for(jar: &Jar, url: &str) -> Result<String, String> {
    let mut parsed = Url::parse(url).map_err(|e| format!("Invalid URL `{url}`: {e}"))?;
    let scheme = match parsed.scheme() {
        "ws" => Some("http"),
        "wss" => Some("https"),
        _ => None,
    };
    if let Some(scheme) = scheme {
        let _ = parsed.set_scheme(scheme);
    }
    Ok(request_pairs(jar, &parsed)
        .into_iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("; "))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fresh() -> Jar {
        Arc::new(Mutex::new(CookieStore::new()))
    }

    #[test]
    fn matches_domain_path_and_secure_flags() {
        let jar = fresh();
        let url = Url::parse("https://api.example.com/v1/login").unwrap();
        store_response(
            &jar,
            &url,
            &[
                "sid=abc; Path=/; HttpOnly".to_string(),
                "scoped=1; Path=/v1/admin".to_string(),
                "wide=2; Domain=example.com; Path=/".to_string(),
                "sec=3; Secure; Path=/".to_string(),
            ],
        );
        let names = |u: &str| {
            let mut n: Vec<String> = request_pairs(&jar, &Url::parse(u).unwrap())
                .into_iter()
                .map(|(name, _)| name)
                .collect();
            n.sort();
            n
        };
        assert_eq!(names("https://api.example.com/v1/items"), ["sec", "sid", "wide"]);
        assert_eq!(names("https://api.example.com/v1/admin/x"), ["scoped", "sec", "sid", "wide"]);
        assert_eq!(names("http://api.example.com/"), ["sid", "wide"]);
        assert_eq!(names("https://other.example.com/"), ["wide"]);
        assert_eq!(header_for(&jar, "wss://api.example.com/socket").unwrap().split("; ").count(), 3);
    }

    #[test]
    fn merges_explicit_cookies_first_and_skips_shadowed_names() {
        let merged = merge_header(
            Some("a=1; b=2"),
            &[("b".into(), "jar".into()), ("c".into(), "3".into())],
        );
        assert_eq!(merged.as_deref(), Some("a=1; b=2; c=3"));
        assert_eq!(merge_header(None, &[]), None);
    }

    #[test]
    fn expired_cookies_are_removed_and_session_cookies_survive_export() {
        let jar = fresh();
        let url = Url::parse("https://example.com/").unwrap();
        store_response(
            &jar,
            &url,
            &[
                "keep=1; Path=/".to_string(),
                "old=2; Path=/; Expires=Thu, 01 Jan 1970 00:00:01 GMT".to_string(),
            ],
        );
        assert_eq!(list(&jar).iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["keep"]);
        let json = export_json(&jar).unwrap();
        let other = fresh();
        assert_eq!(import_json(&other, &json).unwrap(), 1);
        assert_eq!(list(&other)[0].expires_ms, None);
        assert_eq!(clear(&other, Some("example.com")), 1);
        assert!(list(&other).is_empty());
    }
}
