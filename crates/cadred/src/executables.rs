//! **How each vendor's program is found on this machine** — the Providers page's "Executable / CLI"
//! section: the stored choice, the command that changes it, and the verdict on what it found.
//!
//! # Three methods
//!
//! `auto` searches `PATH`; `path` launches one path the owner chose; `env` launches what the
//! daemon's `CADRE_*_PATH` variable names. Stored per vendor in `config.json`'s `executables`
//! section and handed to [`cadre_adapter::path_search::set_configured_executable`], which is what
//! every spawn resolves through — so the page and a session cannot disagree about which program is
//! meant. Nothing stored keeps the resolver's original rule (the variable if set, else `PATH`), and
//! reports as whichever of `env`/`auto` that rule amounts to.
//!
//! # The verdict, and why it is one-sided
//!
//! [`assess`] decides whether what was found can be launched. **It must never refuse a genuine
//! CLI and may accept something that is not one**, so it refuses only on evidence no genuine CLI
//! can produce:
//!
//! 1. nothing found — no file, not executable, not absolute, the variable unset;
//! 2. the OS will not run the file as a program (`ENOEXEC`), or it ran `--version` and exited
//!    non-zero on its own account. Claude Code, Codex and Gemini all answer it with success.
//!
//! What it deliberately does *not* refuse on:
//!
//! - **a timeout, a transient spawn error, or the shell's 126/127** — a cold npm shim, a loaded
//!   disk, or an npm shim whose `#!/usr/bin/env node` finds no `node` on the daemon's `PATH`. The
//!   last is a correct program with a missing runtime, and refusing it would send somebody to
//!   reinstall the one thing that is fine (`cadre_adapter::version::RunFailure`);
//! - **no version number** in the output — a reworded banner the day after a release;
//! - **the program not naming the vendor** — Gemini prints a bare version, and a person may rename
//!   a binary or point at a wrapper script. This is the strongest evidence available that a program
//!   is the *wrong* one, which is exactly why it is reported as a warning beside an accepted
//!   program rather than trusted to refuse: a false refusal locks the owner out of a working CLI,
//!   while a false warning costs one sentence of doubt.
//!
//! Running `--version` rather than only checking that the file is executable is the robustness the
//! old check lacked: a text file with the execute bit, or a program that rejects the flag (BSD
//! `ls`), passed "is an executable file" and fails here. It is not proof of identity — GNU `ls`
//! answers `--version` happily — which is what the advisory warning is for.

use std::path::Path;

use cadre_adapter::path_search::{set_configured_executable, ConfiguredExecutable};
use cadre_adapter::version::VendorVersion;
use cadre_protocol::binding::vendor_wire_name;
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, ProviderExecutable, ProviderExecutableMethod,
    ProviderExecutableState, Vendor,
};

use crate::providers::{ProvidersStore, VENDORS};

/// `config.json`'s section for this module.
const SECTION: &str = "executables";

/// The most characters a stored path may carry, matching `crate::providers::MAX_FIELD_CHARS`.
const MAX_PATH_CHARS: usize = 4096;

/// The variable `env` reads for `vendor`, and the key its choice is registered under.
#[must_use]
pub fn override_env(vendor: Vendor) -> &'static str {
    match vendor {
        Vendor::Claude => cadre_adapter::claude::CLAUDE_PATH_ENV,
        Vendor::Codex => cadre_adapter::codex::CODEX_PATH_ENV,
        Vendor::Gemini => cadre_protocol::providers::descriptor(Vendor::Gemini).env_var,
    }
}

/// What a person would call the program, for the warning.
fn product(vendor: Vendor) -> &'static str {
    match vendor {
        Vendor::Claude => "Claude Code",
        Vendor::Codex => "Codex",
        Vendor::Gemini => "Antigravity CLI",
    }
}

/// The word a genuine build's banner or file name carries, compared case-insensitively.
fn marker(vendor: Vendor) -> &'static str {
    match vendor {
        Vendor::Claude => "claude",
        Vendor::Codex => "codex",
        Vendor::Gemini => "agy",
    }
}

/// One vendor's stored choice, exactly as `config.json` holds it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StoredChoice {
    /// A [`ProviderExecutableMethod`] wire value, kept as a string so a newer build's method
    /// survives a round trip through this one.
    pub method: Option<String>,
    /// Kept whatever the method, so switching away from `path` and back restores it.
    pub path: Option<String>,
}

/// Every vendor's stored choice. Walked rather than deserialized, so a malformed entry for one
/// vendor costs that vendor alone — and a broken file costs the setting, never the daemon.
#[must_use]
pub fn read_choices(state_dir: &Path) -> Vec<(Vendor, StoredChoice)> {
    let raw = std::fs::read_to_string(crate::paths::config_path(state_dir)).unwrap_or_default();
    let document = serde_json::from_str::<serde_json::Value>(&raw).unwrap_or_default();
    let section = document.get(SECTION);
    VENDORS
        .into_iter()
        .map(|vendor| {
            let entry = section.and_then(|s| s.get(vendor_wire_name(vendor)));
            let text = |key: &str| {
                entry
                    .and_then(|e| e.get(key))
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string)
            };
            (
                vendor,
                StoredChoice {
                    method: text("method"),
                    path: text("path"),
                },
            )
        })
        .collect()
}

fn read_choice(state_dir: &Path, vendor: Vendor) -> StoredChoice {
    read_choices(state_dir)
        .into_iter()
        .find(|(v, _)| *v == vendor)
        .map(|(_, choice)| choice)
        .unwrap_or_default()
}

/// The `expectedVersion` token for one vendor's choice — `node_path_version`'s shape, over its own
/// discriminant so a token for one setting can never satisfy a write of another.
#[must_use]
pub fn choice_version(choice: &StoredChoice) -> String {
    use sha2::{Digest as _, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(b"executable");
    for value in [&choice.method, &choice.path] {
        match value {
            Some(text) => {
                hasher.update(b"s");
                hasher.update((text.len() as u64).to_le_bytes());
                hasher.update(text.as_bytes());
            }
            None => hasher.update(b"n"),
        }
    }
    hasher
        .finalize()
        .iter()
        .take(8)
        .fold(String::new(), |mut out, byte| {
            use std::fmt::Write as _;
            let _ = write!(out, "{byte:02x}");
            out
        })
}

/// The resolver-facing form of a stored choice. `None` keeps the original rule.
fn configured(choice: &StoredChoice) -> Option<ConfiguredExecutable> {
    match choice.method.as_deref()? {
        "auto" => Some(ConfiguredExecutable::Search),
        "env" => Some(ConfiguredExecutable::Env),
        "path" => Some(ConfiguredExecutable::Path(
            choice.path.clone().unwrap_or_default(),
        )),
        // A method this build does not know. Keeping the original rule is the safe reading: it is
        // what this build did before any method existed.
        _ => None,
    }
}

/// Hand every stored choice to the resolvers. At boot, and after every write.
pub fn apply(state_dir: &Path) {
    for (vendor, choice) in read_choices(state_dir) {
        set_configured_executable(override_env(vendor), configured(&choice));
    }
}

/// The method in effect, as the page shows it.
///
/// Nothing stored reports as what the original rule amounts to on this machine — `env` when the
/// variable is set, else `auto` — so an unconfigured page shows the radio that describes what a
/// spawn would actually do.
fn effective_method(choice: &StoredChoice, env_value: Option<&str>) -> ProviderExecutableMethod {
    match configured(choice) {
        Some(ConfiguredExecutable::Search) => ProviderExecutableMethod::Auto,
        Some(ConfiguredExecutable::Env) => ProviderExecutableMethod::Env,
        Some(ConfiguredExecutable::Path(_)) => ProviderExecutableMethod::Path,
        None => match (choice.method.as_deref(), env_value) {
            (Some(unknown), _) => ProviderExecutableMethod::from(unknown.to_string()),
            (None, Some(_)) => ProviderExecutableMethod::Env,
            (None, None) => ProviderExecutableMethod::Auto,
        },
    }
}

/// **Whether what was found can be launched** — the one-sided rule this module's header states.
///
/// `resolved` is the resolver's answer and `dated` the version probe's memo for that path (`None`
/// when nothing has run `--version` on it yet). Returns the state and an advisory warning.
#[must_use]
pub fn assess(
    vendor: Vendor,
    resolved: &Result<String, String>,
    dated: Option<&VendorVersion>,
) -> (ProviderExecutableState, Option<String>) {
    let Ok(path) = resolved else {
        return (ProviderExecutableState::Missing, None);
    };
    let banner = match dated {
        // Nothing has run `--version` on it yet; `read_executables` has just asked for that.
        None => return (ProviderExecutableState::Checking, None),
        Some(VendorVersion::Unavailable { .. }) => {
            return (ProviderExecutableState::Rejected, None);
        }
        Some(VendorVersion::Inconclusive { .. }) => {
            return (ProviderExecutableState::Unverified, None)
        }
        Some(VendorVersion::Known { raw, .. } | VendorVersion::Unreadable { raw }) => raw,
    };
    let state = if matches!(dated, Some(VendorVersion::Known { .. })) {
        ProviderExecutableState::Ok
    } else {
        ProviderExecutableState::Unverified
    };
    let needle = marker(vendor);
    let file_name = path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(path)
        .to_lowercase();
    let named = banner.to_lowercase().contains(needle) || file_name.contains(needle);
    let warning = (!named).then(|| {
        format!(
            "Neither its --version output nor its file name mentions {}. It was accepted because \
             it runs, but check that this is the right program.",
            product(vendor)
        )
    });
    (state, warning)
}

/// Fill in the half of a [`ProviderExecutable`] that comes from the stored choice rather than from
/// the resolver: the method, the configured path, the variable and the token.
pub fn describe(state_dir: &Path, vendor: Vendor, report: &mut ProviderExecutable) {
    let choice = read_choice(state_dir, vendor);
    let env_var = override_env(vendor);
    let env_value = std::env::var(env_var)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    report.method = Some(effective_method(&choice, env_value.as_deref()));
    report.configured_path = choice.path.clone();
    report.env_var = Some(env_var.to_string());
    report.env_value = env_value;
    report.config_version = Some(choice_version(&choice));
}

/// Store a new choice for one vendor. `path`: `None` keeps the stored one, `""` clears it.
///
/// Stores only. Making it live is [`apply`]'s job, called by [`answer`] — kept apart so a test of
/// the file format never touches the process-wide table every resolver in the test binary reads.
///
/// # Errors
///
/// [`crate::paths::StaleModelList`] when `expected` no longer describes the stored choice, the
/// `InvalidData` refusals `patch_config` raises for a file it cannot safely rewrite, and I/O.
pub fn write(
    state_dir: &Path,
    vendor: Vendor,
    method: &ProviderExecutableMethod,
    path: Option<&str>,
    expected: Option<&str>,
) -> std::io::Result<()> {
    let key = vendor_wire_name(vendor).to_string();
    let method = method.to_string();
    let path = path.map(str::trim).map(str::to_string);
    // Refused rather than cut: a truncated path is a *different* path, stored under a success.
    if path
        .as_ref()
        .is_some_and(|p| p.chars().count() > MAX_PATH_CHARS)
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("the path is longer than {MAX_PATH_CHARS} characters"),
        ));
    }
    let expected = expected.map(str::to_string);
    crate::paths::patch_config(state_dir, SECTION, move |section| {
        // Read **inside** the config lock, so the comparison below is against the value this write
        // replaces rather than one another writer may have replaced a moment ago.
        let text = |field: &str| {
            section
                .get(&key)
                .and_then(|entry| entry.get(field))
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
        };
        let current = StoredChoice {
            method: text("method"),
            path: text("path"),
        };
        let next_path = match path {
            None => current.path.clone(),
            Some(p) if p.is_empty() => None,
            Some(p) => Some(p),
        };
        let next = StoredChoice {
            method: Some(method),
            path: next_path,
        };
        if let Some(expected) = expected {
            // Idempotent like every other CAS in `paths.rs`: a retried write that already landed
            // is a success, not a conflict.
            if choice_version(&current) != expected && current != next {
                return Err(std::io::Error::other(crate::paths::StaleModelList));
            }
        }
        let mut entry = serde_json::Map::new();
        if let Some(method) = next.method {
            entry.insert("method".into(), serde_json::Value::String(method));
        }
        if let Some(path) = next.path {
            entry.insert("path".into(), serde_json::Value::String(path));
        }
        section.insert(key, serde_json::Value::Object(entry));
        Ok(())
    })?;
    Ok(())
}

/// The answer to `machine.providers.executable.write`, or `None` for any other command.
///
/// Answered with the page's ordinary `machine.providers.result`, built by `result` after the
/// choice is live — so the reply already names what the new method finds.
pub fn answer(
    store: &ProvidersStore,
    may_write: bool,
    now: &dyn Fn() -> String,
    command: &ClientCommand,
    result: &dyn Fn(Option<String>) -> DaemonEvent,
) -> Option<DaemonEvent> {
    let ClientCommand::MachineProviderExecutableWriteCmd(cmd) = command else {
        return None;
    };
    if !may_write {
        return Some(crate::models::refusal(
            "only the machine's owner can choose which program it launches",
            cmd.request_id.clone(),
            now,
        ));
    }
    match write(
        store.state_dir(),
        cmd.vendor,
        &cmd.method,
        cmd.path.as_deref(),
        cmd.expected_version.as_deref(),
    ) {
        Ok(()) => {
            apply(store.state_dir());
            Some(result(cmd.request_id.clone()))
        }
        Err(err) if crate::paths::is_stale_model_list(&err) => Some(crate::models::refusal(
            "this machine's executable setting changed while you were editing it, so nothing was \
             saved; the page has been refreshed, so try again",
            cmd.request_id.clone(),
            now,
        )),
        Err(err) => Some(crate::models::refusal(
            &format!("this machine's executable setting could not be saved: {err}"),
            cmd.request_id.clone(),
            now,
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_adapter::version::Version;

    fn known(raw: &str) -> VendorVersion {
        VendorVersion::Known {
            raw: raw.to_string(),
            version: Version::find_in(raw).expect("a version in the fixture"),
        }
    }

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadre-executables-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_genuine_cli_is_accepted_without_a_warning() {
        let (state, warning) = assess(
            Vendor::Claude,
            &Ok("/usr/local/bin/claude".into()),
            Some(&known("2.1.218 (Claude Code)")),
        );
        assert_eq!(state, ProviderExecutableState::Ok);
        assert_eq!(warning, None);
    }

    #[test]
    fn a_renamed_genuine_cli_is_still_accepted() {
        // The one-sided rule: identity is advisory. A banner that names the product is enough even
        // when the file does not.
        let (state, warning) = assess(
            Vendor::Codex,
            &Ok("/opt/tools/cx".into()),
            Some(&known("codex-cli 0.147.0")),
        );
        assert_eq!(state, ProviderExecutableState::Ok);
        assert_eq!(warning, None);
        // Antigravity prints a bare version, so the file name is what vouches for it.
        let (state, warning) = assess(
            Vendor::Gemini,
            &Ok("/usr/bin/agy".into()),
            Some(&known("1.5.22")),
        );
        assert_eq!(state, ProviderExecutableState::Ok);
        assert_eq!(warning, None);
    }

    #[test]
    fn a_program_that_names_no_vendor_is_accepted_with_a_warning_never_refused() {
        let (state, warning) = assess(
            Vendor::Claude,
            &Ok("/usr/bin/node".into()),
            Some(&known("v22.12.0")),
        );
        assert_eq!(
            state,
            ProviderExecutableState::Ok,
            "a doubt must not become a refusal"
        );
        assert!(warning.expect("a warning").contains("Claude Code"));
    }

    #[test]
    fn only_evidence_no_genuine_cli_can_produce_refuses() {
        let path = Ok("/usr/bin/claude".to_string());
        let failed = VendorVersion::Unavailable {
            reason: "exited with 1".into(),
        };
        assert_eq!(
            assess(Vendor::Claude, &path, Some(&failed)).0,
            ProviderExecutableState::Rejected
        );
        assert_eq!(
            assess(Vendor::Claude, &Err("not found".into()), None).0,
            ProviderExecutableState::Missing
        );
        // A slow first run and an unrecognised banner are both accepted: neither is evidence
        // against a correct CLI.
        let slow = VendorVersion::Inconclusive {
            reason: "10s".into(),
        };
        let reworded = VendorVersion::Unreadable {
            raw: "Claude Code (preview)".into(),
        };
        for dated in [Some(&slow), Some(&reworded)] {
            assert_eq!(
                assess(Vendor::Claude, &path, dated).0,
                ProviderExecutableState::Unverified
            );
        }
        // Nothing read yet is its own state, so the page can say "checking" rather than polling a
        // program that has already been reported as unreadable for good.
        assert_eq!(
            assess(Vendor::Claude, &path, None).0,
            ProviderExecutableState::Checking
        );
    }

    #[test]
    fn a_choice_round_trips_keeps_its_path_across_methods_and_reaches_the_resolvers() {
        let dir = temp_dir("roundtrip");
        write(
            &dir,
            Vendor::Gemini,
            &ProviderExecutableMethod::Path,
            Some("/opt/g/gemini"),
            None,
        )
        .unwrap();
        let choice = read_choice(&dir, Vendor::Gemini);
        assert_eq!(choice.method.as_deref(), Some("path"));
        assert_eq!(choice.path.as_deref(), Some("/opt/g/gemini"));
        assert_eq!(
            configured(&choice),
            Some(ConfiguredExecutable::Path("/opt/g/gemini".into()))
        );

        // Switching away keeps the path, so switching back restores it.
        write(
            &dir,
            Vendor::Gemini,
            &ProviderExecutableMethod::Auto,
            None,
            None,
        )
        .unwrap();
        let choice = read_choice(&dir, Vendor::Gemini);
        assert_eq!(choice.method.as_deref(), Some("auto"));
        assert_eq!(choice.path.as_deref(), Some("/opt/g/gemini"));
        assert_eq!(configured(&choice), Some(ConfiguredExecutable::Search));
        write(
            &dir,
            Vendor::Gemini,
            &ProviderExecutableMethod::Path,
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            read_choice(&dir, Vendor::Gemini).path.as_deref(),
            Some("/opt/g/gemini")
        );
    }

    #[test]
    fn an_overlong_path_is_refused_rather_than_stored_as_another_one() {
        let dir = temp_dir("long");
        let long = format!("/{}", "a".repeat(MAX_PATH_CHARS));
        let err = write(
            &dir,
            Vendor::Claude,
            &ProviderExecutableMethod::Path,
            Some(&long),
            None,
        )
        .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput);
        assert_eq!(read_choice(&dir, Vendor::Claude), StoredChoice::default());
    }

    #[test]
    fn only_the_owner_may_choose_the_program() {
        let dir = temp_dir("owner");
        let store = ProvidersStore::with_home(&dir, &dir);
        let command: ClientCommand = serde_json::from_value(serde_json::json!({
            "type": "machine.providers.executable.write",
            "machineId": "m-1",
            "vendor": "claude",
            "method": "path",
            "path": "/tmp/anything",
        }))
        .unwrap();
        let answered = answer(
            &store,
            false,
            &|| "2026-09-24T00:00:00Z".into(),
            &command,
            &|_| panic!("a refused write must not be answered with a result"),
        )
        .expect("the command is this module's");
        assert!(
            matches!(answered, DaemonEvent::SessionEvent(_)),
            "{answered:?}"
        );
        assert_eq!(
            read_choice(&dir, Vendor::Claude),
            StoredChoice::default(),
            "nothing stored"
        );
    }

    #[test]
    fn a_stale_token_is_refused_and_a_retried_write_is_not() {
        let dir = temp_dir("cas");
        let before = choice_version(&read_choice(&dir, Vendor::Codex));
        write(
            &dir,
            Vendor::Codex,
            &ProviderExecutableMethod::Env,
            None,
            Some(&before),
        )
        .unwrap();
        // The same write again under the old token: already true, so accepted.
        write(
            &dir,
            Vendor::Codex,
            &ProviderExecutableMethod::Env,
            None,
            Some(&before),
        )
        .unwrap();
        // A different write under the old token is somebody else's edit being overwritten.
        let err = write(
            &dir,
            Vendor::Codex,
            &ProviderExecutableMethod::Auto,
            None,
            Some(&before),
        )
        .unwrap_err();
        assert!(crate::paths::is_stale_model_list(&err));
    }

    /// **Against real processes**, because the verdict's whole value is what an actual `--version`
    /// run does: a stand-in CLI is accepted, a program that refuses the flag is rejected, and a file
    /// that merely carries the execute bit — which the old check accepted — is rejected too.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_verdict_holds_for_real_programs() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = temp_dir("real");
        let script = |name: &str, body: &str| {
            let path = dir.join(name);
            std::fs::write(&path, body).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path.display().to_string()
        };
        let genuine = script("claude", "#!/bin/sh\necho '2.1.251 (Claude Code)'\n");
        let refuses = script("tool", "#!/bin/sh\necho 'unknown option' >&2\nexit 2\n");
        // Bytes no loader accepts and no shell would try: the OS refuses it outright (ENOEXEC).
        let not_a_program = {
            let path = script("blob", "");
            std::fs::write(&path, [0x7f, b'E', b'L', b'F', 0, 0, 0, 0]).unwrap();
            path
        };
        // An npm shim whose interpreter is missing: a correct CLI in a broken environment. The
        // shell's 127 is not evidence against the program, so it must not be refused.
        let missing_runtime = script(
            "gemini",
            "#!/usr/bin/env cadre-no-such-interpreter\necho x\n",
        );

        let probe = cadre_adapter::version::VersionProbe::new();
        for (path, expected) in [
            (&genuine, ProviderExecutableState::Ok),
            (&refuses, ProviderExecutableState::Rejected),
            (&not_a_program, ProviderExecutableState::Rejected),
            (&missing_runtime, ProviderExecutableState::Unverified),
        ] {
            let dated = probe.of(path).await;
            let (state, warning) = assess(Vendor::Claude, &Ok(path.clone()), Some(&dated));
            assert_eq!(state, expected, "{path}: {dated:?}");
            if expected == ProviderExecutableState::Ok {
                assert_eq!(warning, None);
            }
        }
    }

    #[test]
    fn nothing_stored_reports_what_the_original_rule_amounts_to() {
        let none = StoredChoice::default();
        assert_eq!(
            effective_method(&none, None),
            ProviderExecutableMethod::Auto
        );
        assert_eq!(
            effective_method(&none, Some("/x/claude")),
            ProviderExecutableMethod::Env
        );
        let chosen = StoredChoice {
            method: Some("auto".into()),
            path: None,
        };
        assert_eq!(
            effective_method(&chosen, Some("/x/claude")),
            ProviderExecutableMethod::Auto
        );
    }
}
