//! `cadre accounts list|upsert|export-recovery-key` — the credential store, as a verb.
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
    /*
     * Migrate a legacy `user.json` first, exactly as `resolve_account` does on every other verb.
     *
     * Without this the desktop app disagreed with the CLI about a machine that had only ever signed in
     * before the multi-account store existed: `read_accounts` returns nothing for it, so `list` printed
     * `[]` and the app showed a signed-out shell, while `cadre workspaces` on the same machine happily
     * resolved the legacy identity and worked. A read-only verb that writes is documented rather than
     * avoided here for the same reason it is there -- the alternative is every call site remembering.
     */
    let _ = cadred::paths::migrate_user_config(&config_dir);
    match verb {
        AccountsVerb::ExportRecoveryKey {
            out,
            relay_url,
            user_id,
            force,
        } => crate::verbs::recovery_key_verb::run_export(
            out,
            relay_url.as_deref(),
            user_id.as_deref(),
            *force,
        ),
        AccountsVerb::Reset {
            relay_url,
            user_id,
            confirm_reset,
            revoke_this_device,
        } => crate::verbs::recovery_key_verb::run_reset(
            relay_url.as_deref(),
            user_id.as_deref(),
            *confirm_reset,
            !*revoke_this_device,
        ),
        AccountsVerb::List { json, all } => {
            let accounts = cadred::paths::read_accounts(&config_dir);
            let visible: Vec<cadred::paths::Account> = accounts
                .into_iter()
                .filter(|a| *all || a.is_signed_in())
                .collect();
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
            if let Err(err) = std::io::Read::read_to_string(&mut std::io::stdin().lock(), &mut body)
            {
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
            let held = cadred::paths::read_accounts(&config_dir)
                .into_iter()
                .find(|candidate| candidate.account_id == account.account_id);
            let account = match held {
                Some(existing) => {
                    let merged = merge_over_existing(account, existing.clone());
                    if let Err(message) = preserve_a_replaced_root(&config_dir, &existing, &merged)
                    {
                        eprintln!("{message}");
                        return 1;
                    }
                    merged
                }
                None => account,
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
        object
            .get(key)
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let (relay_url, user_id) = (text(object, "relayUrl"), text(object, "userId"));
    if relay_url.is_empty()
        || user_id.is_empty()
        || text(object, "publicKey").is_empty()
        || text(object, "secretKey").is_empty()
    {
        return Err(
            "error: an account needs a relayUrl, a userId, a publicKey and a secretKey".to_string(),
        );
    }
    object.insert(
        "accountId".to_string(),
        serde_json::Value::String(cadred::paths::account_id_for(&relay_url, &user_id)),
    );
    serde_json::from_value(value)
        .map_err(|err| format!("error: stdin did not hold an account ({err})"))
}

/// Carry forward every key the payload did not supply.
///
/// # Why an upsert may not simply replace the file
///
/// A caller that knows less than the record does must not be able to erase what it does not know.
/// `usk` and the recovery keys are *decryption* keys (see [`cadred::paths::Account::secret_key`]), and
/// the client that sends an upsert may legitimately hold none of them — a row that predates E2E
/// enrolment, say. Replacing the file wholesale in that case sets them to `null` and forfeits
/// everything sealed to them, with no error until somebody opens a transcript.
///
/// So an absent-or-null field means "unchanged", never "clear it". A field the payload *does* carry
/// wins, which is what makes a genuine re-enrolment able to rotate one.
///
/// `signedOut` is deliberately taken from the payload: an upsert is how the GUI records a sign-in, and
/// a sign-in is what reverses a sign-out. Migration must therefore not upsert an account the machine
/// already holds — that guard belongs to the caller, and lives in `resolveCredentials`.
fn merge_over_existing(
    mut next: cadred::paths::Account,
    existing: cadred::paths::Account,
) -> cadred::paths::Account {
    next.device_id = next.device_id.or(existing.device_id);
    next.usk = next.usk.or(existing.usk);
    next.recovery_public_key = next.recovery_public_key.or(existing.recovery_public_key);
    next.recovery_secret_key = next.recovery_secret_key.or(existing.recovery_secret_key);
    next.refresh_token = next.refresh_token.or(existing.refresh_token);
    next
}

/// The roots an account record holds: its `usk` and recovery secret key, where present.
fn roots_of(account: &cadred::paths::Account) -> Vec<&str> {
    [
        account.usk.as_deref(),
        account.recovery_secret_key.as_deref(),
    ]
    .into_iter()
    .flatten()
    .filter(|root| !root.is_empty())
    .collect()
}

/// Before an upsert replaces a root, keep a copy of the record that held it (#882).
///
/// # Why an upsert may not simply drop an old root
///
/// Archives sealed before a root replacement open only with the older root, and a replacement can
/// follow from what a relay reported during sign-in, including for an account that is signed out
/// and so was not offered to enrolment as one this device already holds. So when the merged record
/// no longer carries a root the stored one did, the stored file is copied, unchanged, into a new
/// `accounts.bak-<milliseconds>/` beside `accounts/`: owner-only, created exclusively. The
/// start-time prune keeps a backup whose root is held nowhere else, so the copy survives it.
///
/// **Failing to keep the copy fails the upsert.** Writing the new record anyway is exactly the loss
/// this exists to prevent.
fn preserve_a_replaced_root(
    config_dir: &std::path::Path,
    existing: &cadred::paths::Account,
    next: &cadred::paths::Account,
) -> Result<Option<std::path::PathBuf>, String> {
    let kept = roots_of(next);
    if roots_of(existing).iter().all(|root| kept.contains(root)) {
        return Ok(None);
    }
    let source = cadred::paths::account_path(config_dir, &existing.account_id);
    let failed = |err: std::io::Error| {
        format!(
            "error: this sign-in would replace the root key held in {}, and a copy of it could \
             not be kept ({err}); nothing was changed",
            source.display()
        )
    };
    let body = std::fs::read(&source).map_err(failed)?;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis());
    for bump in 0..100u128 {
        let dir = config_dir.join(format!("accounts.bak-{}", now_ms + bump));
        match create_private_dir(&dir) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(failed(err)),
        }
        write_private_new(&dir.join(format!("{}.json", existing.account_id)), &body)
            .map_err(failed)?;
        return Ok(Some(dir));
    }
    Err(failed(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "no free backup directory name",
    )))
}

fn create_private_dir(dir: &std::path::Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt as _;
        builder.mode(0o700);
    }
    #[cfg(not(unix))]
    let builder = &mut builder;
    builder.create(dir)
}

fn write_private_new(path: &std::path::Path, body: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(body)?;
    file.sync_all()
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
                if account.signed_out {
                    "  (signed out)"
                } else {
                    ""
                }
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

    /// #882: an upsert that replaces a root keeps the record that held it, in a backup the prune
    /// keeps; one that keeps the root, or adds the first, writes no backup.
    #[test]
    fn replacing_a_root_keeps_a_copy_of_the_old_record() {
        let dir = std::env::temp_dir().join(format!(
            "cadre-accounts-preserve-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mut held = account("dee");
        held.account_id = cadred::paths::account_id_for(&held.relay_url, &held.user_id);
        held.usk = Some("root-A".into());
        held.recovery_secret_key = Some("root-A".into());
        cadred::paths::append_account(&dir, &held).unwrap();

        let unchanged = merge_over_existing(held.clone(), held.clone());
        assert_eq!(preserve_a_replaced_root(&dir, &held, &unchanged), Ok(None));
        let mut no_root = held.clone();
        no_root.usk = None;
        no_root.recovery_secret_key = None;
        assert_eq!(preserve_a_replaced_root(&dir, &no_root, &held), Ok(None));

        let mut replaced = held.clone();
        replaced.usk = Some("root-B".into());
        replaced.recovery_secret_key = Some("root-B".into());
        let backup = preserve_a_replaced_root(&dir, &held, &replaced)
            .unwrap()
            .expect("a backup");
        let copy = backup.join(format!("{}.json", held.account_id));
        assert!(std::fs::read_to_string(&copy).unwrap().contains("root-A"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode =
                |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&backup), 0o700);
            assert_eq!(mode(&copy), 0o600);
        }
        // The replacement is then written, and the start-time prune does not take the copy back.
        cadred::paths::append_account(&dir, &replaced).unwrap();
        let report = cadred::account_backups::prune_old_account_backups(&dir);
        assert!(report.removed.is_empty(), "{report:?}");
        assert!(copy.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_payload_without_an_account_id_is_what_upsert_expects() {
        let parsed = account_from_payload(&payload("")).expect("the GUI sends no accountId");
        assert_eq!(
            parsed.account_id,
            cadred::paths::account_id_for("https://relay.test", "dee")
        );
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

    /// Raised by an independent review: an upsert from a client that predates E2E enrolment carries no
    /// `usk`, and replacing the file wholesale set the stored one to `null` -- forfeiting everything
    /// sealed to it, with no error until somebody opened a transcript.
    #[test]
    fn an_upsert_that_omits_a_key_keeps_the_one_already_stored() {
        let mut existing = account("dee");
        existing.usk = Some("the-real-usk".to_string());
        existing.recovery_secret_key = Some("the-real-rsk".to_string());
        existing.device_id = Some("dev-1".to_string());

        // The payload a client with no E2E material sends.
        let incoming = account_from_payload(&payload("")).expect("valid");
        assert_eq!(incoming.usk, None, "the premise: the payload carries none");

        let merged = merge_over_existing(incoming, existing);
        assert_eq!(merged.usk.as_deref(), Some("the-real-usk"));
        assert_eq!(merged.recovery_secret_key.as_deref(), Some("the-real-rsk"));
        assert_eq!(merged.device_id.as_deref(), Some("dev-1"));
    }

    /// The other half: a field the payload *does* carry wins, or a genuine rotation could not land.
    #[test]
    fn an_upsert_that_supplies_a_key_replaces_the_stored_one() {
        let mut existing = account("dee");
        existing.usk = Some("old-usk".to_string());
        let incoming = account_from_payload(&payload(r#","usk":"new-usk""#)).expect("valid");

        assert_eq!(
            merge_over_existing(incoming, existing).usk.as_deref(),
            Some("new-usk")
        );
    }

    #[test]
    fn the_listing_never_prints_a_secret() {
        let mut held = account("dee");
        held.usk = Some("usk-value".to_string());
        held.refresh_token = Some("refresh-value".to_string());
        let text = account_lines(&[held]).join("\n");
        assert!(text.contains("dee"), "{text}");
        assert!(
            !text.contains("sk-dee"),
            "the secret key must not be printed: {text}"
        );
        assert!(!text.contains("usk-value"), "nor the usk: {text}");
        assert!(
            !text.contains("refresh-value"),
            "nor the refresh token: {text}"
        );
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
