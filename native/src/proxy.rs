//! Proxy parsing (libs/login-proxy.js and the proxy manager in renderer.js).
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

const DEFAULT_SCHEME: &str = "socks5";
const SUPPORTED_PROTOCOLS: &[&str] = &["http", "https", "socks", "socks4", "socks4a", "socks5", "socks5h"];
const SUPPORTED_PROXY_SCHEMES: &[&str] = &["socks", "socks5"];
pub const INVALID_PROXY_HELP: &str =
    "Only SOCKS5 proxies work. Use ip:port, ip:port:user:password or socks5://user:password@ip:port.";

static PROXY_URI: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)^([a-z][a-z0-9+.-]*)://(?:(.*)@)?([^@/]+)/?$").unwrap());
static HOST_PORT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(\[[0-9a-f:.]+\]|[a-z0-9.-]+):([0-9]+)$").unwrap());

/// JavaScript's encodeURIComponent.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// ip:port, ip:port:user:pass or scheme://... to a proxy URI (socks5 by default).
pub fn to_proxy_uri(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    if raw.contains("://") {
        return Some(raw.to_string());
    }
    let parts: Vec<&str> = raw.split(':').collect();
    if parts.len() == 2 {
        return Some(format!("{DEFAULT_SCHEME}://{}:{}", parts[0], parts[1]));
    }
    if parts.len() >= 4 {
        let pass = parts[3..].join(":");
        return Some(format!(
            "{DEFAULT_SCHEME}://{}:{}@{}:{}",
            encode_uri_component(parts[2]),
            encode_uri_component(&pass),
            parts[0],
            parts[1]
        ));
    }
    Some(format!("{DEFAULT_SCHEME}://{raw}"))
}

/// socks5 -> socks5h and socks4 -> socks4a, so DNS goes through the proxy too.
pub fn to_upstream_proxy_url(uri: &str) -> Result<String, String> {
    let (scheme, rest) = uri.split_once("://").ok_or("The proxy address is not valid.")?;
    let scheme = scheme.to_ascii_lowercase();
    if !SUPPORTED_PROTOCOLS.contains(&scheme.as_str()) {
        return Err(format!("Unsupported proxy type \"{scheme}\"."));
    }
    let scheme = match scheme.as_str() {
        "socks5" => "socks5h",
        "socks4" => "socks4a",
        other => other,
    };
    Ok(format!("{scheme}://{rest}"))
}

#[derive(Debug, Clone, PartialEq)]
pub struct Endpoint {
    pub host: String,
    pub port: u32,
    pub has_login: bool,
}

fn parse_host_port(value: &str) -> Option<(String, u32)> {
    let m = HOST_PORT.captures(value)?;
    let port: u64 = m[2].parse().ok()?;
    (1..=65535).contains(&port).then(|| (m[1].to_string(), port as u32))
}

pub fn parse_proxy_endpoint(address: &str) -> Option<Endpoint> {
    let value = address.trim();
    if value.is_empty() {
        return None;
    }
    let endpoint = |hp: &str, has_login: bool| {
        parse_host_port(hp).map(|(host, port)| Endpoint { host, port, has_login })
    };
    if value.contains("://") {
        let m = PROXY_URI.captures(value)?;
        if !SUPPORTED_PROXY_SCHEMES.contains(&m[1].to_ascii_lowercase().as_str()) {
            return None;
        }
        return endpoint(&m[3], m.get(2).is_some_and(|g| !g.as_str().is_empty()));
    }
    if value.contains('@') {
        if value.split(':').count() != 3 {
            return None;
        }
        return endpoint(&value[value.rfind('@')? + 1..], true);
    }
    let parts: Vec<&str> = value.split(':').collect();
    if parts.len() != 2 && parts.len() < 4 {
        return None;
    }
    endpoint(&format!("{}:{}", parts[0], parts[1]), parts.len() >= 4)
}

#[derive(Debug, Clone, PartialEq)]
pub struct SavedProxy {
    pub name: String,
    pub address: String,
}

pub fn parse_proxy_line(line: &str) -> Option<SavedProxy> {
    let value = line.trim();
    if parse_proxy_endpoint(value).is_some() {
        return Some(SavedProxy { name: String::new(), address: value.to_string() });
    }
    let (name, address) = value.split_once('|')?;
    let address = address.trim();
    parse_proxy_endpoint(address).map(|_| SavedProxy { name: name.trim().to_string(), address: address.to_string() })
}

pub fn proxy_location(proxy: &SavedProxy) -> String {
    match parse_proxy_endpoint(&proxy.address) {
        Some(e) => format!("{}:{}", e.host, e.port),
        None => "Unsupported proxy".into(),
    }
}

pub fn proxy_label(proxy: &SavedProxy) -> String {
    let location = proxy_location(proxy);
    if proxy.name.is_empty() { location } else { format!("{} ({location})", proxy.name) }
}

pub fn read_saved_proxies(props: &crate::props::Props) -> Vec<SavedProxy> {
    let mut proxies: Vec<SavedProxy> = Vec::new();
    for entry in props.get("proxies").and_then(Value::as_array).into_iter().flatten() {
        let address = entry.get("address").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if address.is_empty() || proxies.iter().any(|p| p.address == address) {
            continue;
        }
        let name = entry.get("name").and_then(Value::as_str).unwrap_or("").trim().to_string();
        proxies.push(SavedProxy { name, address });
    }
    proxies
}

pub fn proxies_to_json(proxies: &[SavedProxy]) -> Value {
    Value::Array(
        proxies
            .iter()
            .map(|p| serde_json::json!({ "name": p.name, "address": p.address }))
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxy_uris() {
        assert_eq!(to_proxy_uri(" 1.2.3.4:1080 ").as_deref(), Some("socks5://1.2.3.4:1080"));
        assert_eq!(
            to_proxy_uri("1.2.3.4:1080:us er:p:a!ss").as_deref(),
            Some("socks5://us%20er:p%3Aa!ss@1.2.3.4:1080")
        );
        assert_eq!(to_proxy_uri("socks5://h:1").as_deref(), Some("socks5://h:1"));
        assert_eq!(to_proxy_uri("   "), None);
        assert_eq!(to_upstream_proxy_url("socks5://a:b@h:1").unwrap(), "socks5h://a:b@h:1");
        assert!(to_upstream_proxy_url("ftp://h:1").is_err());
    }

    #[test]
    fn endpoints() {
        assert!(parse_proxy_endpoint("1.2.3.4:1080").is_some());
        assert!(parse_proxy_endpoint("1.2.3.4:1080:u:p").unwrap().has_login);
        assert!(parse_proxy_endpoint("1.2.3.4:1080:u").is_none());
        assert!(parse_proxy_endpoint("1.2.3.4:0").is_none());
        assert!(parse_proxy_endpoint("http://1.2.3.4:80").is_none());
        assert!(parse_proxy_endpoint("socks5://u:p@[::1]:1080").unwrap().has_login);
        assert_eq!(parse_proxy_line("Home | 1.2.3.4:1080").unwrap().name, "Home");
        assert!(parse_proxy_line("nonsense").is_none());
    }
}
