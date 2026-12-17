//! Mint within the CLI or pass a supplied key only on stdin.
use crate::desktop_exec::{clamp_timeout, run_engine_with_stdin};
use serde_json::Value;
use std::sync::Mutex;

static ENROLLING: Mutex<()> = Mutex::new(());
const UNCERTAIN: &str = "Could not confirm setup. Check the machine list before trying again.";

fn args(
    url: &str,
    account: &str,
    workspace: Option<&str>,
    trust: bool,
) -> Result<Vec<String>, String> {
    if [url, account].into_iter().chain(workspace).any(|s| {
        s.is_empty() || s.trim() != s || s.starts_with('-') || s.contains(char::is_control)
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
    ];
    if let Some(id) = workspace {
        args.extend(["--workspace-id".into(), id.into()]);
    } else {
        args.push("--key-stdin".into());
    }
    args.push("--json".into());
    if trust {
        args.push("--trust-relay".into());
    }
    Ok(args)
}

fn machine(output: &str, workspace: Option<&str>) -> Result<String, String> {
    let result: Value = serde_json::from_str(output).map_err(|_| UNCERTAIN)?;
    let actual = result["workspaceId"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or(UNCERTAIN)?;
    if workspace.is_some_and(|id| actual != id) {
        return Err(UNCERTAIN.into());
    }
    if result["orphanedMachineId"].is_string() {
        return Err("This computer is already enrolled. The server created a duplicate machine. Ask an admin to remove the duplicate.".into());
    }
    result["machineId"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .ok_or_else(|| UNCERTAIN.into())
}

pub fn add(
    url: &str,
    account: &str,
    workspace: Option<&str>,
    trust: bool,
    key: Option<String>,
) -> Result<String, String> {
    if workspace.is_some() == key.is_some()
        || key
            .as_ref()
            .is_some_and(|k| k.trim().is_empty() || k.len() > 4096 || k.contains(char::is_control))
    {
        return Err("Invalid machine key or workspace.".into());
    }
    let _guard = ENROLLING
        .try_lock()
        .map_err(|_| "Machine setup already in progress.")?;
    let result = run_engine_with_stdin(
        &crate::sandbox::binary()?,
        &args(url, account, workspace, trust)?,
        &[],
        clamp_timeout(30_000),
        key,
    )?;
    if result.timed_out || result.code.is_none() {
        return Err(UNCERTAIN.into());
    }
    if result.code != Some(0) {
        let reason = result.stderr.trim();
        // Never reflect a relay's response to a key redemption into the UI.
        if workspace.is_none() {
            if !trust
                && (reason.contains("--trust-relay")
                    || reason.contains("trusted workspace requires consent"))
            {
                return Err("This trusted workspace requires consent.".into());
            }
            return Err(
                "Could not add this machine. Check the key and the machine list before retrying."
                    .into(),
            );
        }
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
        assert_eq!(
            args("https://relay", "a", Some("w"), false).unwrap(),
            expected
        );
        expected.push("--trust-relay");
        assert_eq!(
            args("https://relay", "a", Some("w"), true).unwrap(),
            expected
        );
        assert!(args("https://relay", "a", Some("--trust-relay"), false).is_err());
        assert!(args("https://relay", "", Some("w"), true).is_err());
        let out = r#"{"machineId":"m","workspaceId":"w","extra":"secret"}"#;
        assert_eq!(machine(out, Some("w")).unwrap(), "m");
        assert!(machine(out, Some("other")).is_err());
        assert!(machine("{}", Some("w")).is_err());
    }

    #[test]
    fn supplied_key_chooses_its_own_workspace_and_never_goes_in_argv() {
        assert_eq!(
            args("https://relay", "a", None, false).unwrap(),
            [
                "machine",
                "add",
                "https://relay",
                "--account",
                "a",
                "--key-stdin",
                "--json"
            ]
        );
        assert!(add("https://relay", "a", Some("w"), true, Some("test".into())).is_err());
        assert!(add("https://relay", "a", None, true, None).is_err());
        assert!(
            machine(
                r#"{"workspaceId":"w","machineId":"one","orphanedMachineId":"two"}"#,
                None
            )
            .is_err()
        );
        assert_eq!(
            machine(r#"{"workspaceId":"w","machineId":"one"}"#, None).unwrap(),
            "one"
        );
    }
}
