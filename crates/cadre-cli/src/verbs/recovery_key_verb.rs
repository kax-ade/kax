//! `cadre accounts export-recovery-key --out <file>` — the account root, as a file the user keeps.
//!
//! # Why this exists (#649, #755)
//!
//! The account root (`usk`, which *is* the recovery secret key — `buildProvisioning` assigns one
//! from the other) is the only thing that can certify a new device or open an archive once every
//! device is gone. Until this verb the only formal copy off the machine was the recovery **code**,
//! which opens a wrap the *relay* holds; the informal copies were whatever the user's backups and
//! `accounts.bak-*` directories happened to contain. #649 names an exported key file as "the
//! cheapest large win" and says removing those informal copies must land *with* it, not before —
//! so this is the replacement that makes pruning `accounts.bak-*` safe.
//!
//! # What the file is, and what it deliberately is not
//!
//! Plain text, one key per labelled line, with the warning at the top: it is meant to be dropped
//! into a password manager and read by a human under stress, possibly years later. The desktop
//! app's recovery prompt accepts the whole file or the key line alone
//! (`packages/client/src/relay/recovery-key-file.ts` is the parser, and it is pinned to
//! [`format_recovery_key_file`]'s labels).
//!
//! It is **not** the recovery-code kit. That file holds only the code, by design (rotation design
//! §4); this one holds the key the code opens, which is why it is a separate, separately-warned
//! export rather than a line added to the kit.
//!
//! # The key never leaves this process except into the file
//!
//! Nothing here talks to a relay. The desktop app reaches this verb through the sidecar with a path
//! the user picked in a native save dialog, so the key does not cross the webview either. The file
//! is created `0o600` on Unix — and an existing file being overwritten with `--force` is tightened
//! *before* the key is written into it. On Windows it inherits the ACL of the folder the user chose,
//! which is the same trade the recovery-code kit makes.

use std::io::Write as _;
use std::path::Path;

use cadred::paths::Account;

/// The labels the desktop parser looks for. Changing one is a format change: an older file must
/// keep parsing, so add a new label rather than renaming these.
pub const KEY_LABEL: &str = "Recovery key:";
pub const PUBLIC_KEY_LABEL: &str = "Recovery public key:";

/// The key this verb is about to write, and whether it was checked against the account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoveryKey {
    pub secret_key: String,
    pub public_key: String,
    /// `false` when the account records no recovery public key, so the key could only be checked
    /// for internal consistency (its two halves agree), not against the account it belongs to.
    pub checked_against_account: bool,
}

/// `cadre accounts export-recovery-key`.
///
/// Exit codes: `0` written, `1` refused or failed — with the reason on stderr.
pub fn run_export(out: &Path, relay_url: Option<&str>, user_id: Option<&str>, force: bool) -> u8 {
    let config_dir = cadred::paths::default_config_dir();
    match export_to(&config_dir, out, relay_url, user_id, force, chrono::Utc::now()) {
        Ok(exported) => {
            println!("{}", out.display());
            if !exported.key.checked_against_account {
                eprintln!(
                    "warning: this machine has no recorded recovery public key for {}, so the key \
                     could not be checked against the account. It was exported as stored.",
                    exported.account.display_name
                );
            }
            if let Some(warning) = exported.permission_warning {
                eprintln!("warning: {warning}");
            }
            eprintln!(
                "This file IS your account. Store it in a password manager, then delete every other \
                 copy, this one included."
            );
            0
        }
        Err(message) => {
            eprintln!("{message}");
            1
        }
    }
}

/// What [`export_to`] wrote.
#[derive(Debug)]
pub struct Exported {
    pub account: Account,
    pub key: RecoveryKey,
    /// Set when the file was written but its mode could not be tightened (a filesystem with no
    /// Unix modes). Not fatal: the key is on disk either way, and saying so beats hiding it.
    pub permission_warning: Option<String>,
}

/// The whole verb against an explicit config dir, so tests need not set the process-wide
/// `CADRE_CONFIG_DIR` and race each other.
///
/// # Errors
///
/// A sentence for the operator: no account, no key held here, the wrong key held here, or a file
/// that could not be written.
pub fn export_to(
    config_dir: &Path,
    out: &Path,
    relay_url: Option<&str>,
    user_id: Option<&str>,
    force: bool,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<Exported, String> {
    let account = select_account(config_dir, relay_url, user_id)?;
    let key = recovery_key_of(&account)?;
    let contents = format_recovery_key_file(&account, &key, now);
    let permission_warning = write_private_file(out, contents.as_bytes(), force)?;
    Ok(Exported { account, key, permission_warning })
}

/// Which account to export.
///
/// With `--user`, every account on disk is a candidate — **signed-out ones included**, because
/// `cadre logout` deliberately keeps the root (#203 §F) and a signed-out account's root is exactly
/// what someone about to wipe the machine wants a copy of. Without it, the same resolution every
/// other account-aware verb uses: the relay override, then the active account.
fn select_account(
    config_dir: &Path,
    relay_url: Option<&str>,
    user_id: Option<&str>,
) -> Result<Account, String> {
    let Some(user_id) = user_id else {
        return cadred::paths::resolve_account(config_dir, relay_url).map_err(|err| format!("error: {err}"));
    };
    let _ = cadred::paths::migrate_user_config(config_dir);
    let matched: Vec<Account> = cadred::paths::read_accounts(config_dir)
        .into_iter()
        .filter(|a| a.user_id == user_id)
        .filter(|a| relay_url.is_none_or(|relay| cadred::paths::same_relay_url(&a.relay_url, relay)))
        .collect();
    match matched.as_slice() {
        [only] => Ok(only.clone()),
        [] => Err(match relay_url {
            Some(relay) => format!("error: this machine holds no account for {user_id} on {relay}"),
            None => format!("error: this machine holds no account for {user_id}"),
        }),
        several => Err(format!(
            "error: {user_id} has an account on more than one relay ({}); name one with --relay",
            several.iter().map(|a| a.relay_url.as_str()).collect::<Vec<_>>().join(", ")
        )),
    }
}

/// The account's root as held on this machine, checked before it is written anywhere.
///
/// `usk` and `recoverySecretKey` are the same key in every record this product writes, and the
/// client reads `usk ?? recoverySecretKey`; both are tried, in that order, so a record where only
/// one survived still exports. When the account records its recovery public key, the key must
/// match it: exporting a stale root would hand the user a file that recovers nothing, and they
/// would find out only on the day they needed it.
///
/// # Errors
///
/// No key held here, or none that matches the account.
pub fn recovery_key_of(account: &Account) -> Result<RecoveryKey, String> {
    let candidates: Vec<&str> = [account.usk.as_deref(), account.recovery_secret_key.as_deref()]
        .into_iter()
        .flatten()
        .filter(|key| !key.is_empty())
        .collect();
    if candidates.is_empty() {
        return Err(format!(
            "error: this machine holds no recovery key for {} on {}. It probably skipped recovery at \
             sign-in; export from a device that holds the key, or recover this one first.",
            account.display_name, account.relay_url
        ));
    }
    if let Some(public_key) = account.recovery_public_key.as_deref().filter(|key| !key.is_empty()) {
        return candidates
            .into_iter()
            .find(|key| cadre_crypto::signing_key_matches_public_key(key, public_key))
            .map(|key| RecoveryKey {
                secret_key: key.to_string(),
                public_key: public_key.to_string(),
                checked_against_account: true,
            })
            .ok_or_else(|| {
                format!(
                    "error: the recovery key stored here for {} on {} is not the one this account \
                     uses, so it was not exported -- the file would recover nothing. Sign in again, \
                     or export from a device that holds the right key.",
                    account.display_name, account.relay_url
                )
            });
    }
    // No recorded public key to check against. The key's own trailing half is its public key; it
    // is still refused if the two halves disagree, which is a corrupt key rather than a stale one.
    let key = candidates[0];
    let public_key = cadre_crypto::b64_decode(key)
        .ok()
        .filter(|bytes| bytes.len() == 64)
        .map(|bytes| cadre_crypto::b64_encode(&bytes[32..]))
        .filter(|public_key| cadre_crypto::signing_key_matches_public_key(key, public_key))
        .ok_or_else(|| {
            format!(
                "error: the recovery key stored here for {} on {} is not a valid key, so it was not \
                 exported.",
                account.display_name, account.relay_url
            )
        })?;
    Ok(RecoveryKey { secret_key: key.to_string(), public_key, checked_against_account: false })
}

/// Collapse a value into one line before it is interpolated, for `formatRecoveryKit`'s reason: a
/// display name comes from the relay, and one containing `\nRecovery key: …` must not forge a
/// second key line in a file whose whole job is to be read literally.
fn one_line(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The file's text. Pure and clock-free, so the exact output is pinned by a test.
#[must_use]
pub fn format_recovery_key_file(
    account: &Account,
    key: &RecoveryKey,
    now: chrono::DateTime<chrono::Utc>,
) -> String {
    let checked = if key.checked_against_account {
        ""
    } else {
        "\n  (This device had no record of the account's public key, so this key was not\n  \
         checked against it before export.)\n"
    };
    [
        "CADRE account recovery key".to_string(),
        "==========================".to_string(),
        String::new(),
        "THIS FILE IS YOUR ACCOUNT.".to_string(),
        "  Anyone who has it can sign in as you on a new device, approve new devices,".to_string(),
        "  and read your archived sessions. It never expires, and generating a new".to_string(),
        "  recovery code does not revoke it. Store it in a password manager, then".to_string(),
        "  delete every other copy, this file included.".to_string(),
        String::new(),
        format!("Relay:                {}", one_line(&account.relay_url)),
        format!("Account:              {}", one_line(&account.display_name)),
        format!("User id:              {}", one_line(&account.user_id)),
        format!("Exported:             {}", now.format("%Y-%m-%d %H:%M UTC")),
        String::new(),
        format!("{PUBLIC_KEY_LABEL}  {}", key.public_key),
        format!("{KEY_LABEL}         {}", key.secret_key),
        checked.to_string(),
        "How to use it".to_string(),
        "  Sign in to this relay on a new device. When it asks for your recovery code,".to_string(),
        "  choose \"Use a recovery key instead\" and paste this whole file, or only the".to_string(),
        "  Recovery key line.".to_string(),
        String::new(),
    ]
    .join("\n")
}

/// Write `contents` to `path` at `0o600`, refusing to overwrite unless `force`.
///
/// The mode is set on open for a new file, and on the handle **before any byte is written** for an
/// existing one, so the key never sits in a file with looser permissions — not even between two
/// syscalls. A failure to tighten is returned as a warning rather than an error: it means a
/// filesystem with no Unix modes (FAT, SMB), where the key is on disk regardless.
///
/// # Errors
///
/// The file exists and `force` was not given, or it could not be created or written.
fn write_private_file(path: &Path, contents: &[u8], force: bool) -> Result<Option<String>, String> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true);
    if force {
        options.create(true).truncate(true);
    } else {
        options.create_new(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::AlreadyExists {
            format!("error: {} already exists; pass --force to overwrite it", path.display())
        } else {
            format!("error: could not create {} ({err})", path.display())
        }
    })?;
    #[cfg(unix)]
    let warning = {
        use std::os::unix::fs::PermissionsExt as _;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))
            .err()
            .map(|err| format!("could not restrict {} to its owner ({err})", path.display()))
    };
    #[cfg(not(unix))]
    let warning = None;
    file.write_all(contents)
        .and_then(|()| file.sync_all())
        .map_err(|err| format!("error: could not write {} ({err})", path.display()))?;
    Ok(warning)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(std::path::PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "cadre-export-key-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn account_with(root: &cadre_crypto::SigningKeyPairB64) -> Account {
        let device = cadre_crypto::generate_signing_key_pair();
        let relay_url = "https://relay.test".to_string();
        let user_id = "u-dee".to_string();
        Account {
            account_id: cadred::paths::account_id_for(&relay_url, &user_id),
            relay_url,
            user_id,
            public_key: device.public_key,
            secret_key: device.secret_key,
            display_name: "Dee".to_string(),
            device_id: Some("dev-1".to_string()),
            usk: Some(root.secret_key.clone()),
            recovery_public_key: Some(root.public_key.clone()),
            recovery_secret_key: Some(root.secret_key.clone()),
            refresh_token: None,
            relay_only: false,
            signed_out: false,
        }
    }

    fn noon() -> chrono::DateTime<chrono::Utc> {
        chrono::DateTime::parse_from_rfc3339("2026-09-25T12:00:00Z").unwrap().into()
    }

    #[test]
    fn the_file_carries_the_key_the_account_records_under_the_pinned_labels() {
        let root = cadre_crypto::signing_key_pair_from_seed(&[9u8; 32]);
        let account = account_with(&root);
        let key = recovery_key_of(&account).expect("a matching key exports");
        assert!(key.checked_against_account);
        let text = format_recovery_key_file(&account, &key, noon());

        assert!(text.starts_with("CADRE account recovery key\n"), "{text}");
        assert!(text.contains("THIS FILE IS YOUR ACCOUNT."), "{text}");
        assert!(text.contains("Exported:             2026-09-25 12:00 UTC"), "{text}");
        let line = |label: &str| {
            text.lines()
                .find_map(|line| line.strip_prefix(label))
                .map(str::trim)
                .unwrap_or_else(|| panic!("no {label} line in {text}"))
                .to_string()
        };
        assert_eq!(line(KEY_LABEL), root.secret_key);
        assert_eq!(line(PUBLIC_KEY_LABEL), root.public_key);
        // Exactly one key line, and the device's own secret key is not in the file.
        assert_eq!(text.lines().filter(|l| l.starts_with(KEY_LABEL)).count(), 1);
        assert!(!text.contains(&account.secret_key), "the device key must not be exported");
    }

    #[test]
    fn a_display_name_cannot_forge_a_second_key_line() {
        let root = cadre_crypto::signing_key_pair_from_seed(&[9u8; 32]);
        let mut account = account_with(&root);
        account.display_name = "Dee\nRecovery key: forged".to_string();
        let key = recovery_key_of(&account).unwrap();
        let text = format_recovery_key_file(&account, &key, noon());
        assert_eq!(text.lines().filter(|l| l.starts_with(KEY_LABEL)).count(), 1, "{text}");
    }

    #[test]
    fn a_stale_root_is_refused_rather_than_exported() {
        let root = cadre_crypto::signing_key_pair_from_seed(&[9u8; 32]);
        let stale = cadre_crypto::signing_key_pair_from_seed(&[8u8; 32]);
        let mut account = account_with(&root);
        account.usk = Some(stale.secret_key.clone());
        account.recovery_secret_key = Some(stale.secret_key);
        let err = recovery_key_of(&account).expect_err("a key that is not the account's must not export");
        assert!(err.contains("not the one this account uses"), "{err}");
    }

    #[test]
    fn the_matching_copy_wins_when_usk_and_recovery_secret_key_disagree() {
        let root = cadre_crypto::signing_key_pair_from_seed(&[9u8; 32]);
        let stale = cadre_crypto::signing_key_pair_from_seed(&[8u8; 32]);
        let mut account = account_with(&root);
        account.usk = Some(stale.secret_key);
        assert_eq!(recovery_key_of(&account).unwrap().secret_key, root.secret_key);
    }

    #[test]
    fn no_key_held_here_is_refused_with_a_reason() {
        let root = cadre_crypto::signing_key_pair_from_seed(&[9u8; 32]);
        let mut account = account_with(&root);
        account.usk = None;
        account.recovery_secret_key = None;
        let err = recovery_key_of(&account).unwrap_err();
        assert!(err.contains("holds no recovery key"), "{err}");
    }

    #[test]
    fn with_no_recorded_public_key_the_key_exports_unchecked_and_says_so() {
        let root = cadre_crypto::signing_key_pair_from_seed(&[9u8; 32]);
        let mut account = account_with(&root);
        account.recovery_public_key = None;
        let key = recovery_key_of(&account).unwrap();
        assert!(!key.checked_against_account);
        assert_eq!(key.public_key, root.public_key, "derived from the key's own trailing half");
        let text = format_recovery_key_file(&account, &key, noon());
        assert!(text.contains("was not\n  checked against it"), "{text}");
    }

    #[test]
    fn export_writes_the_file_owner_only_and_refuses_to_overwrite_without_force() {
        let config = TempDir::new("config");
        let out_dir = TempDir::new("out");
        let root = cadre_crypto::signing_key_pair_from_seed(&[9u8; 32]);
        let account = account_with(&root);
        cadred::paths::append_account(&config.0, &account).unwrap();
        let out = out_dir.0.join("key.txt");

        let exported = export_to(&config.0, &out, None, Some("u-dee"), false, noon()).expect("exports");
        assert_eq!(exported.key.secret_key, root.secret_key);
        let text = std::fs::read_to_string(&out).unwrap();
        assert!(text.contains(&root.secret_key));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(std::fs::metadata(&out).unwrap().permissions().mode() & 0o777, 0o600);
        }

        let err = export_to(&config.0, &out, None, Some("u-dee"), false, noon()).unwrap_err();
        assert!(err.contains("already exists"), "{err}");
        assert_eq!(std::fs::read_to_string(&out).unwrap(), text, "a refusal must not touch the file");
    }

    #[cfg(unix)]
    #[test]
    fn force_tightens_an_existing_loose_file_before_writing_the_key_into_it() {
        use std::os::unix::fs::PermissionsExt as _;
        let config = TempDir::new("config");
        let out_dir = TempDir::new("out");
        let root = cadre_crypto::signing_key_pair_from_seed(&[9u8; 32]);
        cadred::paths::append_account(&config.0, &account_with(&root)).unwrap();
        let out = out_dir.0.join("key.txt");
        std::fs::write(&out, "an older, much longer file that must be fully replaced\n".repeat(20)).unwrap();
        std::fs::set_permissions(&out, std::fs::Permissions::from_mode(0o644)).unwrap();

        export_to(&config.0, &out, None, Some("u-dee"), true, noon()).expect("--force overwrites");
        assert_eq!(std::fs::metadata(&out).unwrap().permissions().mode() & 0o777, 0o600);
        let text = std::fs::read_to_string(&out).unwrap();
        assert!(text.starts_with("CADRE account recovery key"), "{text}");
        assert!(!text.contains("older"), "truncated, not overlaid: {text}");
    }

    #[test]
    fn a_signed_out_account_still_exports_when_named() {
        let config = TempDir::new("config");
        let out_dir = TempDir::new("out");
        let root = cadre_crypto::signing_key_pair_from_seed(&[9u8; 32]);
        let mut account = account_with(&root);
        account.signed_out = true;
        cadred::paths::append_account(&config.0, &account).unwrap();
        let out = out_dir.0.join("key.txt");
        export_to(&config.0, &out, Some("https://relay.test"), Some("u-dee"), false, noon())
            .expect("logout keeps the root, so export must reach it");
        let err = export_to(&config.0, &out_dir.0.join("other.txt"), None, Some("u-nobody"), false, noon())
            .unwrap_err();
        assert!(err.contains("no account for u-nobody"), "{err}");
    }
}
