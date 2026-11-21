//! resource_versions.json, the launcher settings file (libs/properties.js).
use serde_json::{Map, Value};
use std::sync::Mutex;

pub type Props = Map<String, Value>;

static LOCK: Mutex<()> = Mutex::new(());

fn file() -> std::path::PathBuf {
    crate::paths::microbot_dir().join("resource_versions.json")
}

pub fn defaults() -> Props {
    let mut p = Props::new();
    p.insert("client".into(), "0.0.0".into());
    p.insert("version_pref".into(), "0.0.0".into());
    p.insert("proxyip".into(), "".into());
    p.insert("client_ram".into(), "1g".into());
    p
}

pub fn read() -> Props {
    let path = file();
    if path.exists() {
        return match std::fs::read_to_string(&path).map(|s| serde_json::from_str::<Value>(&s)) {
            Ok(Ok(Value::Object(map))) => map,
            other => {
                crate::error!("Error reading properties file: {other:?}");
                Props::new()
            }
        };
    }
    let d = defaults();
    write(&d);
    crate::info!("Properties file created with default values.");
    d
}

pub fn write(props: &Props) {
    let text = serde_json::to_string_pretty(props).unwrap_or_default();
    if let Err(e) = std::fs::write(file(), text) {
        crate::error!("Error writing to properties file: {e}");
    }
}

/// Read, change and write in one step, so two updates never undo each other.
pub fn update<R>(change: impl FnOnce(&mut Props) -> R) -> R {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut props = read();
    let result = change(&mut props);
    write(&props);
    result
}

pub fn get_str<'a>(props: &'a Props, key: &str) -> Option<&'a str> {
    props.get(key).and_then(Value::as_str)
}
