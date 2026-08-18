//! `cadre accounts list|upsert` — the credential store, as a verb.
//!
//! # Why the desktop app reaches its credentials through a subprocess
//!
//! The app used to keep them in webview `localStorage`, which meant one product had two credential
//! stores that disagreed: signing out in the GUI revoked nothing and left `~/.cadre` fully
//! authenticated. Moving the app onto this store fixes that, and the app reaches it by running the
//! `cadre` binary it already bundles as a sidecar.
//!
//! The two alternatives were worse. Linking `cadred` into the Tauri shell would pull eleven sibling
//! crates — the daemon, transport, adapter, forwarder — into a shell whose whole dependency list is
//! five, across a workspace boundary. Reimplementing `accounts/` in `src-tauri` would put the format
//! in a second place and, worse, let *sign-out semantics* drift between the GUI and the CLI, which
//! is the bug class the move exists to remove. A subprocess keeps one implementation.
//!
//! # `upsert` reads stdin, and that is not incidental
//!
//! An account carries a secret key, a `usk` and a recovery key. A command line is readable by every
//! process on the machine (`ps`, `Get-CimInstance Win32_Process`), so the payload never goes there.
//! Reads and sign-out carry no secret and use ordinary arguments.

use crate::cli::AccountsVerb;

/// `cadre accounts …`.
///
/// Exit codes: `0` on success, `1` when stdin held no valid account. Reading an empty store is
/// success — "this machine has no accounts" is an answer, not a failure.
pub fn run_accounts(verb: &AccountsVerb) -> u8 {
    let config_dir = cadred::paths::default_config_dir();
    match verb {
        AccountsVerb::List { json, all } => {
            let accounts = cadred::paths::read_accounts(&config_dir);
            let visible: Vec<cadred::paths::Account> =
                accounts.into_iter().filter(|a| *all || a.is_signed_in()).collect();
            if *json {
                match serde_json::to_string(&visible) {
                    Ok(body) => println!("{body}"),
                    Err(err) => {
                        eprintln!("error: the accounts could not be serialised ({err})");
                        return 1;
                    }
                }
            } else {
                for line in account_lines(&visible) {
                    println!("{line}");
                }
            }
            0
        }
        AccountsVerb::Upsert => {
            let mut body = String::new();
            if let Err(err) = std::io::Read::read_to_string(&mut std::io::stdin().lock(), &mut body) {
                eprintln!("error: the account could not be read from stdin ({err})");
                return 1;
            }
            let account: cadred::paths::Account = match serde_json::from_str(body.trim()) {
                Ok(account) => account,
                Err(err) => {
                    eprintln!("error: stdin did not hold an account ({err})");
                    return 1;
                }
            };
            let Some(account) = normalise_upsert(account) else {
                eprintln!(
                    "error: an account needs a relayUrl, a userId, a publicKey and a secretKey"
                );
                return 1;
            };
            if let Err(err) = cadred::paths::append_account(&config_dir, &account) {
                eprintln!("error: the account could not be written ({err})");
                return 1;
            }
            // The active pointer is set only when there is none, for `migrate_user_config`'s reason:
            // a concurrent sign-in may have chosen an account already, and overwriting would move
            // the user back to one they did not pick.
            if cadred::paths::read_active_account_id(&config_dir).is_none() {
                if let Err(err) =
                    cadred::paths::write_active_account_id(&config_dir, &account.account_id)
                {
                    eprintln!("[cadre] the active account could not be recorded ({err})");
                }
            }
            println!("{}", account.account_id);
            0
        }
    }
}

/// Fill in `accountId` and reject a payload missing anything that makes an account an account.
///
/// The id is **derived here, never trusted from the caller**: it is a file name, and
/// [`cadred::paths::account_id_for`] is the one place allowed to mint one. A caller that sent its own
/// could write outside the identity it claims, or collide with another account's file.
fn normalise_upsert(mut account: cadred::paths::Account) -> Option<cadred::paths::Account> {
    if account.relay_url.is_empty()
        || account.user_id.is_empty()
        || account.public_key.is_empty()
        || account.secret_key.is_empty()
    {
        return None;
    }
    account.account_id = cadred::paths::account_id_for(&account.relay_url, &account.user_id);
    Some(account)
}

/// The human-readable listing. Separated from the reading so the format is assertable without a home
/// directory — `default_config_dir` reads a process-wide variable, and a test that set it would race
/// every other test in the binary.
///
/// Secrets are **not** printed. The whole point of the store is that they stay in it.
#[must_use]
fn account_lines(accounts: &[cadred::paths::Account]) -> Vec<String> {
    accounts
        .iter()
        .map(|account| {
            format!(
                "{}  {}  {}  {}{}",
                account.account_id,
                account.relay_url,
                account.user_id,
                account.display_name,
                if account.signed_out { "  (signed out)" } else { "" }
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadred::paths::Account;

    fn account(user: &str) -> Account {
        Account {
            relay_url: "https://relay.test".to_string(),
            user_id: user.to_string(),
            public_key: format!("pk-{user}"),
            secret_key: format!("sk-{user}"),
            display_name: format!("name-{user}"),
            ..Default::default()
        }
    }

    #[test]
    fn an_upsert_derives_the_account_id_and_ignores_one_the_caller_sent() {
        let mut sent = account("dee");
        sent.account_id = "../../evil".to_string();
        let normalised = normalise_upsert(sent).expect("valid");
        assert_eq!(
            normalised.account_id,
            cadred::paths::account_id_for("https://relay.test", "dee"),
            "the id is a file name, so it is minted here rather than taken from the caller"
        );
    }

    #[test]
    fn an_upsert_missing_anything_load_bearing_is_refused() {
        for mutate in [
            (|a: &mut Account| a.relay_url.clear()) as fn(&mut Account),
            |a: &mut Account| a.user_id.clear(),
            |a: &mut Account| a.public_key.clear(),
            |a: &mut Account| a.secret_key.clear(),
        ] {
            let mut sent = account("dee");
            mutate(&mut sent);
            assert!(normalise_upsert(sent).is_none());
        }
    }

    #[test]
    fn an_upsert_keeps_the_fields_the_gui_owns() {
        let mut sent = account("dee");
        sent.usk = Some("usk-value".to_string());
        sent.recovery_secret_key = Some("rsk".to_string());
        sent.device_id = Some("dev-1".to_string());
        sent.relay_only = true;
        let normalised = normalise_upsert(sent).expect("valid");
        assert_eq!(normalised.usk.as_deref(), Some("usk-value"));
        assert_eq!(normalised.recovery_secret_key.as_deref(), Some("rsk"));
        assert_eq!(normalised.device_id.as_deref(), Some("dev-1"));
        assert!(normalised.relay_only);
    }

    #[test]
    fn the_listing_never_prints_a_secret() {
        let mut held = account("dee");
        held.usk = Some("usk-value".to_string());
        held.refresh_token = Some("refresh-value".to_string());
        let text = account_lines(&[held]).join("\n");
        assert!(text.contains("dee"), "{text}");
        assert!(!text.contains("sk-dee"), "the secret key must not be printed: {text}");
        assert!(!text.contains("usk-value"), "nor the usk: {text}");
        assert!(!text.contains("refresh-value"), "nor the refresh token: {text}");
    }

    #[test]
    fn the_listing_marks_a_signed_out_account_rather_than_hiding_it() {
        // `--all` is the only way to see one, and when it is used the state has to be visible or the
        // line reads as a live identity.
        let mut gone = account("dee");
        gone.signed_out = true;
        assert!(account_lines(&[gone])[0].contains("(signed out)"));
    }
}
