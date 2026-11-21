//! accounts.json, the Jagex characters (libs/accounts-loader.js, mergeAccounts in libs/oauth-jagex.js).
use serde_json::{Map, Value};
use std::collections::HashSet;

pub fn path() -> std::path::PathBuf {
    crate::paths::microbot_dir().join("accounts.json")
}

pub fn str_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(_) => true,
    }
}

fn read_raw() -> Result<Vec<Value>, String> {
    let text = std::fs::read_to_string(path()).map_err(|e| e.to_string())?;
    match serde_json::from_str::<Value>(&text).map_err(|e| e.to_string())? {
        Value::Array(list) => Ok(list),
        _ => Err("Accounts data is in an unexpected format.".into()),
    }
}

fn write_raw(accounts: &[Value]) -> Result<(), String> {
    std::fs::write(path(), serde_json::to_string_pretty(accounts).unwrap_or_default()).map_err(|e| e.to_string())
}

/// Newest first, one per display name, then sorted by name for the list like the old launcher.
pub fn read_accounts() -> Result<Vec<Value>, String> {
    if !path().exists() {
        return Ok(Vec::new());
    }
    let mut accounts = read_raw()?;
    let created = |a: &Value| {
        str_of(a, "createdOn")
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map_or(i64::MIN, |d| d.timestamp_millis())
    };
    accounts.sort_by(|a, b| created(b).cmp(&created(a)));
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for mut account in accounts {
        let name = account.get("displayName").cloned();
        if !truthy(name.as_ref()) {
            if let Some(obj) = account.as_object_mut() {
                obj.insert("displayName".into(), "Not set".into());
            }
            result.push(account);
            continue;
        }
        let key = name.map(|n| n.to_string()).unwrap_or_default();
        if seen.insert(key) {
            result.push(account);
        }
    }
    let sort_name = |a: &Value| {
        str_of(a, "displayName").or(str_of(a, "accountId")).unwrap_or("").trim().to_lowercase()
    };
    result.sort_by_key(sort_name);
    Ok(result)
}

pub fn delete_account(account_id: &str) -> Result<(), String> {
    if account_id.is_empty() {
        return Err("Invalid account id".into());
    }
    if !path().exists() {
        return Err("Accounts file does not exist".into());
    }
    let accounts = read_raw().map_err(|_| "Accounts file is corrupted or unreadable".to_string())?;
    let kept: Vec<Value> = accounts.iter().filter(|a| str_of(a, "accountId") != Some(account_id)).cloned().collect();
    if kept.len() == accounts.len() {
        return Err("Account not found".into());
    }
    write_raw(&kept)
}

pub fn remove_all() -> Result<(), String> {
    match std::fs::remove_file(path()) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

pub fn set_profile(account_id: &str, profile: &str) -> Result<(), String> {
    crate::info!("Setting profile for Jagex account: {account_id} to {profile}");
    if !path().exists() {
        return Ok(());
    }
    let mut accounts = read_raw()?;
    let account = accounts
        .iter_mut()
        .find(|a| str_of(a, "accountId") == Some(account_id))
        .and_then(Value::as_object_mut)
        .ok_or("Account not found")?;
    account.insert("profile".into(), profile.into());
    write_raw(&accounts)
}

fn has_display_name(v: &Value) -> bool {
    str_of(v, "displayName").is_some_and(|s| !s.trim().is_empty())
}

fn merge(base: &Value, extra: &Value) -> Value {
    let mut out = base.as_object().cloned().unwrap_or_default();
    for (k, v) in extra.as_object().into_iter().flatten() {
        out.insert(k.clone(), v.clone());
    }
    Value::Object(out)
}

/// Adds new characters and refreshes known ones with the new session.
pub fn merge_accounts(
    existing: &[Value],
    fetched: &[Value],
    session_id: &str,
    now: &str,
    fields: &Map<String, Value>,
) -> (Vec<Value>, usize, usize) {
    let mut accounts = existing.to_vec();
    let (mut added, mut updated) = (0, 0);
    let fields = Value::Object(fields.clone());
    for item in fetched {
        let Some(id) = item.get("accountId").filter(|v| truthy(Some(v))) else { continue };
        let index = accounts.iter().position(|a| a.get("accountId") == Some(id));
        match index {
            None => {
                let mut next = merge(&merge(item, &fields), &Value::Null);
                let obj = next.as_object_mut().unwrap();
                obj.insert("sessionId".into(), session_id.into());
                obj.insert("createdOn".into(), now.into());
                accounts.push(next);
                added += 1;
            }
            Some(i) => {
                let current = &accounts[i];
                let mut next = merge(&merge(current, item), &fields);
                let obj = next.as_object_mut().unwrap();
                obj.insert("sessionId".into(), session_id.into());
                if !has_display_name(item) {
                    match current.get("displayName") {
                        Some(name) => obj.insert("displayName".into(), name.clone()),
                        None => obj.shift_remove("displayName"),
                    };
                }
                if serde_json::to_string(&next).ok() != serde_json::to_string(current).ok() {
                    accounts[i] = next;
                    updated += 1;
                }
            }
        }
    }
    (accounts, added, updated)
}

/// Fetches the characters of a Jagex game session and saves them (writeAccountsToFile).
pub fn write_accounts_from_session(
    session_id: &str,
    client: &reqwest::blocking::Client,
    fields: &Map<String, Value>,
) -> Result<(usize, usize), String> {
    crate::info!("Fetching account information...");
    let response = client
        .get("https://auth.jagex.com/game-session/v1/accounts")
        .bearer_auth(session_id)
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|e| e.to_string())?;
    let fetched: Value = response.json().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(crate::paths::microbot_dir()).map_err(|e| e.to_string())?;
    let existing = match std::fs::read_to_string(path()) {
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Array(list)) => list,
            _ => {
                crate::error!("Existing accounts file is not a list, not overwriting it");
                return Err("Accounts file is unreadable".into());
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => {
            crate::error!("Error reading existing accounts file: {e}");
            return Err("Accounts file is unreadable".into());
        }
    };
    let fetched = fetched.as_array().cloned().unwrap_or_default();
    let (accounts, added, updated) = merge_accounts(&existing, &fetched, session_id, &crate::paths::iso_now(), fields);
    if added > 0 || updated > 0 {
        let text = serde_json::to_string_pretty(&accounts).unwrap_or_default();
        crate::jars::write_atomic(&path(), text.as_bytes()).map_err(|e| e.to_string())?;
        crate::info!("Accounts file updated: {added} new, {updated} updated account(s)");
    } else {
        crate::info!("No account changes.");
    }
    Ok((added, updated))
}

/// Re-reads the characters of every saved Jagex session (the refresh-accounts handler).
pub fn refresh_all(default_proxy: &str) -> Result<String, String> {
    if !path().exists() {
        return Err("accounts.json does not exist".into());
    }
    let accounts = read_raw().map_err(|_| "Failed to read accounts.json".to_string())?;
    if accounts.is_empty() {
        return Err("No accounts found to refresh".into());
    }
    let mut sessions: Vec<(String, String)> = Vec::new();
    for a in &accounts {
        let Some(session) = str_of(a, "sessionId").filter(|s| !s.is_empty()) else { continue };
        if sessions.iter().any(|(s, _)| s == session) {
            continue;
        }
        let proxy = str_of(a, "proxyIp").unwrap_or(default_proxy).to_string();
        sessions.push((session.to_string(), proxy));
    }
    if sessions.is_empty() {
        return Err("No sessionId found in accounts.json".into());
    }
    let mut failed = 0;
    for (session, proxy) in &sessions {
        let uri = crate::proxy::to_proxy_uri(proxy);
        let ok = crate::paths::http(uri.as_deref())
            .and_then(|client| write_accounts_from_session(session, &client, &Map::new()));
        if let Err(e) = ok {
            crate::error!("Could not refresh a Jagex session: {e}");
            failed += 1;
        }
    }
    if failed == 0 {
        return Ok("Accounts refreshed.".into());
    }
    let warning = format!(
        "{failed} of {} Jagex session(s) could not be refreshed (expired or proxy unreachable?). Please log in again with those accounts.",
        sessions.len()
    );
    if failed == sessions.len() { Err(warning) } else { Ok(warning) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn merge_keeps_names_and_counts() {
        let existing = vec![json!({"accountId": "1", "displayName": "Old", "sessionId": "s0", "profile": "p"})];
        let fetched = vec![json!({"accountId": "1", "displayName": ""}), json!({"accountId": "2", "displayName": "New"}), json!({})];
        let mut fields = Map::new();
        fields.insert("proxyIp".into(), "".into());
        let (accounts, added, updated) = merge_accounts(&existing, &fetched, "s1", "now", &fields);
        assert_eq!((added, updated), (1, 1));
        assert_eq!(accounts[0]["displayName"], "Old");
        assert_eq!(accounts[0]["profile"], "p");
        assert_eq!(accounts[0]["sessionId"], "s1");
        assert_eq!(accounts[1]["createdOn"], "now");
        let (_, added, updated) = merge_accounts(&accounts, &fetched, "s1", "now", &fields);
        assert_eq!((added, updated), (0, 0));
    }
}
