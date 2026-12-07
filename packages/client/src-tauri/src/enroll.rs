//! `cadre machine add` — enrol *this* machine on the active relay, from a click.
//!
//! # Why this is a host command rather than `cadre_exec`
//!
//! Enrolling a machine means minting a workspace auth key and redeeming it. The key is a bearer
//! credential for a workspace, so it must never reach a command line, a file, or a log — which rules
//! out the webview holding it and rules out doing the two halves as two `cadre_exec` calls.
//! `cadre machine add` does both inside one process for exactly that reason (see
//! `crates/cadre-cli/src/verbs/machine_verb.rs`), and this module is the one caller the webview gets.
//!
//! The member path is the same verb with `--key-stdin`: a person who cannot mint (`canManage` is
//! owner-or-admin) is handed a key by an admin and pastes it into the Join box. It arrives here as a
//! value and goes to the child on **stdin**, for the same reason `accounts upsert`'s payload does.
//!
//! # What this does not widen
//!
//! `argv.rs` remains the boundary for `cadre_exec`, and its refusal of `login` is untouched. This
//! command builds its own argv in Rust; the webview supplies values, never flags. That distinction is
//! what [`checked_value`] enforces — a `workspaceId` of `--json` must not arrive as one.

use std::path::Path;
use std::time::Duration;

use crate::credentials::{checked_value, require_success};
use crate::exec;

/// How long an enrolment may take.
///
/// Longer than [`crate::credentials`]'s ten seconds because this one is not local: it is up to three
/// relay round trips (list workspaces, mint the key, redeem it) over whatever link the user is on.
/// Still well under [`exec::MAX_TIMEOUT_MS`] — a click that has not resolved in half a minute has
/// failed, and saying so beats a spinner that never ends.
const ENROL_TIMEOUT: Duration = Duration::from_secs(30);

/// What the webview asks for: one relay, optionally a workspace, optionally a name, optionally a key.
///
/// `workspace_id` is optional because the two paths learn it differently. An owner picks it (or lets
/// the CLI pick when there is only one), while a redeemed auth key *carries* one — the relay decides,
/// and a client that insisted on naming a workspace here could name a different one than the key
/// belongs to.
#[derive(Debug, Default)]
pub struct MachineAddInput {
    pub relay_url: String,
    pub workspace_id: Option<String>,
    pub name: Option<String>,
    pub auth_key: Option<String>,
    /// Explicit machine-owner consent to enrol into a trusted-relay workspace (#981).
    pub trust_relay: bool,
}

/// Build the argv, refusing any webview value that could be read as a flag.
///
/// Split from [`add`] so the shape can be asserted without a binary to run. `--json` is unconditional:
/// the webview parses the result, and a human-readable fallback here would be a second output format
/// that nothing reads.
fn add_args(input: &MachineAddInput) -> Result<Vec<String>, String> {
    let mut args = vec![
        "machine".to_string(),
        "add".to_string(),
        checked_value("relayUrl", &input.relay_url)?,
    ];
    if let Some(workspace) = &input.workspace_id {
        args.push("--workspace".to_string());
        args.push(checked_value("workspaceId", workspace)?);
    }
    if let Some(name) = &input.name {
        args.push("--name".to_string());
        args.push(checked_value("name", name)?);
    }
    if input.auth_key.is_some() {
        // The flag says a key is coming; the key itself goes on stdin and never appears here.
        args.push("--key-stdin".to_string());
    }
    if input.trust_relay {
        args.push("--trust-relay".to_string());
    }
    args.push("--json".to_string());
    Ok(args)
}

/// Run `cadre machine add` and return its JSON verbatim.
///
/// Returned as a string and parsed in the webview for the same reason the account listing is: the
/// shape belongs to the CLI, and a third definition of it in this crate would be a third thing to keep
/// in step.
pub fn add(native_cli: &Path, input: MachineAddInput) -> Result<String, String> {
    let args = add_args(&input)?;
    let key = match &input.auth_key {
        Some(key) => {
            let trimmed = key.trim();
            if trimmed.is_empty() {
                return Err("an auth key must not be empty".to_string());
            }
            // Trimmed because it is pasted: a trailing newline off a chat message would otherwise be
            // part of the bearer token, and the relay would refuse it with nothing to point at.
            Some(trimmed.to_string())
        }
        None => None,
    };
    let result = exec::run_engine_with_stdin(native_cli, &args, &[], ENROL_TIMEOUT, key)?;
    Ok(require_success(result, "adding this machine")?
        .trim()
        .to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(relay: &str) -> MachineAddInput {
        MachineAddInput {
            relay_url: relay.to_string(),
            ..MachineAddInput::default()
        }
    }

    #[test]
    fn the_owner_path_asks_for_json_and_nothing_else() {
        let args = add_args(&input("https://relay.test")).unwrap();
        assert_eq!(args, vec!["machine", "add", "https://relay.test", "--json"]);
    }

    #[test]
    fn a_named_workspace_and_machine_are_passed_as_values() {
        let args = add_args(&MachineAddInput {
            relay_url: "https://relay.test".to_string(),
            workspace_id: Some("w-1".to_string()),
            name: Some("dee-laptop".to_string()),
            auth_key: None,
            trust_relay: false,
        })
        .unwrap();
        assert_eq!(
            args,
            vec![
                "machine",
                "add",
                "https://relay.test",
                "--workspace",
                "w-1",
                "--name",
                "dee-laptop",
                "--json",
            ]
        );
    }

    #[test]
    fn trust_relay_true_emits_the_flag() {
        let args = add_args(&MachineAddInput {
            relay_url: "https://relay.test".to_string(),
            workspace_id: Some("w-1".to_string()),
            trust_relay: true,
            ..MachineAddInput::default()
        })
        .unwrap();
        assert!(args.contains(&"--trust-relay".to_string()), "{args:?}");
    }

    /// The whole point of the member path: the flag is on argv, the secret is not. If a key ever shows
    /// up in this vector it is readable by every other process on the machine.
    #[test]
    fn a_supplied_key_reaches_argv_only_as_a_flag() {
        let key = "k".repeat(43);
        let args = add_args(&MachineAddInput {
            relay_url: "https://relay.test".to_string(),
            auth_key: Some(key.clone()),
            ..MachineAddInput::default()
        })
        .unwrap();
        assert!(args.contains(&"--key-stdin".to_string()), "{args:?}");
        assert!(
            args.iter().all(|arg| !arg.contains(&key)),
            "the key must not be on the command line: {args:?}"
        );
    }

    #[test]
    fn a_value_that_could_be_read_as_a_flag_is_refused() {
        for hostile in ["--json", "-w", "--key-stdin"] {
            assert!(
                add_args(&MachineAddInput {
                    relay_url: "https://relay.test".to_string(),
                    workspace_id: Some(hostile.to_string()),
                    ..MachineAddInput::default()
                })
                .is_err(),
                "`{hostile}` must not reach argv as a workspace"
            );
            assert!(
                add_args(&MachineAddInput {
                    relay_url: "https://relay.test".to_string(),
                    name: Some(hostile.to_string()),
                    ..MachineAddInput::default()
                })
                .is_err(),
                "`{hostile}` must not reach argv as a name"
            );
        }
    }

    #[test]
    fn a_missing_relay_url_is_refused_before_anything_is_spawned() {
        assert!(add_args(&input("")).is_err());
    }

    /// A pasted key is whitespace-trimmed rather than sent as typed, and an all-whitespace paste is a
    /// refusal here rather than a 401 from the relay with nothing to point at. The binary path is
    /// deliberately bogus: this must refuse before anything is spawned.
    #[test]
    fn an_all_whitespace_key_is_refused_with_a_sentence_about_the_key() {
        let err = add(
            Path::new("cadre-that-does-not-exist"),
            MachineAddInput {
                relay_url: "https://relay.test".to_string(),
                auth_key: Some("   \n".to_string()),
                ..MachineAddInput::default()
            },
        )
        .expect_err("must fail");
        assert!(err.contains("auth key"), "{err}");
    }
}
