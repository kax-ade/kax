//! `cadre daemon mirror [on|off]` — read or write the mirror switch in `config.json`.
//!
//! # Why a config write and not a live command
//!
//! `mirror.enabled` is read **once**, by `cadred::start_daemon`, and the discovery it decides to
//! build is owned by the composition root rather than by the session manager the protocol's commands
//! reach (see `cadred::mirror`'s header: that file is "the only file in the workspace where discovery
//! and the manager are in the same room"). `MirrorDiscovery::stop()` does exist and does abort its
//! watchers, but stopping is only half a toggle: the tracked-path set it keeps is not cleared, so a
//! later `start()` skips every transcript it had already adopted, and the mirror rows already in the
//! roster would have to be retired one at a time — `drop_mirror` takes a single session id and
//! nothing enumerates the set. A toggle built on that would half-work, which is worse than a switch
//! that says what it does.
//!
//! So this writes the file the daemon reads at boot, and the change takes effect the next time the
//! daemon starts. **Which also makes it reachable when no daemon is running** — the state a user
//! turning mirroring off before their first `cadre up` is in, and one a protocol command could not
//! serve at all.
//!
//! Mirror rows already in the roster are left alone: they are `Origin::Discovered` cache entries
//! held in memory only, so a restart drops them and re-enabling brings them back from
//! `~/.claude/projects` and `~/.codex/sessions`. Nothing on disk is deleted either way.

use crate::cli::MirrorArgs;
use crate::errors::{Failure, EXIT_OK};

/// What the verb reports — the shape `packages/client/src/platform/localDaemon.ts` parses.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MirrorReport {
    /// The effective setting: `true` when the key is absent, because mirroring is on by default.
    pub enabled: bool,
    /// Whether `mirror.enabled` is actually written in the file, as opposed to defaulted.
    pub explicit: bool,
    pub file: String,
    /// Present only for a write: whether the effective value differed from what was already there.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changed: Option<bool>,
}

/// The one sentence this verb owes a reader, for both directions of a write.
///
/// A write never claims the running daemon changed behaviour, because it did not: the value is read
/// at boot. Saying so here is what keeps the CLI and the GUI's status line telling the same story.
const TAKES_EFFECT: &str = "it takes effect the next time the daemon starts";

fn parse_state(value: &str) -> Result<bool, Failure> {
    match value {
        "on" => Ok(true),
        "off" => Ok(false),
        other => Err(Failure::unknown(format!(
            "unknown mirror state: {other} (expected on or off)"
        ))),
    }
}

/// Read, or write and then read back. Returns the process exit code.
///
/// `--state-dir` is honoured here as well as through `CADRE_CONFIG_DIR` (which `main` sets from the
/// same flag), for the reason `run_up` does it: it makes the resolution a value a test can pass in
/// rather than a process-wide variable a test has to mutate.
pub fn run_mirror(args: &MirrorArgs) -> u8 {
    let state_dir = args
        .state_dir
        .clone()
        .unwrap_or_else(cadred::paths::default_config_dir);
    let before = cadred::paths::read_mirror_config(&state_dir).enabled;

    let changed = match args.state.as_deref() {
        None => None,
        Some(state) => {
            let wanted = match parse_state(state) {
                Ok(wanted) => wanted,
                Err(failure) => return crate::cli::report_failure(&failure, args.json),
            };
            if let Err(err) = cadred::paths::set_mirror_enabled(&state_dir, Some(wanted)) {
                return crate::cli::report_failure(
                    &Failure::unknown(format!("the mirror setting could not be saved: {err}")),
                    args.json,
                );
            }
            // Against the *effective* value, so turning mirroring on where the key was simply absent
            // reports "already on" rather than a change nothing can observe.
            Some(before.unwrap_or(true) != wanted)
        }
    };

    let config = cadred::paths::read_mirror_config(&state_dir);
    let report = MirrorReport {
        enabled: config.enabled.unwrap_or(true),
        explicit: config.enabled.is_some(),
        file: cadred::paths::config_path(&state_dir)
            .to_string_lossy()
            .into_owned(),
        changed,
    };
    if args.json {
        println!(
            "{}",
            serde_json::to_string_pretty(&report).unwrap_or_default()
        );
    } else {
        for line in format_mirror(&report) {
            println!("{line}");
        }
    }
    EXIT_OK
}

/// The human form. Pure, so the wording is testable without a state directory.
#[must_use]
pub fn format_mirror(report: &MirrorReport) -> Vec<String> {
    let state = if report.enabled { "on" } else { "off" };
    match report.changed {
        None if report.explicit => {
            vec![format!("mirroring is {state} (set in {})", report.file)]
        }
        None => vec![format!(
            "mirroring is {state} (the default; {} says nothing about it)",
            report.file
        )],
        // "saved as", not "is now": the daemon that may be running right now is still doing what it
        // read at boot, and a present tense followed by "takes effect later" is two claims that
        // contradict each other.
        Some(true) => vec![format!("mirroring saved as {state}; {TAKES_EFFECT}")],
        Some(false) => vec![format!("mirroring was already {state}")],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(dir: &std::path::Path, state: Option<&str>) -> MirrorArgs {
        MirrorArgs {
            state: state.map(str::to_string),
            state_dir: Some(dir.to_path_buf()),
            json: true,
        }
    }

    #[test]
    fn the_verb_reads_writes_and_reports_against_a_state_dir() {
        let dir = std::env::temp_dir().join(format!("cadre-mirror-verb-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");

        // A read with no file at all: on, and not explicit — and it writes nothing.
        assert_eq!(run_mirror(&args(&dir, None)), EXIT_OK);
        assert_eq!(cadred::paths::read_mirror_config(&dir).enabled, None);
        assert!(
            !cadred::paths::config_path(&dir).exists(),
            "a read created the file"
        );

        // Off, and the file says so.
        assert_eq!(run_mirror(&args(&dir, Some("off"))), EXIT_OK);
        assert_eq!(cadred::paths::read_mirror_config(&dir).enabled, Some(false));

        // On again.
        assert_eq!(run_mirror(&args(&dir, Some("on"))), EXIT_OK);
        assert_eq!(cadred::paths::read_mirror_config(&dir).enabled, Some(true));

        // A value that is neither is refused, and changes nothing.
        assert_eq!(
            run_mirror(&args(&dir, Some("maybe"))),
            crate::errors::EXIT_OTHER
        );
        assert_eq!(cadred::paths::read_mirror_config(&dir).enabled, Some(true));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_on_and_off_are_states() {
        assert_eq!(parse_state("on"), Ok(true));
        assert_eq!(parse_state("off"), Ok(false));
        for bogus in ["true", "false", "yes", "ON", "1", ""] {
            let err = parse_state(bogus).expect_err(bogus);
            assert!(
                err.message.contains("expected on or off"),
                "{}",
                err.message
            );
        }
    }

    #[test]
    fn a_write_never_claims_the_running_daemon_changed_behaviour() {
        // The whole honesty rule in one assertion: the sentence a write prints says *when* it applies
        // and does not say mirroring stopped.
        let report = MirrorReport {
            enabled: false,
            explicit: true,
            file: "C:/Users/dev/.cadre/config.json".into(),
            changed: Some(true),
        };
        let line = format_mirror(&report).join("\n");
        assert!(line.contains("next time the daemon starts"), "{line}");
        assert!(line.contains("saved as off"), "{line}");
        // The half the name is about: no present-tense claim about mirroring having stopped. "is
        // now off" would satisfy the two assertions above and still be the thing this forbids.
        for claim in ["is now", "is off", "stopped mirroring", "no longer"] {
            assert!(!line.contains(claim), "the write claims `{claim}`: {line}");
        }
    }

    #[test]
    fn a_read_says_whether_the_value_is_the_default_or_the_users() {
        let defaulted = MirrorReport {
            enabled: true,
            explicit: false,
            file: "C:/Users/dev/.cadre/config.json".into(),
            changed: None,
        };
        assert!(format_mirror(&defaulted)[0].contains("the default"));
        let explicit = MirrorReport {
            explicit: true,
            ..defaulted.clone()
        };
        assert!(format_mirror(&explicit)[0].contains("set in C:/Users/dev/.cadre/config.json"));
        // `changed: Some(false)` is the no-op write, which must not read as a change.
        let unchanged = MirrorReport {
            changed: Some(false),
            ..defaulted
        };
        assert_eq!(
            format_mirror(&unchanged),
            vec!["mirroring was already on".to_string()]
        );
    }

    #[test]
    fn the_json_payload_omits_changed_for_a_read() {
        let report = MirrorReport {
            enabled: true,
            explicit: false,
            file: "C:/x/config.json".into(),
            changed: None,
        };
        let json = serde_json::to_value(&report).expect("serialise");
        assert_eq!(json.get("changed"), None, "a read must not report a change");
        assert_eq!(json["enabled"], serde_json::Value::Bool(true));
        assert_eq!(json["explicit"], serde_json::Value::Bool(false));
        assert_eq!(
            json["file"],
            serde_json::Value::String("C:/x/config.json".into())
        );
    }
}
