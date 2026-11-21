use std::path::PathBuf;

pub const API_URL: &str = "https://microbot.cloud";
pub const FILESTORAGE: &str = "https://files.microbot.cloud";

pub fn home() -> PathBuf {
    dirs::home_dir().expect("the home folder could not be found")
}

pub fn microbot_dir() -> PathBuf {
    home().join(".microbot")
}

pub fn runelite_dir() -> PathBuf {
    home().join(".runelite")
}

pub fn client_logs() -> PathBuf {
    runelite_dir().join("logs").join("client.log")
}

pub fn launcher_log() -> PathBuf {
    microbot_dir().join("native-launcher.log")
}

pub fn client_jar(version: &str) -> PathBuf {
    microbot_dir().join(format!("microbot-{version}.jar"))
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// The same text JavaScript's Date.prototype.toISOString gives.
pub fn iso_now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

/// One HTTP client for everything; a proxy URI routes it through a SOCKS/HTTP proxy.
pub fn http(proxy_uri: Option<&str>) -> Result<reqwest::blocking::Client, String> {
    let mut builder = reqwest::blocking::Client::builder()
        .user_agent(concat!("microbot-launcher-native/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(std::time::Duration::from_secs(15))
        .timeout(None);
    if let Some(uri) = proxy_uri {
        let upstream = crate::proxy::to_upstream_proxy_url(uri)?;
        builder = builder.proxy(reqwest::Proxy::all(upstream).map_err(|e| e.to_string())?);
    }
    builder.build().map_err(|e| e.to_string())
}
