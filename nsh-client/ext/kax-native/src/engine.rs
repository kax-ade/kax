//! Local engine controls. Never pass CLI output (including the lock token) to the UI.
use crate::desktop_exec::{clamp_timeout, run_engine};
use serde_json::{Value, json};
use std::sync::Mutex;

static CONTROL: Mutex<()> = Mutex::new(());

fn bindings(rows: &Value) -> Option<Value> {
    let mut result = vec![];
    for binding in rows.as_array()? {
        let mut entry = json!({
            "relayUrl":binding["relayUrl"].as_str()?,
            "machineId":binding["machineId"].as_str()?,
        });
        if let Some(workspace) = binding["workspaceId"].as_str().filter(|v| !v.is_empty()) {
            entry["workspaceId"] = json!(workspace);
        }
        result.push(entry);
    }
    Some(Value::Array(result))
}

fn status(raw: &Value, lock: Option<&crate::DaemonLockFile>) -> Value {
    let info = &raw["info"];
    let mut out = json!({
        "state":raw["state"],"appVersion":kaxd::KAX_VERSION,"appBuild":kaxd::build_stamp(),
        "url":raw["url"].as_str().unwrap_or_default(),"canStop":raw["canStop"]==true,
        "isDev":cfg!(debug_assertions),
    });
    if let Some(rows) = bindings(&raw["configuredBindings"]) {
        out["configuredBindings"] = rows;
    }
    if let Some(kind) = raw["error"]["kind"].as_str() {
        out["state"] = json!("failed");
        out["error"] = json!({"kind":kind,"message":raw["error"]["message"].as_str().unwrap_or("Engine unavailable.")});
        if kind == "unresponsive" {
            if let Some(lock) =
                lock.filter(|l| raw["error"]["conflict"]["pid"].as_u64() == Some(l.pid.into()))
            {
                out["receipt"] =
                    json!(json!([lock.port, lock.pid, lock.nonce, "unresponsive"]).to_string());
            }
        }
    } else if raw["state"] == "running" {
        let mut summary = json!({});
        if let Some(rows) = bindings(&info["bindings"]) {
            summary["bindings"] = rows;
        } else if info.get("bindings").is_some() {
            // An unreadable live set cannot prove that this machine is unbound.
            out["configuredBindings"] = Value::Null;
        }
        for key in [
            "kaxVersion",
            "protocolVersion",
            "nodeVersion",
            "activeSessions",
            "nonce",
            "pid",
            "port",
            "stateDir",
            "logFile",
            "startedBy",
        ] {
            if let Some(value) = info.get(key).filter(|v| v.is_string() || v.is_u64()) {
                summary[key] = value.clone();
            }
        }
        if let Some(vendors) = info["capabilities"].as_array() {
            summary["capabilities"] =
                json!(vendors.iter().filter_map(Value::as_str).collect::<Vec<_>>());
        }
        if let (Some(commit), Some(date)) = (
            info["build"]["commit"].as_str(),
            info["build"]["committedAt"].as_str(),
        ) {
            summary["build"] = json!({"commit":commit,"committedAt":date});
        }
        if let Some(lock) = lock.filter(|l| {
            raw["nonceMatchesLock"] == true
                && info["nonce"] == l.nonce
                && info["pid"] == l.pid
                && info["port"] == l.port
        }) {
            out["receipt"] =
                json!(json!([lock.port, lock.pid, lock.nonce, info["activeSessions"]]).to_string());
        }
        out["info"] = summary;
    } else if raw["state"] == "stopped" {
        out["canStart"] = json!(raw["canStart"] == true);
    }
    out
}

fn execute(action: &str) -> Result<Value, String> {
    let dir = crate::resolve_state_dir(None);
    let args = vec![
        "daemon".into(),
        action.to_owned(),
        "--state-dir".into(),
        dir.to_str()
            .ok_or("Invalid local state directory.")?
            .to_owned(),
        "--json".into(),
    ];
    let result = run_engine(
        &crate::sandbox::binary()?,
        &args,
        &[],
        clamp_timeout(30_000),
    )?;
    if result.timed_out {
        return Err("The engine command timed out. Check its status before retrying.".into());
    }
    let body = if result.code == Some(0) {
        result.stdout
    } else {
        result.stderr
    };
    let raw: Value = serde_json::from_str(&body).map_err(|_| "No status from the local engine.")?;
    if action == "stop" && raw["stopped"].is_boolean() {
        return execute("status");
    }
    let safe = status(&raw, crate::read_lock_file(&dir).ok().as_ref());
    match safe["state"].as_str() {
        Some("starting" | "stopped" | "failed" | "running") => Ok(safe),
        _ => Err("Invalid local engine status.".into()),
    }
}

fn allowed(action: &str, receipt: Option<&str>, now: &Value) -> bool {
    match action {
        "start" => now["state"] == "stopped" && now["canStart"] == true,
        "stop" => {
            now["state"] == "running" && receipt.is_some() && receipt == now["receipt"].as_str()
        }
        "restart" => receipt.is_some() && receipt == now["receipt"].as_str(),
        _ => false,
    }
}

pub fn run(action: &str, receipt: Option<&str>) -> Result<String, String> {
    if action == "logs" {
        return crate::diagnostics::engine_lines();
    }
    let _guard = CONTROL
        .try_lock()
        .map_err(|_| "Engine control already in progress.")?;
    let dir = crate::resolve_state_dir(None);
    if matches!(action, "mirror-on" | "mirror-off") {
        kaxd::paths::set_mirror_enabled(&dir, Some(action == "mirror-on"))
            .map_err(|err| err.to_string())?;
        return Ok(
            json!({"enabled":kaxd::paths::read_mirror_config(&dir).enabled.unwrap_or(true)})
                .to_string(),
        );
    }
    if action == "reveal-log" {
        let path = kaxd::paths::log_path(&dir);
        let folder = path.parent().ok_or("Missing log directory.")?;
        if !folder.is_dir() {
            return Err("The daemon has not created its log folder yet.".into());
        }
        #[cfg(target_os = "windows")]
        let opener = "explorer.exe";
        #[cfg(target_os = "macos")]
        let opener = "open";
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        let opener = "xdg-open";
        std::process::Command::new(opener)
            .arg(folder)
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok("{}".into());
    }
    let mut now = execute("status")?;
    if action == "status" {
        now["mirrorEnabled"] = json!(
            kaxd::paths::read_mirror_config(&dir)
                .enabled
                .unwrap_or(true)
        );
        return Ok(now.to_string());
    }
    if !allowed(action, receipt, &now) {
        return Err(
            "The engine or its running sessions changed. Check the current status and try again."
                .into(),
        );
    }
    let mut next = execute(action)?;
    next["mirrorEnabled"] = json!(
        kaxd::paths::read_mirror_config(&dir)
            .enabled
            .unwrap_or(true)
    );
    Ok(next.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn projects_only_target_fields_from_both_binding_sources() {
        let raw = json!({"state":"running","configuredBindings":[{
            "machineId":"one","relayUrl":"https://r","workspaceId":"w","secretKey":"secret"
        }],"info":{"bindings":[{"machineId":"two","relayUrl":"https://r","token":"secret"}]}});
        let safe = status(&raw, None);
        assert!(!safe.to_string().contains("secret"));
        let malformed = json!({"state":"running","configuredBindings":[],"info":{"bindings":[{}]}});
        assert!(status(&malformed, None)["configuredBindings"].is_null());
        assert_eq!(safe["configuredBindings"][0]["workspaceId"], "w");
        assert_eq!(
            safe["info"]["bindings"][0],
            json!({"machineId":"two","relayUrl":"https://r"})
        );
        assert!(
            status(&json!({"state":"stopped"}), None)
                .get("configuredBindings")
                .is_none()
        );
    }
    #[test]
    fn local_restart_needs_same_boot_and_session_count_and_status_never_exposes_credentials() {
        let lock = crate::DaemonLockFile {
            port: 7878,
            pid: 42,
            nonce: "one".into(),
            token: "secret".into(),
            started_at: "".into(),
        };
        let mut raw = json!({"state":"running","nonceMatchesLock":true,"token":"secret","info":{
            "nonce":"one","port":7878,"pid":42,"activeSessions":0,"bindings":["secret"],"models":["secret"]}});
        let safe = status(&raw, Some(&lock));
        assert!(!safe.to_string().contains("secret"));
        let receipt = safe["receipt"].as_str();
        assert!(allowed("restart", receipt, &safe));
        assert!(!allowed("start", receipt, &safe));
        assert!(allowed("stop", receipt, &safe));
        assert!(!allowed("stop", None, &safe));
        raw["info"]["activeSessions"] = json!(1);
        assert!(!allowed("stop", receipt, &status(&raw, Some(&lock))));
        assert!(!allowed("restart", receipt, &status(&raw, Some(&lock))));
        raw["info"]["activeSessions"] = json!(0);
        raw["info"]["nonce"] = json!("two");
        assert!(!allowed("restart", receipt, &status(&raw, Some(&lock))));
        assert!(!allowed("restart", None, &status(&raw, None)));
    }
}
