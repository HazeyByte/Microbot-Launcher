//! Java runtime checks and launch-problem reports (libs/java-runtime.js).
use regex::Regex;
use std::sync::LazyLock;

pub const MIN_JAVA_MAJOR: u32 = 11;
pub const RECOMMENDED_JAVA_MAJOR: u32 = 17;
const ZGC_MIN_JAVA_MAJOR: u32 = 15;
const MAX_32_BIT_HEAP_MB: f64 = 1024.0;
const MAX_INITIAL_HEAP_MB: f64 = 256.0;
const SOFT_MAX_HEAP_RATIO: f64 = 0.8;
pub const PROBE_ARGS: [&str; 2] = ["-XshowSettings:properties", "-version"];
const ZGC_ONLY_FLAGS: [&str; 4] = ["-XX:+UseZGC", "-XX:SoftMaxHeapSize=", "-XX:+ZUncommit", "-XX:ZUncommitDelay="];

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Runtime {
    pub version: Option<String>,
    pub major: Option<u32>,
    pub vendor: Option<String>,
    pub home: Option<String>,
    pub os_arch: Option<String>,
    pub data_model: Option<u32>,
}

#[derive(Debug, Clone, Default)]
pub struct Problem {
    pub kind: &'static str,
    pub title: String,
    pub message: String,
    pub recovery: String,
    pub offer_download: bool,
    pub stderr: Option<String>,
}

pub fn parse_java_major(version: &str) -> Option<u32> {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:1\.)?([0-9]+)(?:[._+-]|$)").unwrap());
    let major: u32 = RE.captures(version.trim())?[1].parse().ok()?;
    (major > 0).then_some(major)
}

pub fn parse_java_settings(output: &str) -> Runtime {
    static PROP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s{4}([A-Za-z0-9_.]+) = (.*)$").unwrap());
    static BANNER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)(?:java|openjdk) version "([^"]+)""#).unwrap());
    static BIT64: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)64-Bit").unwrap());
    static VM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(Client|Server) VM").unwrap());
    let mut props = std::collections::HashMap::new();
    for line in output.lines() {
        if let Some(m) = PROP.captures(line.trim_end_matches('\r')) {
            props.insert(m[1].to_string(), m[2].trim().to_string());
        }
    }
    let version = props
        .get("java.version")
        .cloned()
        .or_else(|| BANNER.captures(output).map(|m| m[1].to_string()));
    let mut data_model = props.get("sun.arch.data.model").and_then(|v| v.parse::<u32>().ok()).filter(|v| *v != 0);
    if data_model.is_none() {
        if BIT64.is_match(output) {
            data_model = Some(64);
        } else if VM.is_match(output) {
            data_model = Some(32);
        }
    }
    let nonempty = |k: &str| props.get(k).filter(|v| !v.is_empty()).cloned();
    Runtime {
        major: version.as_deref().and_then(parse_java_major),
        version,
        vendor: nonempty("java.vendor"),
        home: nonempty("java.home"),
        os_arch: nonempty("os.arch"),
        data_model,
    }
}

fn heap_size_mb(value: &str) -> Option<f64> {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^([0-9]+(?:\.[0-9]+)?)([kmgt]?)$").unwrap());
    let m = RE.captures(value)?;
    let factor = match m[2].to_ascii_lowercase().as_str() {
        "" => 1.0 / (1024.0 * 1024.0),
        "k" => 1.0 / 1024.0,
        "m" => 1.0,
        "g" => 1024.0,
        _ => 1024.0 * 1024.0,
    };
    Some(m[1].parse::<f64>().ok()? * factor)
}

fn heap_arg_mb(args: &[String], prefix: &str) -> Option<f64> {
    args.iter()
        .filter_map(|a| a.strip_prefix(prefix).and_then(heap_size_mb))
        .last()
}

pub fn heap_mb_from_args(args: &[String]) -> Option<f64> {
    heap_arg_mb(args, "-Xmx")
}

pub fn describe_runtime(info: Option<&Runtime>) -> String {
    let Some(info) = info else { return "unknown Java runtime".into() };
    let mut parts = vec![format!("Java {}", info.version.as_deref().unwrap_or("unknown version"))];
    if let Some(vendor) = &info.vendor {
        parts.push(vendor.clone());
    }
    let arch: Vec<String> = [info.os_arch.clone(), info.data_model.map(|d| format!("{d}-bit"))]
        .into_iter()
        .flatten()
        .collect();
    if !arch.is_empty() {
        parts.push(format!("({})", arch.join(", ")));
    }
    parts.join(" ")
}

pub struct Evaluation {
    pub problems: Vec<(String, String)>,
    pub warnings: Vec<String>,
}

pub fn evaluate_runtime(info: &Runtime, heap_mb: Option<f64>) -> Evaluation {
    let mut problems = Vec::new();
    let mut warnings = Vec::new();
    match info.major {
        None => warnings.push("The Java version could not be determined; launching anyway.".to_string()),
        Some(major) if major < MIN_JAVA_MAJOR => problems.push((
            format!("Java {major} is too old; Microbot requires Java {MIN_JAVA_MAJOR} or newer."),
            format!("Install Java {RECOMMENDED_JAVA_MAJOR} (64-bit) and make it the default \"java\" on your PATH."),
        )),
        _ => {}
    }
    if let Some(heap) = heap_mb.filter(|h| *h > MAX_32_BIT_HEAP_MB && info.data_model == Some(32)) {
        problems.push((
            format!("32-bit Java cannot reserve the requested {} MB of client memory.", (heap + 0.5).floor()),
            format!(
                "Install 64-bit Java {RECOMMENDED_JAVA_MAJOR}, or lower the client RAM to {MAX_32_BIT_HEAP_MB} MB or less."
            ),
        ));
    }
    Evaluation { problems, warnings }
}

pub fn supports_zgc(info: &Runtime) -> bool {
    info.major.is_some_and(|m| m >= ZGC_MIN_JAVA_MAJOR) && info.data_model != Some(32)
}

/// Drops the ZGC flags an old or 32-bit Java would reject and keeps -Xms small.
pub fn supported_vm_args(info: &Runtime, args: &[String]) -> Vec<String> {
    let zgc = supports_zgc(info);
    let max_mb = heap_mb_from_args(args).filter(|m| *m != 0.0);
    let initial_mb = heap_arg_mb(args, "-Xms");
    let soft_max_mb = max_mb.map_or(0.0, |m| (m * SOFT_MAX_HEAP_RATIO).floor());
    let mut result = Vec::new();
    for arg in args {
        if ZGC_ONLY_FLAGS.iter().any(|f| arg.starts_with(f)) {
            if !zgc {
                continue;
            }
            if arg.starts_with("-XX:SoftMaxHeapSize=") {
                if soft_max_mb >= 1.0 {
                    result.push(format!("-XX:SoftMaxHeapSize={}m", soft_max_mb.floor()));
                }
                continue;
            }
        } else if arg.starts_with("-Xms") && initial_mb.is_some_and(|i| i > MAX_INITIAL_HEAP_MB) {
            let mb = MAX_INITIAL_HEAP_MB.min(max_mb.unwrap_or(MAX_INITIAL_HEAP_MB));
            result.push(format!("-Xms{}m", mb.floor()));
            continue;
        }
        result.push(arg.clone());
    }
    result
}

/// Hides secrets, logins, e-mail addresses and the home folder in text meant for logs or support.
pub fn redact_text(text: &str, homes: &[String], secrets: &[String]) -> String {
    static URL_LOGIN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)([a-z][a-z0-9+.-]*://)[^\s/@]+@").unwrap());
    static PROXY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(-proxy=)\S+").unwrap());
    static PROFILE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(-profile=)\S+").unwrap());
    static KEYS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?-u:\b)(JX_[A-Z_]+|[A-Za-z0-9_.-]*(?:password|passwd|token|secret|session(?:id)?|credential)s?)(\s*[=:]\s*)\S+").unwrap()
    });
    static EMAIL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[A-Za-z0-9_.+-]+@[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+").unwrap());
    let mut result = text.to_string();
    for secret in secrets {
        let s = secret.trim();
        if s.chars().count() < 2 {
            continue;
        }
        if let Ok(re) = Regex::new(&format!("(?i){}", regex::escape(s))) {
            result = re.replace_all(&result, "***").into_owned();
        }
    }
    result = URL_LOGIN.replace_all(&result, "$1***@").into_owned();
    result = PROXY.replace_all(&result, "$1***").into_owned();
    result = PROFILE.replace_all(&result, "$1***").into_owned();
    result = KEYS.replace_all(&result, "$1$2***").into_owned();
    result = EMAIL.replace_all(&result, "***@***").into_owned();
    let mut homes: Vec<&String> = homes.iter().filter(|h| h.chars().count() > 1).collect();
    homes.sort_by_key(|h| std::cmp::Reverse(h.len()));
    homes.dedup();
    for home in homes {
        result = result.replace(home.as_str(), "~");
    }
    result
}

pub fn bounded_tail(text: &str) -> String {
    const MAX_LINES: usize = 20;
    const MAX_CHARS: usize = 2000;
    if text.trim().is_empty() {
        return String::new();
    }
    let normalized = text.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.trim_end().split('\n').collect();
    let mut tail = lines[lines.len().saturating_sub(MAX_LINES)..].join("\n");
    let mut truncated = lines.len() > MAX_LINES;
    let count = tail.chars().count();
    if count > MAX_CHARS {
        tail = tail.chars().skip(count - MAX_CHARS).collect();
        truncated = true;
    }
    if truncated { format!("…\n{tail}") } else { tail }
}

pub enum Failure<'a> {
    Spawn(&'a std::io::Error),
    TimedOut,
    Exit { code: Option<i32>, stderr: &'a str },
}

pub fn classify_probe_failure(failure: Failure) -> Problem {
    match failure {
        Failure::Spawn(e) if e.kind() == std::io::ErrorKind::NotFound => Problem {
            kind: "missing-java",
            title: "Java Not Found".into(),
            message: "No \"java\" command was found on your PATH.".into(),
            recovery: format!("Install Java {RECOMMENDED_JAVA_MAJOR} (64-bit), then restart the launcher."),
            offer_download: true,
            stderr: None,
        },
        Failure::TimedOut => Problem {
            kind: "incompatible-java",
            title: "Java Did Not Respond".into(),
            message: "The \"java\" command did not report its version in time.".into(),
            recovery: format!("Check that Java works by running \"java -version\" in a terminal, or reinstall Java {RECOMMENDED_JAVA_MAJOR} (64-bit)."),
            offer_download: true,
            stderr: None,
        },
        Failure::Spawn(e) => Problem {
            kind: "process-launch",
            title: "Java Could Not Be Started".into(),
            message: format!("The \"java\" command could not be started: {e}"),
            recovery: "Check that Java is installed correctly and that security software is not blocking it.".into(),
            offer_download: true,
            stderr: None,
        },
        Failure::Exit { code, stderr } => Problem {
            kind: "incompatible-java",
            title: "Java Failed To Start".into(),
            message: format!(
                "The \"java\" command exited with code {} while reporting its version.",
                code.map_or("null".into(), |c| c.to_string())
            ),
            recovery: format!("Reinstall Java {RECOMMENDED_JAVA_MAJOR} (64-bit) and make it the default \"java\" on your PATH."),
            offer_download: true,
            stderr: Some(stderr.to_string()),
        },
    }
}

pub fn classify_launch_failure(failure: Failure) -> Problem {
    static HINTS: LazyLock<Vec<(Regex, String, bool)>> = LazyLock::new(|| {
        let r = RECOMMENDED_JAVA_MAJOR;
        [
            (r"Could not reserve enough space|insufficient memory for the Java Runtime|Initial heap size set to a larger value|Invalid (?:maximum|initial) heap size",
             "Lower the client RAM setting, or install 64-bit Java if you are using 32-bit Java.".to_string(), false),
            (r"SoftMaxHeapSize must be less than or equal to the maximum heap size",
             "The launcher memory flags do not fit the selected client RAM. Choose a higher client RAM setting or update the launcher.".to_string(), false),
            (r"UnsupportedClassVersionError|has been compiled by a more recent version",
             format!("Install Java {r} (64-bit); the selected Java is too old for this client."), true),
            (r"Unrecognized VM option|must be enabled via -XX:\+Unlock|unlock option must precede|not supported on this platform",
             format!("Install Java {r} (64-bit); the selected Java rejected a launcher option."), true),
            (r"Unable to access jarfile|Invalid or corrupt jarfile|Error: Invalid or corrupt",
             "The client file is missing or damaged. Delete it from the .microbot folder and launch again to download it.".to_string(), false),
            (r"Could not create the Java Virtual Machine|Error occurred during initialization of VM|A fatal exception has occurred",
             format!("Install Java {r} (64-bit), or lower the client RAM setting, then try again."), true),
        ]
        .into_iter()
        .map(|(p, rec, dl)| (Regex::new(&format!("(?i){p}")).unwrap(), rec, dl))
        .collect()
    });
    match failure {
        Failure::Spawn(e) if e.kind() == std::io::ErrorKind::NotFound => Problem {
            kind: "missing-java",
            title: "Java Not Found".into(),
            message: format!("The Java executable could not be found: {e}"),
            recovery: format!("Install Java {RECOMMENDED_JAVA_MAJOR} (64-bit), then restart the launcher."),
            offer_download: true,
            stderr: None,
        },
        Failure::Spawn(e) => Problem {
            kind: "process-launch",
            title: "Client Could Not Be Started".into(),
            message: format!("Java could not be started: {e}"),
            recovery: "Check that Java is installed correctly and that security software is not blocking it.".into(),
            offer_download: false,
            stderr: None,
        },
        Failure::TimedOut => classify_launch_failure(Failure::Exit { code: None, stderr: "" }),
        Failure::Exit { code, stderr } => {
            let exit_text = code.map_or("signal unknown".to_string(), |c| format!("exit code {c}"));
            match HINTS.iter().find(|(re, _, _)| re.is_match(stderr)) {
                Some((_, recovery, offer)) => Problem {
                    kind: "vm-failure",
                    title: "Java Could Not Start The Client".into(),
                    message: format!("The Java virtual machine failed to start ({exit_text})."),
                    recovery: recovery.clone(),
                    offer_download: *offer,
                    stderr: None,
                },
                None => Problem {
                    kind: "client-startup",
                    title: "Client Closed During Startup".into(),
                    message: format!("The client exited during startup ({exit_text})."),
                    recovery: "Try launching again. If it keeps happening, copy the details below and share them when asking for help.".into(),
                    offer_download: false,
                    stderr: None,
                },
            }
        }
    }
}

pub fn java_download_url() -> String {
    let arch = if cfg!(target_arch = "aarch64") { "aarch64" } else { "x64" };
    let os = if cfg!(windows) { "windows" } else if cfg!(target_os = "macos") { "mac" } else { "linux" };
    format!("https://adoptium.net/temurin/releases/?os={os}&arch={arch}&package=jdk&version={RECOMMENDED_JAVA_MAJOR}&mode=filter")
}

/// javaw.exe on Windows so the client has no console window.
pub fn launcher_executable(info: &Runtime) -> String {
    let name = if cfg!(windows) { "javaw" } else { "java" };
    if let Some(home) = &info.home {
        let home = home.trim_end_matches(['\\', '/']);
        let sep = if cfg!(windows) { "\\" } else { "/" };
        let candidate = format!("{home}{sep}bin{sep}{name}{}", if cfg!(windows) { ".exe" } else { "" });
        if std::path::Path::new(&candidate).exists() {
            return candidate;
        }
    }
    name.to_string()
}

pub fn format_problem_details(
    problem: &Problem,
    runtime: Option<&Runtime>,
    executable: Option<&str>,
    stderr: Option<&str>,
    homes: &[String],
    secrets: &[String],
) -> String {
    let mut lines = vec![
        format!("Problem: {} ({})", problem.title, problem.kind),
        format!("Details: {}", problem.message),
        format!("Fix: {}", problem.recovery),
        format!("Runtime: {}", describe_runtime(runtime)),
    ];
    if let Some(home) = runtime.and_then(|r| r.home.as_ref()) {
        lines.push(format!("Java home: {home}"));
    }
    if let Some(exe) = executable {
        lines.push(format!("Executable: {exe}"));
    }
    lines.push(format!(
        "Launcher: native {} on {} {}",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH
    ));
    let tail = bounded_tail(stderr.or(problem.stderr.as_deref()).unwrap_or(""));
    if !tail.is_empty() {
        lines.extend(["".into(), "Java output:".into(), tail]);
    }
    redact_text(&lines.join("\n"), homes, secrets)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn majors() {
        assert_eq!(parse_java_major("1.8.0_292"), Some(8));
        assert_eq!(parse_java_major("17.0.2"), Some(17));
        assert_eq!(parse_java_major("21"), Some(21));
        assert_eq!(parse_java_major("abc"), None);
    }

    #[test]
    fn settings() {
        let out = "Property settings:\n    java.home = C:\\jdk\n    java.version = 17.0.9\n    sun.arch.data.model = 64\n\nopenjdk version \"17.0.9\"";
        let r = parse_java_settings(out);
        assert_eq!(r.major, Some(17));
        assert_eq!(r.home.as_deref(), Some("C:\\jdk"));
        assert_eq!(r.data_model, Some(64));
        let banner = parse_java_settings("java version \"1.8.0_1\"\nJava HotSpot(TM) Client VM");
        assert_eq!((banner.major, banner.data_model), (Some(8), Some(32)));
    }

    #[test]
    fn vm_args() {
        let new = Runtime { major: Some(17), data_model: Some(64), ..Default::default() };
        let old = Runtime { major: Some(11), data_model: Some(64), ..Default::default() };
        let args = s(&["-Xms2g", "-Xmx2g", "-XX:+UseZGC", "-XX:SoftMaxHeapSize=500m", "-jar", "x.jar"]);
        assert_eq!(supported_vm_args(&new, &args), s(&["-Xms256m", "-Xmx2g", "-XX:+UseZGC", "-XX:SoftMaxHeapSize=1638m", "-jar", "x.jar"]));
        assert_eq!(supported_vm_args(&old, &args), s(&["-Xms256m", "-Xmx2g", "-jar", "x.jar"]));
    }

    #[test]
    fn redaction() {
        let text = "java -proxy=socks5://u:p@h:1 -profile=main a@b.com password=hunter2 C:\\Users\\me\\x Zezima";
        let out = redact_text(text, &s(&["C:\\Users\\me"]), &s(&["zezima"]));
        assert_eq!(out, "java -proxy=*** -profile=*** ***@*** password=*** ~\\x ***");
    }

    #[test]
    fn launch_hints() {
        let p = classify_launch_failure(Failure::Exit { code: Some(1), stderr: "Error: Could not reserve enough space" });
        assert_eq!(p.kind, "vm-failure");
        let p = classify_launch_failure(Failure::Exit { code: Some(1), stderr: "boom" });
        assert_eq!(p.kind, "client-startup");
    }
}
