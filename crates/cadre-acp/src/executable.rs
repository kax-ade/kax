//! Where `gemini` is found — **by delegation**, because D3 forbids a second answer to this.
//!
//! Gemini CLI is Node software distributed through npm, which is exactly the case the shared
//! resolver was written for and the reason it excludes batch shims: `npm i -g @google/gemini-cli`
//! puts a `gemini.cmd` on a Windows `PATH`, and a `.cmd` is not an executable image, so a spawn
//! without a shell fails on it. `cadre_adapter::path_search::resolve_vendor_command` already knows
//! that, already knows `CADRE_*_PATH` overrides the search, and already prepares the diagnosis for
//! the bare-spawn last resort. This module supplies four strings and nothing else.
//!
//! **There is no Node-locating logic here and there must never be.** Zed's approach — system Node
//! via `which`, semver-gated, else download v24 into the data dir — is recorded in the design as
//! the reference implementation of a problem CADRE does not have. We never run a bridge, so we
//! never need a runtime: we spawn the command the user installed, and if npm's shim is the only
//! thing on `PATH` the resolver says so in a sentence naming both fixes.
//!
//! # Measured on Windows, and it is a gap rather than a detail
//!
//! `npm i -g @google/gemini-cli` on Windows installs **`gemini.cmd`, `gemini.ps1` and a `sh`
//! script — and no executable image**. All three are refused: the first two by
//! [`cadre_adapter::path_search::BATCH_SHIM_EXTENSIONS`] and the rule behind it (a shell-less
//! `CreateProcess` cannot run a batch file), and the third because it is not launchable either.
//! So [`resolve_gemini_command`] returns the bare-name last resort with a `lookup_failure`, and
//! `GeminiAcpAdapter::start` refuses with it. **Gemini CLI is therefore unrunnable on Windows as
//! npm installs it.**
//!
//! The shared resolver's second fix — "set `CADRE_GEMINI_PATH` to the executable the shim
//! invokes" — does not close it either: the thing this shim invokes is `node` *plus a script
//! path*, which is two tokens, and the override takes one path. That is the honest state of it;
//! resolving it needs a decision about launching Node programs that D3 deliberately did not take,
//! and it is recorded here rather than discovered again by the next person whose spawn fails.
//! (The live test was run against a purpose-built launcher `.exe` outside the repository, so the
//! *wire* is verified even though this path is not.)

use cadre_adapter::path_search::{
    resolve_vendor_command, PathSearchDeps, ResolvedCommand, VendorCommand,
};
use cadre_adapter::AdapterAvailability;

/// The override, spelled like `CADRE_CLAUDE_PATH` and `CADRE_CODEX_PATH` before it.
pub const GEMINI_PATH_ENV: &str = "CADRE_GEMINI_PATH";

/// The command, as the user installed it.
pub const GEMINI_COMMAND: &str = "gemini";

/// The flag that puts Gemini CLI into ACP mode.
///
/// **`--acp` is the current spelling; `--experimental-acp` was the old one**, and CADRE sends only
/// the current one. Trying both would mean spawning the process twice to find out, and the failure
/// is loud either way — an older build rejects the unknown `--acp` at launch, which surfaces as a
/// spawn failure naming the flag rather than as a session that starts and does nothing.
///
/// **Measured** on `@google/gemini-cli` 0.55.1: `--acp` is accepted and speaks JSON-RPC on stdio;
/// `--experimental-acp` still exists and is marked deprecated. So sending only the current one is
/// right, and `crates/cadre-acp/tests/live_acp.rs` is what keeps that true.
pub const ACP_FLAG: &str = "--acp";

/// The three vendor-specific facts the shared chain needs.
pub const GEMINI: VendorCommand = VendorCommand {
    command: GEMINI_COMMAND,
    override_env: GEMINI_PATH_ENV,
    label: "Gemini CLI",
    install_url: "https://github.com/google-gemini/gemini-cli",
};

/// Resolve the `gemini` executable.
///
/// # Errors
///
/// Only from the override branch — the only one that can be *wrong* rather than empty.
pub fn resolve_gemini_command(deps: &PathSearchDeps) -> Result<ResolvedCommand, String> {
    resolve_vendor_command(GEMINI, deps)
}

/// The process-wide `gemini` probe, so the registry can advertise "this machine can run gemini"
/// separately from "CADRE supports gemini".
///
/// A bare-spawn last resort is reported as **unavailable** with the prepared reason, exactly as
/// Codex's probe does: on a machine where the walk found nothing, a bare spawn is overwhelmingly
/// "no such program", and the alternative is advertising an install that is not there.
#[must_use]
pub fn gemini_availability() -> &'static cadre_adapter::AvailabilityProbe {
    static PROBE: std::sync::OnceLock<cadre_adapter::AvailabilityProbe> =
        std::sync::OnceLock::new();
    PROBE.get_or_init(|| {
        cadre_adapter::AvailabilityProbe::new(|| {
            let resolved = resolve_gemini_command(&PathSearchDeps::host())?;
            match resolved.lookup_failure {
                Some(reason) => Err(reason),
                None => Ok(resolved.command),
            }
        })
    })
}

/// This machine's answer, for [`cadre_adapter::AgentAdapter::probe`].
#[must_use]
pub fn probe() -> AdapterAvailability {
    gemini_availability().check()
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_adapter::path_search::Platform;
    use std::collections::{BTreeMap, HashSet};

    /// Deps over a fixed set of "files that exist", so a Windows walk is assertable from a Linux
    /// CI box. `cadre-adapter`'s own helper is crate-private, and the struct is public precisely
    /// so a consumer can build one.
    fn fake(platform: Platform, path_var: &str, files: &[&str]) -> PathSearchDeps {
        let owned: HashSet<String> = files
            .iter()
            .map(|f| if platform == Platform::Windows { f.to_lowercase() } else { (*f).to_string() })
            .collect();
        let mut env = BTreeMap::new();
        env.insert("PATH".to_string(), path_var.to_string());
        PathSearchDeps {
            platform,
            env,
            is_executable: Box::new(move |p| {
                let key =
                    if platform == Platform::Windows { p.to_lowercase() } else { p.to_string() };
                owned.contains(&key)
            }),
        }
    }

    #[test]
    fn an_installed_gemini_resolves_to_its_absolute_path() {
        let deps = fake(Platform::Posix, "/usr/local/bin", &["/usr/local/bin/gemini"]);
        let resolved = resolve_gemini_command(&deps).unwrap();
        assert_eq!(resolved.command, "/usr/local/bin/gemini");
        assert_eq!(resolved.lookup_failure, None);
    }

    /// **The npm case, and the reason this crate writes no resolver of its own.** Gemini CLI is
    /// installed by npm, which on Windows leaves a `.cmd` shim — not an executable image, so a
    /// shell-less spawn cannot start it. The message must say that rather than "not found", or a
    /// user reinstalls the thing they already have.
    #[test]
    fn an_npm_shim_gets_the_shim_wording_rather_than_not_found() {
        let deps = fake(Platform::Windows, r"C:\npm", &[r"C:\npm\gemini.cmd"]);
        let resolved = resolve_gemini_command(&deps).unwrap();
        assert_eq!(resolved.command, "gemini", "the bare name is still a legitimate last resort");
        let reason = resolved.lookup_failure.expect("a shim is a prepared diagnosis");
        assert!(reason.contains(r"C:\npm\gemini.cmd"), "{reason}");
        assert!(reason.contains(".cmd"), "{reason}");
        assert!(reason.contains(GEMINI_PATH_ENV), "{reason}");
        assert!(!reason.contains("was not found on PATH"), "{reason}");
    }

    #[test]
    fn a_missing_gemini_prepares_a_not_found_diagnosis_naming_both_fixes() {
        let deps = fake(Platform::Posix, "/usr/bin", &[]);
        let resolved = resolve_gemini_command(&deps).unwrap();
        assert_eq!(resolved.command, "gemini");
        let reason = resolved.lookup_failure.unwrap();
        assert!(reason.contains("was not found on PATH"), "{reason}");
        assert!(reason.contains("gemini-cli"), "{reason}");
        assert!(reason.contains(GEMINI_PATH_ENV), "{reason}");
    }

    /// The override is checked by the same rules the search enforces, so a bad value is fatal
    /// rather than quietly falling through to a `gemini` that happens to be on `PATH`.
    #[test]
    fn a_bad_override_is_fatal_rather_than_falling_through() {
        let mut deps = fake(Platform::Posix, "/usr/bin", &["/usr/bin/gemini"]);
        deps.env.insert(GEMINI_PATH_ENV.to_string(), "/nope/gemini".to_string());
        let error = resolve_gemini_command(&deps).unwrap_err();
        assert!(error.contains("is not an executable file"), "{error}");
    }

    #[test]
    fn an_override_pointing_at_a_shim_is_refused_with_the_reason() {
        let mut deps = fake(Platform::Windows, r"C:\bin", &[r"C:\npm\gemini.cmd"]);
        deps.env.insert(GEMINI_PATH_ENV.to_string(), r"C:\npm\gemini.cmd".to_string());
        let error = resolve_gemini_command(&deps).unwrap_err();
        assert!(error.contains("batch shim cannot be spawned"), "{error}");
    }

    #[test]
    fn an_override_wins_over_a_gemini_on_path() {
        let mut deps =
            fake(Platform::Posix, "/usr/bin", &["/usr/bin/gemini", "/opt/gemini/bin/gemini"]);
        deps.env.insert(GEMINI_PATH_ENV.to_string(), "/opt/gemini/bin/gemini".to_string());
        assert_eq!(resolve_gemini_command(&deps).unwrap().command, "/opt/gemini/bin/gemini");
    }
}
