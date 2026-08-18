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
            let account = match account_from_payload(body.trim()) {
                Ok(account) => account,
                Err(message) => {
                    eprintln!("{message}");
                    return 1;
                }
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

/// Parse an account off stdin, deriving `accountId` rather than requiring or trusting one.
///
/// # Why this goes through `Value` instead of deserialising straight into `Account`
///
/// `Account::account_id` is **not** `#[serde(default)]`, on purpose: a stored `accounts/<id>.json`
/// that had lost its id would otherwise load with an empty one and be written back to the wrong file
/// name. So a caller cannot be asked to omit the field and cannot be allowed to supply it either —
/// it is a *file name*, and [`cadred::paths::account_id_for`] is the one place allowed to mint one, or
/// a payload could name a file belonging to another identity.
///
/// Injecting the derived id into the object and deserialising then satisfies both halves without a
/// second copy of the schema in this module, which would be one more thing to keep in step with the
/// struct.
fn account_from_payload(body: &str) -> Result<cadred::paths::Account, String> {
    let mut value: serde_json::Value = serde_json::from_str(body)
        .map_err(|err| format!("error: stdin did not hold an account ({err})"))?;
    let object = value
        .as_object_mut()
        .ok_or_else(|| "error: an account is a JSON object".to_string())?;
    let text = |object: &serde_json::Map<String, serde_json::Value>, key: &str| {
        object.get(key).and_then(serde_json::Value::as_str).unwrap_or_default().to_string()
    };
    let (relay_url, user_id) = (text(object, "relayUrl"), text(object, "userId"));
    if relay_url.is_empty()
        || user_id.is_empty()
        || text(object, "publicKey").is_empty()
        || text(object, "secretKey").is_empty()
    {
        return Err(
            "error: an account needs a relayUrl, a userId, a publicKey and a secretKey".to_string()
        );
    }
    object.insert(
        "accountId".to_string(),
        serde_json::Value::String(cadred::paths::account_id_for(&relay_url, &user_id)),
    );
    serde_json::from_value(value)
        .map_err(|err| format!("error: stdin did not hold an account ({err})"))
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

    /// The payload the GUI actually sends: no `accountId`, because it is not the GUI's to choose.
    ///
    /// Every test here goes through the **JSON boundary** rather than constructing an `Account` in
    /// Rust. That distinction is not stylistic: the first version of this module deserialised straight
    /// into `Account`, whose `account_id` is not defaulted, so a real `accounts upsert` failed with
    /// `missing field accountId` while unit tests that built the struct directly all passed.
    fn payload(extra: &str) -> String {
        format!(
            r#"{{"relayUrl":"https://relay.test","userId":"dee","publicKey":"pk","secretKey":"sk","displayName":"Dee"{extra}}}"#
        )
    }

    #[test]
    fn a_payload_without_an_account_id_is_what_upsert_expects() {
        let parsed = account_from_payload(&payload("")).expect("the GUI sends no accountId");
        assert_eq!(parsed.account_id, cadred::paths::account_id_for("https://relay.test", "dee"));
        assert_eq!(parsed.user_id, "dee");
    }

    #[test]
    fn an_account_id_the_caller_sent_is_overwritten_not_honoured() {
        let parsed = account_from_payload(&payload(r#","accountId":"../../evil""#)).expect("valid");
        assert_eq!(
            parsed.account_id,
            cadred::paths::account_id_for("https://relay.test", "dee"),
            "the id is a file name, so it is minted here rather than taken from the caller"
        );
    }

    #[test]
    fn an_upsert_missing_anything_load_bearing_is_refused() {
        for key in ["relayUrl", "userId", "publicKey", "secretKey"] {
            let body = payload("").replace(&format!(r#""{key}":"#), r#""ignored":"#);
            let err = account_from_payload(&body).expect_err("must refuse");
            assert!(err.contains("an account needs"), "{key}: {err}");
        }
    }

    #[test]
    fn an_upsert_keeps_the_fields_the_gui_owns() {
        let parsed = account_from_payload(&payload(
            r#","usk":"usk-value","recoverySecretKey":"rsk","deviceId":"dev-1","relayOnly":true"#,
        ))
        .expect("valid");
        assert_eq!(parsed.usk.as_deref(), Some("usk-value"));
        assert_eq!(parsed.recovery_secret_key.as_deref(), Some("rsk"));
        assert_eq!(parsed.device_id.as_deref(), Some("dev-1"));
        assert!(parsed.relay_only);
    }

    #[test]
    fn a_payload_that_is_not_an_object_is_refused() {
        assert!(account_from_payload("[]").is_err());
        assert!(account_from_payload("\"nope\"").is_err());
        assert!(account_from_payload("not json").is_err());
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
