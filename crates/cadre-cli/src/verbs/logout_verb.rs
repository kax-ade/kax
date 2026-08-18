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

/// Which account to sign out, given an optional relay and an optional user.
///
/// With `--user` this is a direct lookup over the store rather than a call into `resolve_account`,
/// and deliberately so: `resolve_account` answers "who am I", which a signed-out account is not, and
/// it refuses an ambiguous relay. Naming the user *resolves* that ambiguity, so routing through the
/// refusal would reject the one input that answers it.
///
/// Signing out an account that is already signed out is refused rather than repeated, so the GUI and
/// a script both learn that nothing happened instead of seeing a second success.
fn select_account(
    config_dir: &std::path::Path,
    relay_url: Option<&str>,
    user_id: Option<&str>,
) -> Result<cadred::paths::Account, String> {
    let Some(user_id) = user_id else {
        return cadred::paths::resolve_account(config_dir, relay_url).map_err(|err| err.to_string());
    };
    let matched: Vec<cadred::paths::Account> = cadred::paths::read_accounts(config_dir)
        .into_iter()
        .filter(|account| {
            account.user_id == user_id
                && relay_url.is_none_or(|relay| {
                    cadred::paths::same_relay_url(&account.relay_url, relay)
                })
        })
        .collect();
    match matched.as_slice() {
        [] => Err(format!(
            "error: this machine holds no account for {user_id}{}\n  see them with:  cadre accounts list",
            relay_url.map(|relay| format!(" on {relay}")).unwrap_or_default()
        )),
        [only] if only.signed_out => Err(format!(
            "error: {user_id} is already signed out on {}\n  its keys are kept so its archives stay readable",
            only.relay_url
        )),
        [only] => Ok(only.clone()),
        several => Err(format!(
            "error: {user_id} names {} accounts on this machine, so it is not clear which to sign out\n  relays:  {}\n  name one with a relay url:  cadre logout <relay-url> --user {user_id}",
            several.len(),
            several.iter().map(|a| a.relay_url.clone()).collect::<Vec<_>>().join(", ")
        )),
    }
}

/// `cadre logout [relay-url] [--user <userId>]`.
///
/// Exit codes match the rest of the CLI: `0` when the account was signed out, `1` when the machine
/// holds no account to sign out of or the relay named is ambiguous. A failed revocation is **not**
/// a non-zero exit — the local sign-out succeeded, which is what was asked for, and the warning
/// carries the rest.
pub async fn run_logout(relay_url: Option<&str>, user_id: Option<&str>) -> u8 {
    let config_dir = cadred::paths::default_config_dir();
    // `--user` names the account outright, which is what makes this usable on a machine holding two
    // accounts on one relay -- the case `resolve_account` refuses rather than guessing. Without it,
    // the ordinary resolution applies, so a single-account machine needs no flag.
    let account = match select_account(&config_dir, relay_url, user_id) {
        Ok(account) => account,
        Err(message) => {
            eprintln!("{message}");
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

    fn store(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("cadre-logout-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn held(relay: &str, user: &str) -> cadred::paths::Account {
        cadred::paths::Account {
            account_id: cadred::paths::account_id_for(relay, user),
            relay_url: relay.to_string(),
            user_id: user.to_string(),
            public_key: format!("pk-{user}"),
            secret_key: format!("sk-{user}"),
            display_name: user.to_string(),
            ..Default::default()
        }
    }

    /// C18: naming the user is what makes a two-accounts-on-one-relay machine signable-out. Routing
    /// through `resolve_account` would refuse the very input that disambiguates.
    #[test]
    fn naming_a_user_resolves_the_ambiguity_resolve_account_refuses() {
        let dir = store("ambiguous-relay");
        cadred::paths::append_account(&dir, &held("https://r", "one")).expect("append");
        cadred::paths::append_account(&dir, &held("https://r", "two")).expect("append");

        assert!(
            cadred::paths::resolve_account(&dir, Some("https://r")).is_err(),
            "the premise: the relay alone is ambiguous"
        );
        let picked = select_account(&dir, Some("https://r"), Some("two")).expect("names one");
        assert_eq!(picked.user_id, "two");
    }

    #[test]
    fn an_unknown_user_is_refused_with_the_command_that_lists_them() {
        let dir = store("unknown-user");
        cadred::paths::append_account(&dir, &held("https://r", "one")).expect("append");

        let err = select_account(&dir, None, Some("nobody")).expect_err("must refuse");
        assert!(err.contains("holds no account for nobody"), "{err}");
        assert!(err.contains("cadre accounts list"), "it names the way to look: {err}");
    }

    /// Signing out twice must not read as two successes -- the GUI retries, and a second "signed
    /// out" line would hide that the first one had already done it.
    #[test]
    fn an_account_that_is_already_signed_out_is_refused_rather_than_repeated() {
        let dir = store("already-signed-out");
        cadred::paths::append_account(&dir, &held("https://r", "one")).expect("append");
        cadred::paths::sign_out_account(&dir, "https://r", "one").expect("sign out");

        let err = select_account(&dir, None, Some("one")).expect_err("must refuse");
        assert!(err.contains("already signed out"), "{err}");
        assert!(err.contains("archives stay readable"), "it says why the keys are still there: {err}");
    }

    /// One user id on two different relays is a real shape (the same person on two servers), so it
    /// refuses and names the relays rather than signing out whichever sorted first.
    #[test]
    fn one_user_on_two_relays_is_refused_and_names_both() {
        let dir = store("user-on-two-relays");
        cadred::paths::append_account(&dir, &held("https://a", "same")).expect("append");
        cadred::paths::append_account(&dir, &held("https://b", "same")).expect("append");

        let err = select_account(&dir, None, Some("same")).expect_err("must refuse");
        assert!(err.contains("names 2 accounts"), "{err}");
        assert!(err.contains("https://a") && err.contains("https://b"), "{err}");
    }
}
