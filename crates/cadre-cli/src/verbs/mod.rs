//! The client verbs — everything that talks to a daemon or a relay rather than starting one.
//!
//! | module | `packages/cli/src/…` |
//! |---|---|
//! | [`ps`], [`ps_verb`] | `cli.ts`'s `addPsSummary` / `printPsRoster` and the `ps` body |
//! | [`relay_rest`] | `fanout.ts` |
//! | [`session_format`] | `format.ts` |
//! | [`session_client`] | `session-client.ts` — `cadre spawn` and `cadre attach` |
//! | [`run_wrapper`], [`terminal`] | `run.ts` — `cadre run`'s takeover and its local terminal |
//! | [`pair`] | `pair.ts`'s two network flows — `cadre login`'s device and `--key` halves |
//! | [`invite`] | `invite.ts` |
//! | [`login_verb`] | `cli.ts`'s `login` and `pair` dispatch |
//! | [`account_auth`] | nothing — `--account` and the revoked-device sentence every relay verb shares (#203) |
//! | [`accounts_verb`] | nothing — the credential store the desktop app reads, added with #203 §F |
//! | [`recovery_key_verb`] | nothing — `cadre accounts export-recovery-key`, the key file #649 asks for |
//! | [`logout_verb`] | nothing — `cli.ts`'s `logout` was declined, and this is issue #203 §F's verb instead |
//! | [`enroll_verb`] | `cli.ts`'s `parseInviteArgs`, `parseWorkspacesArgs`, `runEnrollmentCommand` |
//! | [`machine_verb`] | nothing — `cadre machine add`, which mints and redeems in one process (#51) |
//! | [`plugin_verb`] | nothing — `cadre plugin pack \| install \| list`, the developer's route into the package installer |
//! | [`plugin_publish`] | nothing — `cadre plugin publish`, the other end of the same route (spec §4.4) |
//! | [`spawn_verb`], [`attach_verb`], [`run_verb`] | the three verb bodies in `cli.ts` |
//!
//! # The two things every verb here shares
//!
//! [`NOT_LOGGED_IN`] and [`stdin_lines`] live here rather than in one verb, for the reason the
//! port keeps returning to: a second copy of a user-visible string is a string that drifts, and
//! both CLIs answer the same machine until PR 7.

pub mod account_auth;
pub mod accounts_verb;
pub mod attach_verb;
pub mod enroll_verb;
pub mod invite;
pub mod login_verb;
pub mod logout_verb;
pub mod machine_verb;
pub mod pair;
pub mod plugin_publish;
pub mod plugin_verb;
pub mod provider_accounts_verb;
pub mod ps;
pub mod ps_verb;
pub mod recovery_key_verb;
pub mod relay_rest;
mod relay_trust;
pub mod run_verb;
pub mod run_wrapper;
pub mod session_client;
pub mod session_format;
pub mod session_verb;
pub mod spawn_verb;
pub mod terminal;

/// Every command that needs `user.json` says this — `cli.ts:180`, byte for byte, including the
/// ASCII hyphen and the `<relay-url>` placeholder.
///
/// It used to name the `<code>` form, which sent the commonest first-run failure straight into the
/// one enrollment command that cannot succeed.
pub(crate) const NOT_LOGGED_IN: &str = "error: not logged in - run `cadre login <relay-url>` first";

/// `os.userInfo().username || "cli"` — `bin.ts:17-18`, which uses the same value for `userId` and
/// for the display name.
///
/// `||`, not `??`: an empty username falls through to `"cli"`. Rust has no `userInfo()`, so this
/// is the environment lookup [`crate::autostart::RealHost::detect`] already uses, in the same
/// order, and the empty-string case is what makes the two spellings agree.
/// The machine key pins every relay verb shares (issue #876): `known_machines.json` in the state
/// directory, keyed by relay URL. Trust on first use; see `cadre_forwarder::FileMachineKeyPins`.
pub(crate) fn machine_key_pins(
    relay_url: &str,
) -> std::sync::Arc<dyn cadre_forwarder::MachineKeyPinStore> {
    std::sync::Arc::new(cadre_forwarder::FileMachineKeyPins::new(
        cadred::paths::default_config_dir().join("known_machines.json"),
        relay_url,
    ))
}

pub(crate) fn default_identity() -> String {
    let user = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .or_else(|_| std::env::var("LOGNAME"))
        .unwrap_or_default();
    if user.is_empty() {
        "cli".to_string()
    } else {
        user
    }
}

/// `bin.ts`'s `stdinLines()` — one line per `readline` event, with the newline stripped.
///
/// A **detached** `std::thread` for the reason [`terminal::process_terminal`] spells out at
/// length: a blocking read on stdin cannot be cancelled, and anything that obliges the runtime to
/// wait for it turns "the session ended" into "the CLI hangs until you press a key". The receiver
/// closing ends the thread at its next line; process exit reaps it otherwise.
pub(crate) fn stdin_lines() -> tokio::sync::mpsc::UnboundedReceiver<String> {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    std::thread::spawn(move || {
        // `BufRead::lines` strips the trailing newline and the carriage return before it, which
        // is the line `readline` yields.
        for line in std::io::BufRead::lines(std::io::stdin().lock()) {
            let Ok(line) = line else { break };
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    rx
}
