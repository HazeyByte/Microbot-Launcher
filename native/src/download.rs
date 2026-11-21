//! Client, HWID agent, nightly and Java downloads
//! (downloadClient in libs/ipc-handlers.js, libs/hwid-agent.js, libs/nightly-client.js, libs/managed-jdk.js).
use crate::paths::{microbot_dir, FILESTORAGE};
use regex::Regex;
use serde_json::{json, Value};
use sha2::Digest;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

pub type Progress<'a> = &'a dyn Fn(f32, String);

pub fn fetch_latest_client_version() -> Result<String, String> {
    let client = crate::paths::http(None)?;
    let text = client
        .get(format!("{}/api/version/client", crate::paths::API_URL))
        .timeout(Duration::from_secs(20))
        .send()
        .and_then(|r| r.error_for_status())
        .and_then(|r| r.text())
        .map_err(|e| e.to_string())?;
    let text = text.trim().trim_matches('"').to_string();
    if text.is_empty() { Err("The client version could not be read.".into()) } else { Ok(text) }
}

/// Streams url into target via target.part, calling on_chunk(loaded, total).
fn stream_to_file(
    url: &str,
    target: &Path,
    idle: Duration,
    limit: Option<u64>,
    mut on_chunk: impl FnMut(&[u8], u64, Option<u64>),
) -> Result<reqwest::header::HeaderMap, String> {
    let client = crate::paths::http(None)?;
    let mut response = client
        .get(url)
        .timeout(Duration::from_secs(15 * 60))
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|e| e.to_string())?;
    let headers = response.headers().clone();
    let total = response.content_length();
    let partial = part_path(target);
    let result = (|| {
        let mut file = std::fs::File::create(&partial).map_err(|e| e.to_string())?;
        let mut buf = vec![0u8; 64 * 1024];
        let mut loaded = 0u64;
        let mut last = Instant::now();
        loop {
            let n = response.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            if last.elapsed() > idle {
                return Err("The download stopped responding.".to_string());
            }
            last = Instant::now();
            loaded += n as u64;
            if limit.is_some_and(|l| loaded > l) {
                return Err("The download is larger than expected.".to_string());
            }
            file.write_all(&buf[..n]).map_err(|e| e.to_string())?;
            on_chunk(&buf[..n], loaded, total);
        }
        file.flush().map_err(|e| e.to_string())?;
        if total.is_some_and(|t| t != loaded) {
            return Err(format!("Incomplete download: {loaded} of {} bytes", total.unwrap_or(0)));
        }
        Ok(())
    })();
    match result {
        Ok(()) => Ok(headers),
        Err(e) => {
            let _ = std::fs::remove_file(&partial);
            Err(e)
        }
    }
}

fn part_path(target: &Path) -> PathBuf {
    let mut name = target.file_name().unwrap_or_default().to_os_string();
    name.push(".part");
    target.with_file_name(name)
}

fn install_part(target: &Path) -> Result<(), String> {
    let partial = part_path(target);
    std::fs::rename(&partial, target).map_err(|e| {
        let _ = std::fs::remove_file(&partial);
        e.to_string()
    })
}

pub fn download_client(version: &str, progress: Progress) -> Result<PathBuf, String> {
    if !crate::jars::is_safe_client_version(version) {
        return Err(format!("Invalid client version: {version:?}"));
    }
    let target = crate::paths::client_jar(version);
    progress(90.0, format!("Downloading Microbot-{version}"));
    if target.exists() {
        return Ok(target);
    }
    let url = format!("{FILESTORAGE}/releases/microbot/stable/microbot-{version}.jar");
    let result = stream_to_file(&url, &target, Duration::from_secs(60), None, |_, loaded, total| match total {
        Some(total) if total > 0 => {
            let pct = loaded as f64 * 100.0 / total as f64;
            progress((10.0 + pct * 0.8) as f32, format!("Downloading client {version}... ({pct:.2}%)"));
        }
        _ => progress(50.0, format!("Downloading client {version}... ({:.1}MB)", loaded as f64 / 1048576.0)),
    })
    .and_then(|_| install_part(&target));
    if let Err(e) = result {
        crate::error!("Error downloading client {version} from {url}: {e}");
        return Err(e);
    }
    if let Err(e) = crate::jars::mark_client_downloaded(&microbot_dir(), version) {
        crate::error!("Failed to record downloaded client {version}: {e}");
    }
    ensure_hwid_agent_jar(version);
    progress(100.0, "Completed!".into());
    Ok(target)
}

pub fn hwid_agent_path(version: &str) -> PathBuf {
    microbot_dir().join(format!("hwid-agent-{version}.jar"))
}

pub fn ensure_hwid_agent_jar(version: &str) -> Option<PathBuf> {
    if !crate::jars::is_safe_client_version(version) {
        return None;
    }
    let target = hwid_agent_path(version);
    if target.exists() {
        return Some(target);
    }
    let url = format!("{FILESTORAGE}/releases/microbot/stable/hwid-agent-{version}.jar");
    let result = crate::paths::http(None).and_then(|client| {
        let bytes = client
            .get(&url)
            .timeout(Duration::from_secs(60))
            .send()
            .and_then(|r| r.error_for_status())
            .and_then(|r| r.bytes())
            .map_err(|e| e.to_string())?;
        if !bytes.starts_with(b"PK\x03\x04") {
            return Err("downloaded file is not a jar".to_string());
        }
        std::fs::write(part_path(&target), &bytes).map_err(|e| e.to_string())?;
        install_part(&target)
    });
    match result {
        Ok(()) => {
            crate::info!("Downloaded HWID agent hwid-agent-{version}.jar");
            Some(target)
        }
        Err(e) => {
            let _ = std::fs::remove_file(part_path(&target));
            crate::warn!("HWID agent not available ({version}): {e}");
            None
        }
    }
}

// ---- nightly ----

const NIGHTLY_INFO_FILE: &str = "nightly.json";
const NIGHTLY_PATH: &str = "/releases/microbot/nightly/libs/";
const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
pub const MSG_UNREACHABLE: &str = "Couldn't reach the nightly download server.";
const MSG_NONE: &str = "No nightly build is available right now.";
const MSG_FAILED: &str = "The nightly download failed.";
const MSG_DISK: &str = "Couldn't save the nightly build. Check that you have free disk space.";
const MSG_CHECK_FALLBACK: &str = "Couldn't check for a newer nightly build. Using the one you have.";
const MSG_DOWNLOAD_FALLBACK: &str = "Couldn't download the newer nightly build. Using the one you have.";

#[derive(Debug, Clone, PartialEq)]
pub struct Listed {
    pub version: String,
    pub listed: i64,
}

pub fn parse_nightly_listing(html: &str) -> Vec<Listed> {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"<a href="microbot-([^"/]+)\.jar">[^<]*</a>\s+([0-9]{2})-([A-Za-z]{3})-([0-9]{4}) ([0-9]{2}):([0-9]{2})"#).unwrap()
    });
    RE.captures_iter(html)
        .filter_map(|m| {
            let month = MONTHS.iter().position(|x| *x == &m[3])? as u32 + 1;
            let version = m[1].to_string();
            if !crate::jars::is_safe_client_version(&version) {
                return None;
            }
            let date = chrono::NaiveDate::from_ymd_opt(m[4].parse().ok()?, month, m[2].parse().ok()?)?;
            let time = date.and_hms_opt(m[5].parse().ok()?, m[6].parse().ok()?, 0)?;
            Some(Listed { version, listed: time.and_utc().timestamp_millis() })
        })
        .collect()
}

fn compare_versions(a: &str, b: &str) -> std::cmp::Ordering {
    let parts = |s: &str| s.split(['.', '-']).map(|p| p.parse::<f64>().unwrap_or(0.0)).collect::<Vec<_>>();
    let (pa, pb) = (parts(a), parts(b));
    for i in 0..pa.len().max(pb.len()) {
        let (x, y) = (pa.get(i).copied().unwrap_or(0.0), pb.get(i).copied().unwrap_or(0.0));
        if x != y {
            return x.partial_cmp(&y).unwrap();
        }
    }
    std::cmp::Ordering::Equal
}

pub fn pick_latest_nightly(entries: &[Listed]) -> Option<Listed> {
    let mut sorted = entries.to_vec();
    sorted.sort_by(|a, b| b.listed.cmp(&a.listed).then_with(|| compare_versions(&b.version, &a.version)));
    sorted.into_iter().next()
}

/// The build id: the version plus the jar's Last-Modified stamp (or ETag).
pub fn build_from_headers(version: &str, headers: &reqwest::header::HeaderMap) -> Option<Value> {
    let header = |k: &str| headers.get(k).and_then(|v| v.to_str().ok()).map(String::from);
    let modified = header("last-modified").and_then(|v| chrono::DateTime::parse_from_rfc2822(&v).ok());
    let etag = header("etag");
    let stamp = match (&modified, &etag) {
        (Some(m), _) => m.with_timezone(&chrono::Utc).format("%Y%m%d%H%M%S").to_string(),
        (None, Some(e)) => e.chars().filter(|c| c.is_ascii_alphanumeric()).take(32).collect(),
        _ => String::new(),
    };
    if stamp.is_empty() {
        return None;
    }
    Some(json!({
        "build": format!("nightly-{version}-{stamp}"),
        "etag": etag,
        "builtAt": modified.map(|m| m.with_timezone(&chrono::Utc).format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()),
    }))
}

pub fn read_nightly_info() -> Option<Value> {
    let dir = microbot_dir();
    let mut info: Value = serde_json::from_str(&std::fs::read_to_string(dir.join(NIGHTLY_INFO_FILE)).ok()?).ok()?;
    let build = info.get("build")?.as_str()?.to_string();
    if !build.starts_with("nightly-")
        || !crate::jars::is_safe_client_version(&build)
        || !crate::paths::client_jar(&build).exists()
    {
        return None;
    }
    let has_agent = info.get("hasAgent").and_then(Value::as_bool).unwrap_or(false) && hwid_agent_path(&build).exists();
    info.as_object_mut()?.insert("hasAgent".into(), has_agent.into());
    Some(info)
}

struct Remote {
    version: String,
    url: String,
    agent_url: String,
    has_agent: bool,
    identity: Value,
}

fn fetch_latest_nightly() -> Result<Remote, String> {
    let client = crate::paths::http(None)?;
    let base = format!("{FILESTORAGE}{NIGHTLY_PATH}");
    let timeout = Duration::from_secs(15);
    let listing = client
        .get(&base)
        .timeout(timeout)
        .send()
        .and_then(|r| r.error_for_status())
        .and_then(|r| r.text())
        .map_err(|e| format!("{MSG_UNREACHABLE} ({e})"))?;
    let latest = pick_latest_nightly(&parse_nightly_listing(&listing)).ok_or(MSG_NONE)?;
    let url = format!("{base}microbot-{}.jar", latest.version);
    let agent_url = format!("{base}hwid-agent-{}.jar", latest.version);
    let head = client
        .head(&url)
        .timeout(timeout)
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("{MSG_UNREACHABLE} ({e})"))?;
    let identity = build_from_headers(&latest.version, head.headers()).ok_or(MSG_NONE)?;
    let has_agent = match client.head(&agent_url).timeout(timeout).send() {
        Ok(r) if r.status() == reqwest::StatusCode::NOT_FOUND => false,
        Ok(r) => r.error_for_status().map(|_| true).map_err(|e| format!("{MSG_UNREACHABLE} ({e})"))?,
        Err(e) => return Err(format!("{MSG_UNREACHABLE} ({e})")),
    };
    Ok(Remote { version: latest.version, url, agent_url, has_agent, identity })
}

pub fn is_complete_jar(file: &Path) -> bool {
    let Ok(data) = std::fs::read(file) else { return false };
    data.len() >= 22
        && data.starts_with(b"PK\x03\x04")
        && data[data.len().saturating_sub(65557)..].windows(4).any(|w| w == b"PK\x05\x06")
}

fn first_line(e: &str) -> &str {
    e.split(" (").next().unwrap_or(e)
}

fn sweep_old_builds(keep: &str) {
    static NIGHTLY_FILE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:microbot|hwid-agent)-nightly-.+\.(?:jar|part)$").unwrap());
    let keep = [format!("microbot-{keep}.jar"), format!("hwid-agent-{keep}.jar")];
    for entry in std::fs::read_dir(microbot_dir()).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if NIGHTLY_FILE.is_match(&name) && !keep.contains(&name) {
            if let Err(e) = std::fs::remove_file(entry.path()) {
                crate::info!("Old nightly file {name} is still in use: {e}");
            }
        }
    }
}

/// Makes sure the newest nightly build is on disk. Ok((info, warning)).
pub fn prepare_nightly(progress: Progress) -> Result<(Value, Option<String>), String> {
    let installed = read_nightly_info();
    let fallback = |warning: &str, error: String| match &installed {
        Some(info) => Ok((info.clone(), Some(warning.to_string()))),
        None => Err(error),
    };
    progress(5.0, "Checking for the newest nightly build...".into());
    let remote = match fetch_latest_nightly() {
        Ok(r) => r,
        Err(e) => {
            crate::warn!("Nightly check failed: {e}");
            return fallback(MSG_CHECK_FALLBACK, first_line(&e).to_string());
        }
    };
    let remote_build = remote.identity["build"].as_str().unwrap_or("").to_string();
    let installed_build = installed.as_ref().and_then(|i| i["build"].as_str()).map(String::from);
    let installed_agent = installed.as_ref().is_some_and(|i| i["hasAgent"] == true);
    if installed_build.as_deref() == Some(remote_build.as_str()) && (installed_agent || !remote.has_agent) {
        sweep_old_builds(&remote_build);
        return Ok((installed.unwrap(), None));
    }
    let same_build = installed_build.as_deref() == Some(remote_build.as_str());
    let dir = microbot_dir();
    let jar_tmp = dir.join("microbot-nightly-download");
    let agent_tmp = dir.join("hwid-agent-nightly-download");
    let mut identity = remote.identity.clone();
    let idle = Duration::from_secs(30);
    let result = (|| -> Result<(), String> {
        if !same_build {
            let headers = stream_to_file(&remote.url, &jar_tmp, idle, None, |_, loaded, total| match total {
                Some(t) if t > 0 => {
                    let pct = (loaded as f64 * 100.0 / t as f64).min(100.0);
                    progress((10.0 + pct * 0.8) as f32, format!("Downloading the nightly build... ({pct:.0}%)"));
                }
                _ => progress(50.0, format!("Downloading the nightly build... ({:.1} MB)", loaded as f64 / 1048576.0)),
            })?;
            if !is_complete_jar(&part_path(&jar_tmp)) {
                return Err(format!("{} is not a complete jar", remote.url));
            }
            if let Some(from_headers) = build_from_headers(&remote.version, &headers) {
                identity = from_headers;
            }
        }
        if remote.has_agent {
            progress(92.0, "Downloading the nightly build...".into());
            stream_to_file(&remote.agent_url, &agent_tmp, idle, None, |_, _, _| {})?;
            if !is_complete_jar(&part_path(&agent_tmp)) {
                return Err(format!("{} is not a complete jar", remote.agent_url));
            }
        }
        let build = identity["build"].as_str().unwrap_or("").to_string();
        if !same_build {
            std::fs::rename(part_path(&jar_tmp), crate::paths::client_jar(&build)).map_err(|_| MSG_DISK.to_string())?;
        }
        if remote.has_agent {
            std::fs::rename(part_path(&agent_tmp), hwid_agent_path(&build)).map_err(|_| MSG_DISK.to_string())?;
        }
        Ok(())
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_file(part_path(&jar_tmp));
        let _ = std::fs::remove_file(part_path(&agent_tmp));
        crate::error!("Nightly download failed ({}): {e}", remote.url);
        let message = if e == MSG_DISK { MSG_DISK } else { MSG_FAILED };
        return fallback(MSG_DOWNLOAD_FALLBACK, message.to_string());
    }
    let mut info = identity;
    let obj = info.as_object_mut().unwrap();
    obj.insert("version".into(), remote.version.clone().into());
    obj.insert("hasAgent".into(), remote.has_agent.into());
    obj.insert("downloadedAt".into(), crate::paths::iso_now().into());
    let text = serde_json::to_string_pretty(&info).unwrap_or_default();
    if let Err(e) = crate::jars::write_atomic(&dir.join(NIGHTLY_INFO_FILE), text.as_bytes()) {
        crate::error!("Failed to record the nightly download: {e}");
        return fallback(MSG_DOWNLOAD_FALLBACK, MSG_DISK.to_string());
    }
    let build = info["build"].as_str().unwrap_or("").to_string();
    sweep_old_builds(&build);
    progress(100.0, "Completed!".into());
    crate::info!("Installed nightly {} as {build}", remote.version);
    Ok((info, None))
}

// ---- managed Java (Temurin) ----

pub fn managed_java_path() -> PathBuf {
    let exe = if cfg!(windows) { "java.exe" } else { "java" };
    managed_install_dir().join("bin").join(exe)
}

fn managed_install_dir() -> PathBuf {
    microbot_dir().join("jdk").join(format!("temurin-{}", crate::java::RECOMMENDED_JAVA_MAJOR))
}

fn find_java_home(root: &Path) -> Option<PathBuf> {
    let exe = if cfg!(windows) { "java.exe" } else { "java" };
    [root.to_path_buf(), root.join("Contents").join("Home")]
        .into_iter()
        .find(|home| home.join("bin").join(exe).exists())
}

/// Downloads Temurin into ~/.microbot/jdk, checks its SHA-256 and returns the java path.
pub fn install_managed_jdk(progress: Progress) -> Result<PathBuf, String> {
    let major = crate::java::RECOMMENDED_JAVA_MAJOR;
    let os = if cfg!(windows) { "windows" } else if cfg!(target_os = "macos") { "mac" } else { "linux" };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "aarch64",
        other => return Err(format!("No Temurin Java {major} build exists for {os} {other}.")),
    };
    let client = crate::paths::http(None)?;
    let data: Value = client
        .get(format!("https://api.adoptium.net/v3/assets/latest/{major}/hotspot"))
        .query(&[("architecture", arch), ("image_type", "jdk"), ("os", os), ("vendor", "eclipse")])
        .timeout(Duration::from_secs(30))
        .send()
        .and_then(|r| r.error_for_status())
        .and_then(|r| r.json())
        .map_err(|e| e.to_string())?;
    let pkg = &data[0]["binary"]["package"];
    let (link, checksum, name) = (pkg["link"].as_str(), pkg["checksum"].as_str(), pkg["name"].as_str());
    let (Some(link), Some(checksum), Some(name)) = (link, checksum, name) else {
        return Err("Adoptium returned no JDK package.".into());
    };
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_][A-Za-z0-9_.+-]*$").unwrap());
    if !NAME.is_match(name) {
        return Err("Adoptium returned an unexpected file name.".into());
    }
    let size = pkg["size"].as_u64().unwrap_or(0);
    let jdk_root = microbot_dir().join("jdk");
    std::fs::create_dir_all(&jdk_root).map_err(|e| e.to_string())?;
    let archive = jdk_root.join(name);
    let staging = jdk_root.join(format!("extract-{}", crate::paths::now_ms()));
    let result = (|| -> Result<PathBuf, String> {
        progress(0.0, format!("Downloading Java {major}..."));
        let mut hash = sha2::Sha256::new();
        let limit = (if size > 0 { size } else { 512 * 1024 * 1024 }) + 1024 * 1024;
        stream_to_file(link, &archive, Duration::from_secs(60), Some(limit), |chunk, loaded, total| {
            hash.update(chunk);
            let total = total.unwrap_or(size);
            if total > 0 {
                progress((loaded as f64 / total as f64 * 85.0).round() as f32, format!("Downloading Java {major}..."));
            }
        })?;
        let digest: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
        if digest != checksum.to_ascii_lowercase() {
            let _ = std::fs::remove_file(part_path(&archive));
            return Err("The downloaded Java package failed its checksum check.".into());
        }
        install_part(&archive)?;
        progress(90.0, format!("Unpacking Java {major}..."));
        std::fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
        let file = std::fs::File::open(&archive).map_err(|e| e.to_string())?;
        if name.ends_with(".zip") {
            zip::ZipArchive::new(file).and_then(|mut z| z.extract(&staging)).map_err(|e| e.to_string())?;
        } else {
            tar::Archive::new(flate2::read::GzDecoder::new(file)).unpack(&staging).map_err(|e| e.to_string())?;
        }
        let home = std::fs::read_dir(&staging)
            .map_err(|e| e.to_string())?
            .flatten()
            .filter(|e| e.path().is_dir())
            .find_map(|e| find_java_home(&e.path()))
            .ok_or("The downloaded Java package did not contain a runtime.")?;
        let target = managed_install_dir();
        let _ = std::fs::remove_dir_all(&target);
        std::fs::rename(&home, &target).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for f in std::fs::read_dir(target.join("bin")).map_err(|e| e.to_string())?.flatten() {
                let _ = std::fs::set_permissions(f.path(), std::fs::Permissions::from_mode(0o755));
            }
        }
        Ok(managed_java_path())
    })();
    let _ = std::fs::remove_dir_all(&staging);
    let _ = std::fs::remove_file(&archive);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listing() {
        let html = r#"<a href="microbot-2.6.38.jar">microbot-2.6.38.jar</a>      24-Oct-2026 03:21   26K
<a href="microbot-2.6.41.jar">microbot-2.6.41.jar</a>      25-Oct-2026 03:09   26K
<a href="hwid-agent-2.6.43.jar">hwid-agent-2.6.43.jar</a>      27-Oct-2026 03:47   26K"#;
        let entries = parse_nightly_listing(html);
        assert_eq!(entries.len(), 2);
        assert_eq!(pick_latest_nightly(&entries).unwrap().version, "2.6.41");
    }

    #[test]
    fn build_ids() {
        let mut h = reqwest::header::HeaderMap::new();
        h.insert("last-modified", "Sat, 21 Nov 2026 03:09:05 GMT".parse().unwrap());
        assert_eq!(build_from_headers("2.6.60", &h).unwrap()["build"], "nightly-2.6.60-20261121030905");
        let mut h = reqwest::header::HeaderMap::new();
        h.insert("etag", "\"ab-12\"".parse().unwrap());
        assert_eq!(build_from_headers("1", &h).unwrap()["build"], "nightly-1-ab12");
        assert!(build_from_headers("1", &reqwest::header::HeaderMap::new()).is_none());
    }
}
