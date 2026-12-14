//! Local engine controls. Never pass CLI output (including the lock token) to the UI.
use crate::desktop_exec::{clamp_timeout, run_engine};
use serde_json::{Value, json};
use std::sync::Mutex;

static CONTROL: Mutex<()> = Mutex::new(());

fn status(raw: &Value, lock: Option<&crate::DaemonLockFile>) -> Value {
    let info = &raw["info"];
    let mut out = json!({
        "state":raw["state"],"appVersion":kaxd::KAX_VERSION,"appBuild":kaxd::build_stamp(),
    });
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
        for key in ["kaxVersion", "activeSessions", "nonce"] {
            if let Some(value) = info.get(key).filter(|v| v.is_string() || v.is_u64()) {
                summary[key] = value.clone();
            }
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
    let safe = status(&raw, crate::read_lock_file(&dir).ok().as_ref());
    match safe["state"].as_str() {
        Some("starting" | "stopped" | "failed" | "running") => Ok(safe),
        _ => Err("Invalid local engine status.".into()),
    }
}

fn allowed(action: &str, receipt: Option<&str>, now: &Value) -> bool {
    match action {
        "start" => now["state"] == "stopped" && now["canStart"] == true,
        "restart" => receipt.is_some() && receipt == now["receipt"].as_str(),
        _ => false,
    }
}

pub fn run(action: &str, receipt: Option<&str>) -> Result<String, String> {
    let _guard = CONTROL
        .try_lock()
        .map_err(|_| "Engine control already in progress.")?;
    let now = execute("status")?;
    if action == "status" {
        return Ok(now.to_string());
    }
    if !allowed(action, receipt, &now) {
        return Err(
            "The engine or its running sessions changed. Check the current status and try again."
                .into(),
        );
    }
    Ok(execute(action)?.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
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
        assert!(!allowed("stop", receipt, &safe));
        raw["info"]["activeSessions"] = json!(1);
        assert!(!allowed("restart", receipt, &status(&raw, Some(&lock))));
        raw["info"]["activeSessions"] = json!(0);
        raw["info"]["nonce"] = json!("two");
        assert!(!allowed("restart", receipt, &status(&raw, Some(&lock))));
        assert!(!allowed("restart", None, &status(&raw, None)));
    }
}
