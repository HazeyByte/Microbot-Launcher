//! Client JAR naming, listing and clean-up (libs/client-jars.js and libs/dir-module.js).
use regex::Regex;
use serde_json::{Map, Value};
use std::cmp::Ordering;
use std::path::Path;
use std::sync::LazyLock;

pub const DOWNLOADED_CLIENTS_FILE: &str = "downloaded_clients.json";
const CUSTOM_PREFIX: &str = "custom-";
const CUSTOM_MAX_LEN: usize = 100;
const THREE_DAYS_MS: i64 = 3 * 24 * 60 * 60 * 1000;

static CLIENT_JAR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^microbot-(.+)\.jar$").unwrap());
static OFFICIAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]+(\.[0-9]+)*$").unwrap());
static LEADING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([0-9]+(?:\.[0-9]+)*)").unwrap());

pub fn is_safe_client_version(v: &str) -> bool {
    let len = v.encode_utf16().count();
    len > 0
        && len <= 128
        && v.trim() == v
        && !v.chars().any(|c| "\\/:*?\"<>|".contains(c) || (c as u32) < 0x20)
        && !v.contains("..")
}

/// A picked JAR's file name as a safe "custom-..." version.
pub fn custom_client_version(file_path: &str) -> Option<String> {
    static EXT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.jar$").unwrap());
    static MB: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^microbot-").unwrap());
    static CU: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^custom-").unwrap());
    static BAD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^A-Za-z0-9._-]+").unwrap());
    static DASHES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"-{2,}").unwrap());
    static DOTS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.{2,}").unwrap());
    let base = file_path.rsplit(['\\', '/']).next().unwrap_or("");
    let base = EXT.replace(base, "");
    let base = MB.replace(&base, "");
    let base = CU.replace(&base, "");
    let cleaned = BAD.replace_all(&base, "-");
    let cleaned = DASHES.replace_all(&cleaned, "-");
    let cleaned = DOTS.replace_all(&cleaned, ".");
    let cleaned = cleaned.trim_matches(['-', '.']);
    let cleaned: String = cleaned.chars().take(CUSTOM_MAX_LEN).collect();
    let cleaned = cleaned.trim_end_matches(['-', '.']);
    let version = if cleaned.eq_ignore_ascii_case("custom") || CU.is_match(cleaned) {
        cleaned.to_string()
    } else {
        format!("{CUSTOM_PREFIX}{}", if cleaned.is_empty() { "client" } else { cleaned })
    };
    is_safe_client_version(&version).then_some(version)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Kind {
    Official,
    Custom,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ClientJar {
    pub file: String,
    pub version: String,
    pub kind: Kind,
    pub label: String,
}

pub fn parse_client_jar(file: &str) -> Option<ClientJar> {
    let version = CLIENT_JAR.captures(file)?[1].to_string();
    let lower = version.to_ascii_lowercase();
    let nightly = lower.strip_prefix("nightly").is_some_and(|rest| rest.is_empty() || rest.starts_with('-'));
    if !is_safe_client_version(&version) || lower.starts_with("launcher") || nightly {
        return None;
    }
    let kind = if OFFICIAL.is_match(&version) { Kind::Official } else { Kind::Custom };
    Some(ClientJar { file: file.to_string(), label: version.clone(), version, kind })
}

fn version_parts(version: &str) -> Option<Vec<f64>> {
    LEADING
        .captures(version)
        .map(|m| m[1].split('.').map(|p| p.parse::<f64>().unwrap_or(0.0)).collect())
}

fn compare_parts(a: &[f64], b: &[f64]) -> Ordering {
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i).copied().unwrap_or(0.0), b.get(i).copied().unwrap_or(0.0));
        if x != y {
            return x.partial_cmp(&y).unwrap_or(Ordering::Equal);
        }
    }
    Ordering::Equal
}

/// Official before custom, newest version first, then by name.
pub fn compare_client_jars(a: &ClientJar, b: &ClientJar) -> Ordering {
    if a.kind != b.kind {
        return if a.kind == Kind::Official { Ordering::Less } else { Ordering::Greater };
    }
    match (version_parts(&a.version), version_parts(&b.version)) {
        (Some(pa), Some(pb)) => {
            let diff = compare_parts(&pb, &pa);
            if diff != Ordering::Equal {
                return diff;
            }
        }
        (Some(_), None) => return Ordering::Less,
        (None, Some(_)) => return Ordering::Greater,
        (None, None) => {}
    }
    let (na, nb) = (a.file.to_lowercase(), b.file.to_lowercase());
    na.cmp(&nb).then_with(|| a.file.cmp(&b.file))
}

pub fn label_client_jar(entry: &ClientJar, latest: Option<&str>) -> String {
    if entry.kind == Kind::Custom {
        let shown = if entry.version.to_lowercase().starts_with(CUSTOM_PREFIX) {
            &entry.version[CUSTOM_PREFIX.len()..]
        } else {
            &entry.version
        };
        return format!("{shown} (custom)");
    }
    if let Some(latest) = latest {
        if entry.version == latest {
            return format!("{} (latest)", entry.version);
        }
        if let (Some(lp), Some(ep)) = (version_parts(latest), version_parts(&entry.version)) {
            if compare_parts(&ep, &lp) == Ordering::Less {
                return format!("{} (older)", entry.version);
            }
        }
    }
    entry.version.clone()
}

pub fn list_client_jars(dir: &Path, latest: Option<&str>) -> Vec<ClientJar> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut jars: Vec<ClientJar> = entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file() || t.is_symlink()))
        .filter_map(|e| parse_client_jar(&e.file_name().to_string_lossy()))
        .collect();
    jars.sort_by(compare_client_jars);
    for jar in &mut jars {
        jar.label = label_client_jar(jar, latest);
    }
    jars
}

pub fn read_downloaded_clients(dir: &Path) -> Vec<String> {
    std::fs::read_to_string(dir.join(DOWNLOADED_CLIENTS_FILE))
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<Value>>(&s).ok())
        .map(|v| v.into_iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default()
}

pub fn write_downloaded_clients(dir: &Path, versions: &[String]) -> std::io::Result<()> {
    let mut sorted: Vec<&String> = versions.iter().collect();
    sorted.sort();
    sorted.dedup();
    let target = dir.join(DOWNLOADED_CLIENTS_FILE);
    write_atomic(&target, serde_json::to_string_pretty(&sorted)?.as_bytes())
}

pub fn mark_client_downloaded(dir: &Path, version: &str) -> std::io::Result<()> {
    if !is_safe_client_version(version) {
        return Ok(());
    }
    let mut versions = read_downloaded_clients(dir);
    if !versions.iter().any(|v| v == version) {
        versions.push(version.to_string());
        write_downloaded_clients(dir, &versions)?;
    }
    Ok(())
}

pub fn write_atomic(target: &Path, data: &[u8]) -> std::io::Result<()> {
    let temp = target.with_extension(format!("{}.{}.tmp", std::process::id(), crate::paths::now_ms()));
    let result = std::fs::write(&temp, data).and_then(|_| std::fs::rename(&temp, target));
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

fn ttl_file(dir: &Path) -> std::path::PathBuf {
    dir.join("clients_jar_ttl.json")
}

pub fn get_clients_jar_ttl(dir: &Path) -> Result<Map<String, Value>, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    match std::fs::read_to_string(ttl_file(dir)) {
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(map)) => Ok(map),
            Ok(_) => Ok(Map::new()),
            Err(e) => Err(e.to_string()),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            std::fs::write(ttl_file(dir), "{}").map_err(|e| e.to_string())?;
            Ok(Map::new())
        }
        Err(e) => Err(e.to_string()),
    }
}

/// Deletes launcher-downloaded JARs unused for 3 days, except the latest. Hand-placed JARs stay.
pub fn cleanup_unused_clients_jar(dir: &Path, latest: &str) -> Result<(), String> {
    let mut ttl = get_clients_jar_ttl(dir)?;
    if latest.is_empty() {
        return Err("Latest version not provided".into());
    }
    let now = crate::paths::now_ms();
    let mut updated = false;
    for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
        if let Some(jar) = parse_client_jar(&entry.file_name().to_string_lossy()) {
            if !ttl.contains_key(&jar.version) {
                ttl.insert(jar.version, now.into());
                updated = true;
            }
        }
    }
    let mut downloaded = read_downloaded_clients(dir);
    let mut downloaded_changed = false;
    let versions: Vec<(String, f64)> =
        ttl.iter().map(|(k, v)| (k.clone(), v.as_f64().unwrap_or(f64::NAN))).collect();
    for (version, last_used) in versions {
        if version == latest || !((now as f64) - last_used > THREE_DAYS_MS as f64) {
            continue;
        }
        if !downloaded.contains(&version) || !is_safe_client_version(&version) {
            continue;
        }
        match std::fs::remove_file(crate::paths::client_jar(&version)) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
        ttl.shift_remove(&version);
        downloaded.retain(|v| v != &version);
        downloaded_changed = true;
        updated = true;
    }
    if downloaded_changed {
        write_downloaded_clients(dir, &downloaded).map_err(|e| e.to_string())?;
    }
    if updated {
        std::fs::write(ttl_file(dir), serde_json::to_string_pretty(&ttl).unwrap_or_default())
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn update_client_jar_ttl(dir: &Path, version: &str) -> Result<(), String> {
    if version.is_empty() {
        return Err("Version not provided".into());
    }
    if !is_safe_client_version(version) {
        return Err("Invalid version format".into());
    }
    match std::fs::metadata(dir.join(format!("microbot-{version}.jar"))) {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(format!("Jar not found for version: {version}"))
        }
        Err(e) => return Err(e.to_string()),
    }
    let mut ttl = get_clients_jar_ttl(dir)?;
    ttl.insert(version.to_string(), crate::paths::now_ms().into());
    std::fs::write(ttl_file(dir), serde_json::to_string_pretty(&ttl).unwrap_or_default()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_versions() {
        assert!(is_safe_client_version("2.6.60"));
        assert!(is_safe_client_version("custom-my.build"));
        for bad in ["", " 1", "a/b", "a..b", "a:b", "a\u{1}"] {
            assert!(!is_safe_client_version(bad), "{bad:?}");
        }
    }

    #[test]
    fn custom_names() {
        assert_eq!(custom_client_version(r"C:\x\microbot-My Build!!.jar").as_deref(), Some("custom-My-Build"));
        assert_eq!(custom_client_version("/x/custom-abc.JAR").as_deref(), Some("custom-abc"));
        assert_eq!(custom_client_version("....jar").as_deref(), Some("custom-client"));
        assert_eq!(custom_client_version("custom.jar").as_deref(), Some("custom"));
    }

    #[test]
    fn parsing_and_order() {
        assert!(parse_client_jar("microbot-nightly-1.jar").is_none());
        assert!(parse_client_jar("microbot-launcher.jar").is_none());
        assert_eq!(parse_client_jar("microbot-1.2.jar").unwrap().kind, Kind::Official);
        let mut jars: Vec<ClientJar> = ["microbot-1.9.jar", "microbot-custom-x.jar", "microbot-1.10.jar"]
            .iter()
            .filter_map(|f| parse_client_jar(f))
            .collect();
        jars.sort_by(compare_client_jars);
        let order: Vec<&str> = jars.iter().map(|j| j.version.as_str()).collect();
        assert_eq!(order, ["1.10", "1.9", "custom-x"]);
        assert_eq!(label_client_jar(&jars[1], Some("1.10")), "1.9 (older)");
        assert_eq!(label_client_jar(&jars[0], Some("1.10")), "1.10 (latest)");
        assert_eq!(label_client_jar(&jars[2], None), "x (custom)");
    }
}
