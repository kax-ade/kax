//! `cadre logout [relay-url]` — issue #203 §F.
//!
//! # Why this verb exists now, having been declined
//!
//! `usage.rs` recorded `logout` as **declined rather than unported**: it "cannot be made correct
//! for a machine holding a pre-multi-binding `relay.json`, where it would silently remove
//! nothing". That was true of the verb it described — the TypeScript one *removed bindings*, and a
//! machine with a legacy `relay.json` and no `bindings/` directory had none to remove, so the
//! command reported success having done nothing.
//!
//! §F decision 5 defines a different verb. Sign-out revokes the refresh token and **keeps** the
//! keypair, the binding and all local state, so this never reads `bindings/` at all and a legacy
//! `relay.json` is not something it can be wrong about. The objection is answered by the
//! redefinition; refusing on a legacy file would now block an operation that is correct.
//!
//! What replaces the refusal is saying what was kept. Somebody typing `logout` may reasonably
//! expect the machine to go offline, and it does not: the uplink is a *machine* enrolment with its
//! own keypair, and other people's use of this machine must not depend on one human signing out.
//! So the verb prints both halves — what it changed and what it deliberately did not.

use cadre_archive::{HttpRequest, HttpTransport};

/// What sign-out did remotely, so the printed report cannot claim more than happened.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Revocation {
    /// `POST /auth/logout` returned 2xx.
    Revoked,
    /// No refresh token was stored, so there was nothing to revoke — the state a `cadre login`
    /// account is always in, because the device flow never issues one (C14).
    NothingToRevoke,
    /// The call was attempted and failed. Sign-out still happened locally (C15).
    Failed(String),
}

/// The lines the verb prints, derived from the outcome rather than interleaved with the I/O.
///
/// Separated for [`crate::verbs::enroll_verb`]'s reason: `default_config_dir` reads a
/// process-wide environment variable, so a test that exercised the real verb would race every
/// other test in the binary. This keeps the wording assertable without a home directory.
#[must_use]
pub fn logout_lines(relay_url: &str, user_id: &str, revocation: &Revocation) -> Vec<String> {
    let mut lines = Vec::new();
    match revocation {
        Revocation::Revoked => {
            lines.push(format!("signed out {user_id} on {relay_url}"));
        }
        Revocation::NothingToRevoke => {
            lines.push(format!("signed out {user_id} on {relay_url}"));
            lines.push(
                "  no refresh token was stored for this account, so nothing needed revoking"
                    .to_string(),
            );
        }
        Revocation::Failed(err) => {
            lines.push(format!("signed out {user_id} on {relay_url} locally"));
            lines.push(format!("  warning: the relay would not revoke the refresh token ({err})"));
            lines.push(
                "  the token is gone from this machine either way, so it cannot be spent from here"
                    .to_string(),
            );
        }
    }
    // Always, and not as a footnote: the difference between this and what a user expects `logout`
    // to mean is the whole reason the verb was contentious.
    lines.push("  kept, by design:".to_string());
    lines.push(
        "    the device keypair and usk — archive grants are sealed to them, so discarding them \
         would make this account's archives unreadable"
            .to_string(),
    );
    lines.push(
        "    this machine's relay binding — it is a machine enrolment, not yours; re-doing it \
         needs a fresh auth key"
            .to_string(),
    );
    lines.push("    running sessions — the daemon owns them, and clients attach".to_string());
    lines.push("  sign in again:  cadre login <relay-url>".to_string());
    lines
}

/// Revoke the refresh token, if there is one.
///
/// `POST /auth/logout` is unauthenticated and takes `{refreshToken}`; it answers `{ok:true}`
/// whether or not the token was live, because "logging out a token that was already revoked is not
/// an error a client should handle" (`services/api/internal/server/accounts_writes.go:797-804`). It
/// does 400 an invalid *body*, which is why an absent token skips the call rather than sending an
/// empty string.
pub async fn revoke_refresh_token(
    http: &dyn HttpTransport,
    relay_url: &str,
    refresh_token: Option<&str>,
) -> Revocation {
    let Some(token) = refresh_token.filter(|token| !token.is_empty()) else {
        return Revocation::NothingToRevoke;
    };
    let base = relay_url.strip_suffix('/').unwrap_or(relay_url);
    let body = match serde_json::to_vec(&serde_json::json!({ "refreshToken": token })) {
        Ok(body) => body,
        Err(err) => return Revocation::Failed(err.to_string()),
    };
    let response = http
        .send(HttpRequest {
            method: "POST",
            url: format!("{base}/auth/logout"),
            headers: vec![("content-type".to_string(), "application/json".to_string())],
            body: Some(body),
        })
        .await;
    match response {
        Ok(response) if response.ok() => Revocation::Revoked,
        Ok(response) => Revocation::Failed(format!("status {}", response.status)),
        Err(err) => Revocation::Failed(err.to_string()),
    }
}

/// `cadre logout [relay-url]`.
///
/// Exit codes match the rest of the CLI: `0` when the account was signed out, `1` when the machine
/// holds no account to sign out of or the relay named is ambiguous. A failed revocation is **not**
/// a non-zero exit — the local sign-out succeeded, which is what was asked for, and the warning
/// carries the rest.
pub async fn run_logout(relay_url: Option<&str>) -> u8 {
    let config_dir = cadred::paths::default_config_dir();
    let account = match cadred::paths::resolve_account(&config_dir, relay_url) {
        Ok(account) => account,
        Err(refusal) => {
            eprintln!("{refusal}");
            return 1;
        }
    };
    // The caller's URL is the URL we talk to, the way every other verb treats an override.
    let relay = relay_url.unwrap_or(&account.relay_url);
    let http = cadred::http::DaemonHttpTransport::default();
    let revocation = revoke_refresh_token(&http, relay, account.refresh_token.as_deref()).await;

    if let Err(err) = cadred::paths::sign_out_account(&config_dir, &account.relay_url, &account.user_id) {
        eprintln!("error: the account could not be signed out on disk ({err})");
        return 1;
    }
    for line in logout_lines(relay, &account.user_id, &revocation) {
        println!("{line}");
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report(revocation: &Revocation) -> String {
        logout_lines("https://relay.test", "dee", revocation).join("\n")
    }

    /// C8: the verb's whole contract with the user is that it says what it left alone.
    #[test]
    fn every_outcome_reports_what_sign_out_kept() {
        for revocation in [
            Revocation::Revoked,
            Revocation::NothingToRevoke,
            Revocation::Failed("status 500".to_string()),
        ] {
            let text = report(&revocation);
            assert!(text.contains("kept, by design:"), "{text}");
            assert!(text.contains("archive grants are sealed"), "the keys, and why: {text}");
            assert!(text.contains("relay binding"), "the binding: {text}");
            assert!(text.contains("running sessions"), "in-flight work: {text}");
        }
    }

    /// C14: a `cadre login` account has no refresh token, and the report must not imply one was
    /// revoked.
    #[test]
    fn an_account_with_no_refresh_token_says_nothing_needed_revoking() {
        let text = report(&Revocation::NothingToRevoke);
        assert!(text.contains("nothing needed revoking"), "{text}");
    }

    /// C15: a failed revocation is a warning on a successful sign-out, not a silent success.
    #[test]
    fn a_failed_revocation_warns_and_still_reports_a_local_sign_out() {
        let text = report(&Revocation::Failed("status 503".to_string()));
        assert!(text.contains("signed out dee on https://relay.test locally"), "{text}");
        assert!(text.contains("warning:"), "{text}");
        assert!(text.contains("status 503"), "the reason is named: {text}");
        assert!(text.contains("cannot be spent from here"), "{text}");
    }

    #[test]
    fn a_successful_revocation_does_not_warn() {
        let text = report(&Revocation::Revoked);
        assert!(!text.contains("warning:"), "{text}");
        assert!(!text.contains("nothing needed revoking"), "{text}");
    }
}
