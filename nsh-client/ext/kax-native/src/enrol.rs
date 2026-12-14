//! Mint and redeem within the CLI. Never pass a key through the renderer.
use crate::desktop_exec::{clamp_timeout, run_engine};
use serde_json::Value;
use std::sync::Mutex;

static ENROLLING: Mutex<()> = Mutex::new(());
const UNCERTAIN: &str = "Could not confirm setup. Check the machine list before trying again.";

fn args(url: &str, account: &str, workspace: &str, trust: bool) -> Result<Vec<String>, String> {
    if [url, account, workspace].iter().any(|s| {
        s.is_empty() || s.trim() != *s || s.starts_with('-') || s.contains(char::is_control)
    }) {
        return Err("Invalid enrollment target.".into());
    }
    // resolve_named_account checks that the named identity belongs to this relay.
    let mut args = vec![
        "machine".into(),
        "add".into(),
        url.into(),
        "--account".into(),
        account.into(),
        "--workspace-id".into(),
        workspace.into(),
        "--json".into(),
    ];
    if trust {
        args.push("--trust-relay".into());
    }
    Ok(args)
}

fn machine(output: &str, workspace: &str) -> Result<String, String> {
    let result: Value = serde_json::from_str(output).map_err(|_| UNCERTAIN)?;
    if result["workspaceId"] != workspace {
        return Err(UNCERTAIN.into());
    }
    result["machineId"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .ok_or_else(|| UNCERTAIN.into())
}

pub fn add(url: &str, account: &str, workspace: &str, trust: bool) -> Result<String, String> {
    let _guard = ENROLLING
        .try_lock()
        .map_err(|_| "Machine setup already in progress.")?;
    let result = run_engine(
        &crate::sandbox::binary()?,
        &args(url, account, workspace, trust)?,
        &[],
        clamp_timeout(30_000),
    )?;
    if result.timed_out || result.code.is_none() {
        return Err(UNCERTAIN.into());
    }
    if result.code != Some(0) {
        let reason = result.stderr.trim();
        return Err(if reason.is_empty() {
            UNCERTAIN.into()
        } else {
            reason.chars().take(1024).collect()
        });
    }
    machine(&result.stdout, workspace)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_consent_and_exact_target() {
        let mut expected = vec![
            "machine",
            "add",
            "https://relay",
            "--account",
            "a",
            "--workspace-id",
            "w",
            "--json",
        ];
        assert_eq!(args("https://relay", "a", "w", false).unwrap(), expected);
        expected.push("--trust-relay");
        assert_eq!(args("https://relay", "a", "w", true).unwrap(), expected);
        assert!(args("https://relay", "a", "--trust-relay", false).is_err());
        assert!(args("https://relay", "", "w", true).is_err());
        let out = r#"{"machineId":"m","workspaceId":"w","extra":"secret"}"#;
        assert_eq!(machine(out, "w").unwrap(), "m");
        assert!(machine(out, "other").is_err());
        assert!(machine("{}", "w").is_err());
    }
}
