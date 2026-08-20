//! The three credential commands the webview gets: list, upsert, sign out.
//!
//! # Why these exist at all
//!
//! The app used to keep its relay credentials in webview `localStorage` — the device secret key, the
//! `usk`, the recovery keys and the refresh token, in one plaintext JSON blob under
//! `cadre.settings`. That gave one product two credential stores which disagreed: signing out in the
//! GUI dropped a `localStorage` row, revoked nothing on the relay, and left `~/.cadre` fully
//! authenticated. These commands put the app on the machine store the CLI and the daemon already
//! use.
//!
//! # Why they shell out
//!
//! Each one runs the bundled `cadre` sidecar. The alternatives were to link `cadred` — eleven
//! sibling crates, the daemon and transport among them, into a shell whose whole dependency list is
//! five — or to reimplement `accounts/` here, which would put the file format in a second place and
//! let *sign-out semantics* drift between the GUI and the CLI. That drift is the bug class the move
//! exists to remove, so the subprocess is the point rather than a shortcut.
//!
//! # What this does not widen
//!
//! `argv.rs` remains the boundary for `cadre_exec`, and its refusal of `login` is untouched. These
//! commands build their own argv in Rust; the webview supplies values, never flags. That distinction
//! is what [`checked_value`] enforces — a `userId` of `--machine-only` must not arrive as one.

use std::path::Path;
use std::time::Duration;

use crate::exec::{self, ExecResult};

/// How long a store operation may take. Generous for three file writes, and far under
/// [`exec::MAX_TIMEOUT_MS`]: these are local and a hang means something is wrong rather than slow.
const STORE_TIMEOUT: Duration = Duration::from_secs(10);

/// Refuse a webview-supplied value that could be read as a flag, or that is empty.
///
/// Shared with [`crate::enroll`] rather than copied into it: the rule is the boundary itself, and two
/// copies of a boundary drift. The same goes for [`require_success`].
///
/// A leading `-` is the whole hazard: the values here land in fixed argv positions, so
/// `--user --machine-only` would hand the CLI a flag it does have. `Command::args` never involves a
/// shell, so quoting and metacharacters are not the concern — argument *identity* is.
pub(crate) fn checked_value(label: &str, value: &str) -> Result<String, String> {
    if value.is_empty() {
        return Err(format!("{label} must not be empty"));
    }
    if value.starts_with('-') {
        return Err(format!("{label} must not start with '-'"));
    }
    Ok(value.to_string())
}

/// Run the sidecar and require a clean exit, returning stdout.
///
/// A non-zero exit carries the CLI's own stderr as the error, so the GUI shows the sentence the CLI
/// wrote rather than a generic failure. That matters most for the refusals this store makes on
/// purpose — "already signed out", "holds no account for …".
pub(crate) fn require_success(result: ExecResult, what: &str) -> Result<String, String> {
    if result.timed_out {
        return Err(format!("{what} timed out"));
    }
    if result.code != Some(0) {
        let detail = result.stderr.trim();
        let detail = if detail.is_empty() { result.stdout.trim() } else { detail };
        return Err(if detail.is_empty() {
            format!("{what} failed (exit {:?})", result.code)
        } else {
            detail.to_string()
        });
    }
    Ok(result.stdout)
}

/// `cadre accounts list --json --all` — every account, signed out ones included.
///
/// `--all` is load-bearing rather than generous. The webview needs the signed-out records to tell "this
/// machine has never held this account" from "this machine signed it out": without that distinction the
/// migration re-wrote a stale `localStorage` row over a signed-out record, resurrecting the account and
/// replacing its `usk` with the row's absent one. The webview filters them for display.
///
/// Returned as a string and parsed in the webview rather than re-typed here: the shape is the store's
/// and the client's `JoinedServer`, and a third definition in this crate would be a third thing to
/// keep in step.
pub fn list(native_cli: &Path) -> Result<String, String> {
    let result = exec::run_engine(native_cli, &list_args(), &[], STORE_TIMEOUT)?;
    let body = require_success(result, "reading this machine's accounts")?;
    let body = body.trim();
    // An empty store still has to parse as a list on the other side.
    Ok(if body.is_empty() { "[]".to_string() } else { body.to_string() })
}

/// Split out so the flags can be asserted without a binary to run. `--all` is the load-bearing one.
fn list_args() -> Vec<String> {
    vec![
        "accounts".to_string(),
        "list".to_string(),
        "--json".to_string(),
        "--all".to_string(),
    ]
}

/// `cadre accounts upsert`, with the account on **stdin**.
///
/// `account_json` is passed through unparsed. Validating its shape here would mean a second copy of
/// the account schema in a crate that has no other reason to know it; the CLI validates it and its
/// refusal is what surfaces.
pub fn upsert(native_cli: &Path, account_json: String) -> Result<String, String> {
    if account_json.trim().is_empty() {
        return Err("an account payload must not be empty".to_string());
    }
    let args = vec!["accounts".to_string(), "upsert".to_string()];
    let result =
        exec::run_engine_with_stdin(native_cli, &args, &[], STORE_TIMEOUT, Some(account_json))?;
    Ok(require_success(result, "writing an account")?.trim().to_string())
}

/// `cadre logout <relay-url> --user <userId>`.
///
/// Both values are named, never inferred: the GUI signs out the account the user clicked, and letting
/// the CLI resolve "the active account" instead would sign out a different one on a machine holding
/// several.
pub fn sign_out(native_cli: &Path, relay_url: &str, user_id: &str) -> Result<String, String> {
    let args = vec![
        "logout".to_string(),
        checked_value("relayUrl", relay_url)?,
        "--user".to_string(),
        checked_value("userId", user_id)?,
    ];
    let result = exec::run_engine(native_cli, &args, &[], STORE_TIMEOUT)?;
    Ok(require_success(result, "signing out")?.trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_value_that_could_be_read_as_a_flag_is_refused() {
        for hostile in ["--machine-only", "-x", "--user"] {
            assert!(
                checked_value("userId", hostile).is_err(),
                "`{hostile}` must not reach argv as a value"
            );
        }
    }

    /// `--all` is why the webview can tell "never held this account" from "signed it out", which is what
    /// keeps the migration from resurrecting one. Dropping the flag would reintroduce that silently, so
    /// it is pinned.
    #[test]
    fn the_listing_asks_for_signed_out_records_too() {
        assert_eq!(list_args(), vec!["accounts", "list", "--json", "--all"]);
    }

    #[test]
    fn an_empty_value_is_refused() {
        assert!(checked_value("relayUrl", "").is_err());
    }

    /// A relay URL is the ordinary case and must survive: it contains `:` and `/`, neither of which
    /// is a problem when no shell is involved.
    #[test]
    fn an_ordinary_relay_url_and_user_id_pass() {
        assert_eq!(checked_value("relayUrl", "https://relay.test").unwrap(), "https://relay.test");
        assert_eq!(checked_value("userId", "user_123-abc").unwrap(), "user_123-abc");
    }

    fn result(code: Option<i32>, stdout: &str, stderr: &str, timed_out: bool) -> ExecResult {
        ExecResult {
            code,
            stdout: stdout.to_string(),
            stderr: stderr.to_string(),
            timed_out,
        }
    }

    /// The CLI's refusals are the product's wording -- "already signed out", "holds no account for" --
    /// so they have to reach the GUI intact rather than as an exit code.
    #[test]
    fn a_refusal_surfaces_the_clis_own_sentence() {
        let err = require_success(
            result(Some(1), "", "error: dee is already signed out on https://r\n", false),
            "signing out",
        )
        .expect_err("must fail");
        assert_eq!(err, "error: dee is already signed out on https://r");
    }

    #[test]
    fn a_failure_with_no_stderr_still_says_something_actionable() {
        let err = require_success(result(Some(3), "", "", false), "writing an account")
            .expect_err("must fail");
        assert!(err.contains("writing an account failed"), "{err}");
    }

    #[test]
    fn a_timeout_is_reported_as_one_rather_than_as_an_exit_code() {
        let err = require_success(result(None, "", "", true), "reading this machine's accounts")
            .expect_err("must fail");
        assert!(err.contains("timed out"), "{err}");
    }

    #[test]
    fn a_clean_exit_returns_stdout() {
        assert_eq!(require_success(result(Some(0), "[]\n", "", false), "listing").unwrap(), "[]\n");
    }
}
