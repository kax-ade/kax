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
            lines.push(format!(
                "  warning: the relay would not revoke the refresh token ({err})"
            ));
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
        /*
         * A relay named here selects an account, and must not degrade into a bare URL override.
         *
         * `resolve_account`'s A9 rule is that an override matching no account "stays a pure URL
         * override and the active account is used" -- correct for a verb that *talks to* a relay with
         * whatever credential you hold, and wrong for this one, where the relay says which account to
         * sign out. Delegating it produced a genuinely bad outcome: with the account on relay A
         * already signed out and a live account on relay B, `cadre logout https://A` resolved to B,
         * sent **B's refresh token to relay A** -- a token handed to a server that has no business
         * seeing it -- and then signed B out. So an override that names no signed-in account is
         * refused here before `resolve_account` is consulted.
         */
        if let Some(relay) = relay_url {
            let on_relay = cadred::paths::read_accounts(config_dir)
                .into_iter()
                .filter(|account| cadred::paths::same_relay_url(&account.relay_url, relay))
                .collect::<Vec<_>>();
            if !on_relay.iter().any(cadred::paths::Account::is_signed_in) {
                return Err(if on_relay.is_empty() {
                    format!(
                        "error: this machine holds no account on {relay}\n  see them with:  cadre accounts list"
                    )
                } else {
                    format!(
                        "error: every account this machine holds on {relay} is already signed out\n  their keys are kept so their archives stay readable"
                    )
                });
            }
        }
        return cadred::paths::resolve_account(config_dir, relay_url)
            .map_err(|err| err.to_string());
    };
    let matched: Vec<cadred::paths::Account> = cadred::paths::read_accounts(config_dir)
        .into_iter()
        .filter(|account| {
            account.user_id == user_id
                && relay_url
                    .is_none_or(|relay| cadred::paths::same_relay_url(&account.relay_url, relay))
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
    /*
     * The **account's** relay, never the caller's override.
     *
     * Every other verb uses `relay_url_override.unwrap_or(&account.relay_url)` so that the URL you
     * were given is the URL you talk to. A refresh token is not like that: it is only valid at the
     * relay that issued it, and posting it anywhere else hands a live credential to a server with no
     * business seeing it. `select_account` has already refused an override that names no account here,
     * so the two agree in every case that gets this far -- this is belt and braces on a mistake worth
     * making impossible.
     */
    let relay = account.relay_url.as_str();

    /*
     * Local sign-out first, then revocation.
     *
     * The reverse order has a state with no recovery: the token is revoked at the relay while the
     * record still reads signed in, so the account looks usable and every request it makes fails
     * authentication. This way round, the failure that remains is the one C15 already handles -- the
     * record says signed out and the warning says the token could not be revoked -- and the token is
     * off this disk regardless, so it cannot be spent from here.
     */
    let token = account.refresh_token.clone();
    if let Err(err) =
        cadred::paths::sign_out_account(&config_dir, &account.relay_url, &account.user_id)
    {
        eprintln!("error: the account could not be signed out on disk ({err})");
        return 1;
    }
    let http = cadred::http::DaemonHttpTransport::default();
    let revocation = revoke_refresh_token(&http, relay, token.as_deref()).await;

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
            assert!(
                text.contains("archive grants are sealed"),
                "the keys, and why: {text}"
            );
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
        assert!(
            text.contains("signed out dee on https://relay.test locally"),
            "{text}"
        );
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
        assert!(
            err.contains("cadre accounts list"),
            "it names the way to look: {err}"
        );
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
        assert!(
            err.contains("archives stay readable"),
            "it says why the keys are still there: {err}"
        );
    }

    /// The token-to-the-wrong-relay defect, kept closed.
    ///
    /// Raised by an independent review. `resolve_account`'s A9 rule lets an override that matches no
    /// account fall through to the active one, which for this verb meant `cadre logout https://A`
    /// resolving to the live account on relay **B**, posting B's refresh token to relay A, and signing
    /// B out. Both halves are wrong and the first is a credential handed to the wrong server.
    #[test]
    fn a_relay_that_holds_no_signed_in_account_is_refused_not_redirected() {
        let dir = store("unmatched-relay-override");
        cadred::paths::append_account(&dir, &held("https://a", "gone")).expect("append");
        cadred::paths::append_account(&dir, &held("https://b", "live")).expect("append");
        cadred::paths::sign_out_account(&dir, "https://a", "gone").expect("sign out");

        // The premise: resolve_account alone would answer with the account on the *other* relay.
        assert_eq!(
            cadred::paths::resolve_account(&dir, Some("https://a"))
                .expect("falls through")
                .user_id,
            "live",
        );

        let err = select_account(&dir, Some("https://a"), None).expect_err("must refuse");
        assert!(err.contains("already signed out"), "{err}");
        assert!(
            !err.contains("live"),
            "it must not name, or reach, the other relay's account: {err}"
        );
    }

    #[test]
    fn a_relay_this_machine_has_never_held_is_refused() {
        let dir = store("unknown-relay-override");
        cadred::paths::append_account(&dir, &held("https://b", "live")).expect("append");

        let err = select_account(&dir, Some("https://nowhere"), None).expect_err("must refuse");
        assert!(err.contains("no account on https://nowhere"), "{err}");
    }

    /// The override still selects normally when it does name a signed-in account.
    #[test]
    fn a_relay_that_does_hold_a_signed_in_account_still_selects_it() {
        let dir = store("matched-relay-override");
        cadred::paths::append_account(&dir, &held("https://a", "one")).expect("append");
        cadred::paths::append_account(&dir, &held("https://b", "two")).expect("append");

        assert_eq!(
            select_account(&dir, Some("https://a"), None)
                .expect("selects")
                .user_id,
            "one"
        );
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
        assert!(
            err.contains("https://a") && err.contains("https://b"),
            "{err}"
        );
    }

    /// Decision 5 end-to-end (#203 §F): signing out one of two accounts sharing a relay revokes
    /// only its refresh token via `POST /auth/logout` and preserves the machine binding, the
    /// stored keypair (so a subsequent re-login reuses it without minting), and the per-account
    /// local state on disk.
    #[tokio::test]
    async fn sign_out_revokes_refresh_token_and_keeps_binding_keypair_and_local_state() {
        use std::sync::{Arc, Mutex};

        struct RecordingHttp {
            calls: Arc<Mutex<Vec<(String, String, String)>>>,
        }

        #[async_trait::async_trait]
        impl HttpTransport for RecordingHttp {
            async fn send(
                &self,
                req: cadre_archive::HttpRequest,
            ) -> cadre_archive::Result<cadre_archive::HttpResponse> {
                let body = String::from_utf8_lossy(req.body.as_deref().unwrap_or(&[])).into_owned();
                self.calls
                    .lock()
                    .unwrap()
                    .push((req.method.to_owned(), req.url, body));
                Ok(cadre_archive::HttpResponse {
                    status: 204,
                    body: vec![],
                })
            }
        }

        let dir = store("decision5-e2e");
        let relay = "https://shared-relay.example";

        let mut alice = held(relay, "u-alice");
        alice.public_key = "alice-pub-keep".to_owned();
        alice.secret_key = "alice-sec-keep".to_owned();
        alice.usk = Some("alice-usk-keep".to_owned());
        alice.refresh_token = Some("rt-alice-secret".to_owned());
        let bob = held(relay, "u-bob");

        let alice_id = alice.account_id.clone();
        let bob_id = bob.account_id.clone();
        cadred::paths::append_account(&dir, &alice).expect("append alice");
        cadred::paths::append_account(&dir, &bob).expect("append bob");

        // Machine binding for Alice on the shared relay + local per-account DB state.
        let bindings_dir = dir.join("bindings");
        std::fs::create_dir_all(&bindings_dir).unwrap();
        let binding_file = bindings_dir.join("b-alice.json");
        std::fs::write(
            &binding_file,
            serde_json::json!({
                "bindingId": "b-alice",
                "relayUrl": relay,
                "machineId": "m-shared",
                "workspaceId": "ws-a",
                "accountId": alice_id,
                "publicKey": "mach-pk",
                "secretKey": "mach-sk",
            })
            .to_string(),
        )
        .unwrap();
        let alice_db = cadred::account_stores::account_db_path(&dir, Some(&alice_id));
        std::fs::create_dir_all(alice_db.parent().unwrap()).unwrap();
        std::fs::write(&alice_db, b"alice-local-state").unwrap();

        // Sign out Alice (explicit --user because two accounts share `relay`).
        let selected = select_account(&dir, Some(relay), Some("u-alice")).expect("select alice");
        assert_eq!(selected.account_id, alice_id);
        let token = selected.refresh_token.clone();
        cadred::paths::sign_out_account(&dir, &selected.relay_url, &selected.user_id)
            .expect("sign out alice");

        let calls = Arc::new(Mutex::new(Vec::new()));
        let http = RecordingHttp {
            calls: Arc::clone(&calls),
        };
        let rev = revoke_refresh_token(&http, relay, token.as_deref()).await;
        assert_eq!(rev, Revocation::Revoked);

        // 1. Refresh token revocation posted to Alice's relay with Alice's token.
        let recorded = calls.lock().unwrap();
        assert_eq!(recorded.len(), 1);
        assert_eq!(recorded[0].0, "POST");
        assert_eq!(recorded[0].1, format!("{relay}/auth/logout"));
        assert!(
            recorded[0].2.contains("rt-alice-secret"),
            "{}",
            recorded[0].2
        );
        drop(recorded);

        // 2. Machine binding survives sign-out intact, and Bob stays signed in.
        assert!(binding_file.exists(), "binding must survive sign-out");
        let bindings = cadred::paths::read_bindings(&dir);
        assert_eq!(bindings.len(), 1);
        assert_eq!(bindings[0].binding_id, "b-alice");
        let all_accounts = cadred::paths::read_accounts(&dir);
        let bob_after = all_accounts
            .iter()
            .find(|a| a.account_id == bob_id)
            .expect("bob remains");
        assert!(bob_after.is_signed_in(), "Bob must stay signed in");

        // 3. Alice's keypair, USK, and per-account local state survive intact, and re-login
        //    reads back the existing keypair rather than minting a new one.
        let alice_after = all_accounts
            .iter()
            .find(|a| a.account_id == alice_id)
            .expect("alice file kept");
        assert!(!alice_after.is_signed_in());
        assert!(alice_after.refresh_token.is_none());
        assert_eq!(alice_after.public_key, "alice-pub-keep");
        assert_eq!(alice_after.secret_key, "alice-sec-keep");
        assert_eq!(alice_after.usk.as_deref(), Some("alice-usk-keep"));
        assert_eq!(std::fs::read(&alice_db).unwrap(), b"alice-local-state");

        // Re-login preserves the stored keypair and clears signed_out.
        let mut relogin = alice_after.clone();
        relogin.signed_out = false;
        relogin.refresh_token = Some("rt-alice-new".to_owned());
        cadred::paths::append_account(&dir, &relogin).expect("re-login");
        let alice_relogged = cadred::paths::read_accounts(&dir)
            .into_iter()
            .find(|a| a.account_id == alice_id)
            .expect("alice relogged");
        assert!(alice_relogged.is_signed_in());
        assert_eq!(alice_relogged.public_key, "alice-pub-keep");
        assert_eq!(alice_relogged.secret_key, "alice-sec-keep");
    }
}
