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
//! is created `0o600` on Unix and never written *through* an existing path: `--force` writes a fresh
//! temp file and renames it over the target (see [`write_private_file`]). On Windows it inherits the
//! ACL of the folder the user chose, which is the same trade the recovery-code kit makes.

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
    /// `true` when the key matches the recovery public key **this machine's record** of the account
    /// holds. That is a local check, not the relay's answer: the CLI talks to no relay. `false` when
    /// the record holds no public key, so only the key's internal consistency could be checked.
    pub checked_against_account: bool,
}

/// `cadre accounts export-recovery-key`.
///
/// Exit codes: `0` written, `1` refused or failed — with the reason on stderr.
pub fn run_export(out: &Path, relay_url: Option<&str>, user_id: Option<&str>, force: bool) -> u8 {
    let config_dir = cadred::paths::default_config_dir();
    match export_to(
        &config_dir,
        out,
        relay_url,
        user_id,
        force,
        time::UtcDateTime::now(),
    ) {
        Ok(exported) => {
            println!("{}", out.display());
            if !exported.key.checked_against_account {
                eprintln!(
                    "warning: this machine has no recorded recovery public key for {}, so the key \
                     could not be checked against the account. It was exported as stored.",
                    exported.account.display_name
                );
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

/// Summary returned by `POST /auth/recovery/reset` (#996 §4).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountResetOutcome {
    pub recovery_code: String,
    pub recovery_public_key: String,
    pub revoked_devices: u64,
    pub deregistered_machines: u64,
    pub tombstoned_archives: u64,
}

/// `cadre accounts reset` / `cadre account reset` — rung 4 account reset (#996 §4).
pub fn run_reset(
    relay_url: Option<&str>,
    user_id: Option<&str>,
    confirm_reset: bool,
    keep_this_device: bool,
) -> u8 {
    if !confirm_reset {
        eprintln!(
            "error: resetting your recovery identity cannot recover lost encrypted archives; it \
             revokes all other devices, de-registers enrolled machines, and tombstones existing \
             archives as 'encrypted with a key that no longer exists'. Pass --confirm-reset to \
             proceed (see docs/runbooks/account-recovery.md)."
        );
        return 1;
    }
    let config_dir = cadred::paths::default_config_dir();
    let http = cadred::http::DaemonHttpTransport::new();
    let rt = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("error: could not start runtime ({err})");
            return 1;
        }
    };
    match rt.block_on(reset_account_with_http(
        &config_dir,
        relay_url,
        user_id,
        keep_this_device,
        &http,
    )) {
        Ok(outcome) => {
            println!("Recovery identity reset.");
            println!("New recovery code: {}", outcome.recovery_code);
            println!("New recovery public key: {}", outcome.recovery_public_key);
            println!(
                "Revoked {} other device(s), de-registered {} machine(s), tombstoned {} archive(s).",
                outcome.revoked_devices,
                outcome.deregistered_machines,
                outcome.tombstoned_archives
            );
            0
        }
        Err(message) => {
            eprintln!("error: {message}");
            1
        }
    }
}

/// Testable core of `cadre account reset` (#996 §4).
///
/// # Errors
///
/// Returns a human-readable error if no account matches, relay authentication or
/// `POST /auth/recovery/reset` fails, or the updated local account record cannot be persisted.
pub async fn reset_account_with_http(
    config_dir: &Path,
    relay_url: Option<&str>,
    user_id: Option<&str>,
    keep_this_device: bool,
    http: &dyn cadre_archive::HttpTransport,
) -> Result<AccountResetOutcome, String> {
    let mut account = select_account(config_dir, relay_url, user_id)?;
    let base = account.relay_url.trim_end_matches('/');

    // 1. Authenticate this device against the relay.
    let challenge = http
        .send(cadre_archive::HttpRequest {
            method: "POST",
            url: format!("{base}/auth/challenge"),
            headers: vec![("content-type".into(), "application/json".into())],
            body: Some(
                serde_json::to_vec(&serde_json::json!({ "publicKey": account.public_key }))
                    .map_err(|e| format!("encoding challenge request: {e}"))?,
            ),
        })
        .await
        .map_err(|e| format!("relay challenge request failed: {e}"))?;
    if challenge.status < 200 || challenge.status >= 300 {
        return Err(format!("relay challenge failed ({})", challenge.status));
    }
    let challenge_json: serde_json::Value = serde_json::from_slice(&challenge.body)
        .map_err(|e| format!("parsing challenge response: {e}"))?;
    let challenge_id = challenge_json["challengeId"]
        .as_str()
        .ok_or_else(|| "relay challenge missing challengeId".to_string())?;
    let nonce = challenge_json["nonce"]
        .as_str()
        .ok_or_else(|| "relay challenge missing nonce".to_string())?;
    if !cadre_crypto::is_challenge_nonce(nonce) {
        return Err("relay issued a malformed challenge nonce".to_string());
    }
    let signature = cadre_crypto::sign_detached(nonce, &account.secret_key)
        .map_err(|e| format!("signing relay challenge: {e}"))?;
    let verify = http
        .send(cadre_archive::HttpRequest {
            method: "POST",
            url: format!("{base}/auth/verify"),
            headers: vec![("content-type".into(), "application/json".into())],
            body: Some(
                serde_json::to_vec(&serde_json::json!({
                    "challengeId": challenge_id,
                    "signature": signature,
                }))
                .map_err(|e| format!("encoding verify request: {e}"))?,
            ),
        })
        .await
        .map_err(|e| format!("relay verify request failed: {e}"))?;
    if verify.status < 200 || verify.status >= 300 {
        return Err(format!("relay auth failed ({})", verify.status));
    }
    let verify_json: serde_json::Value = serde_json::from_slice(&verify.body)
        .map_err(|e| format!("parsing verify response: {e}"))?;
    let token = verify_json["token"]
        .as_str()
        .ok_or_else(|| "relay verify missing token".to_string())?;

    // 2. Mint a fresh root keypair + recovery code + argon2id wrap (and optional device wrap).
    let new_root = cadre_crypto::generate_signing_key_pair();
    let recovery_code = cadre_crypto::generate_recovery_code();
    let wrap = cadre_crypto::seal_with_recovery_code(&new_root.secret_key, &recovery_code)
        .map_err(|e| format!("sealing new recovery key: {e}"))?;
    let recovery_code_wrap =
        serde_json::to_string(&wrap).map_err(|e| format!("serializing recovery code wrap: {e}"))?;

    let mut device_wraps = Vec::new();
    let keep_device_id = if keep_this_device {
        account.device_id.clone()
    } else {
        None
    };
    if let Some(dev_id) = keep_device_id.as_deref() {
        let sender_kp = cadre_crypto::generate_signing_key_pair();
        let sender_curve_pk = cadre_crypto::convert_public_key(&sender_kp.public_key)
            .ok_or_else(|| "converting ephemeral sender public key".to_string())?;
        let sender_curve_sk = cadre_crypto::convert_secret_key(&sender_kp.secret_key)
            .map_err(|e| format!("converting ephemeral sender secret key: {e}"))?;
        let recipient_pub = cadre_crypto::convert_public_key(&account.public_key)
            .ok_or_else(|| "converting device public key".to_string())?;
        let sealed = cadre_crypto::box_seal(&new_root.secret_key, &recipient_pub, &sender_curve_sk)
            .map_err(|e| format!("wrapping new root to current device: {e}"))?;
        device_wraps.push(serde_json::json!({
            "deviceId": dev_id,
            "boxed": sealed.ciphertext,
            "nonce": sealed.nonce,
            "senderPublicKey": sender_curve_pk,
        }));
    }

    let mut payload = serde_json::json!({
        "recoveryPublicKey": new_root.public_key,
        "recoveryCodeWrap": recovery_code_wrap,
        "confirmReset": true,
        "deviceWraps": device_wraps,
    });
    if let Some(dev_id) = keep_device_id.as_deref() {
        payload["keepCurrentDeviceId"] = serde_json::json!(dev_id);
    }

    // 3. Submit rung-4 account reset to the relay.
    let reset_res = http
        .send(cadre_archive::HttpRequest {
            method: "POST",
            url: format!("{base}/auth/recovery/reset"),
            headers: vec![
                ("content-type".into(), "application/json".into()),
                ("authorization".into(), format!("Bearer {token}")),
            ],
            body: Some(
                serde_json::to_vec(&payload).map_err(|e| format!("encoding reset request: {e}"))?,
            ),
        })
        .await
        .map_err(|e| format!("relay account reset request failed: {e}"))?;
    if reset_res.status < 200 || reset_res.status >= 300 {
        let detail = String::from_utf8_lossy(&reset_res.body);
        return Err(format!(
            "relay account reset failed ({}): {}",
            reset_res.status,
            detail.trim()
        ));
    }
    let res_json: serde_json::Value = serde_json::from_slice(&reset_res.body)
        .map_err(|e| format!("parsing account reset response: {e}"))?;

    // 4. Persist the new recovery root locally.
    account.usk = Some(new_root.secret_key.clone());
    account.recovery_secret_key = Some(new_root.secret_key);
    account.recovery_public_key = Some(new_root.public_key.clone());
    if !keep_this_device {
        account.signed_out = true;
        account.refresh_token = None;
    }
    cadred::paths::append_account(config_dir, &account)
        .map_err(|e| format!("persisting reset account locally: {e}"))?;

    Ok(AccountResetOutcome {
        recovery_code,
        recovery_public_key: new_root.public_key,
        revoked_devices: res_json["revokedDevices"].as_u64().unwrap_or(0),
        deregistered_machines: res_json["deregisteredMachines"].as_u64().unwrap_or(0),
        tombstoned_archives: res_json["tombstonedArchives"].as_u64().unwrap_or(0),
    })
}

/// What [`export_to`] wrote.
#[derive(Debug)]
pub struct Exported {
    pub account: Account,
    pub key: RecoveryKey,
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
    now: time::UtcDateTime,
) -> Result<Exported, String> {
    let account = select_account(config_dir, relay_url, user_id)?;
    let key = recovery_key_of(&account)?;
    let contents = format_recovery_key_file(&account, &key, now);
    write_private_file(out, contents.as_bytes(), force)?;
    Ok(Exported { account, key })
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
        return cadred::paths::resolve_account(config_dir, relay_url)
            .map_err(|err| format!("error: {err}"));
    };
    let _ = cadred::paths::migrate_user_config(config_dir);
    let matched: Vec<Account> = cadred::paths::read_accounts(config_dir)
        .into_iter()
        .filter(|a| a.user_id == user_id)
        .filter(|a| {
            relay_url.is_none_or(|relay| cadred::paths::same_relay_url(&a.relay_url, relay))
        })
        .collect();
    match matched.as_slice() {
        [only] => Ok(only.clone()),
        [] => Err(match relay_url {
            Some(relay) => format!("error: this machine holds no account for {user_id} on {relay}"),
            None => format!("error: this machine holds no account for {user_id}"),
        }),
        several => {
            Err(format!(
            "error: {user_id} has an account on more than one relay ({}); name one with --relay",
            several.iter().map(|a| a.relay_url.as_str()).collect::<Vec<_>>().join(", ")
        ))
        }
    }
}

/// The account's root as held on this machine, checked before it is written anywhere.
///
/// `usk` and `recoverySecretKey` are the same key in every record this product writes, and the
/// client reads `usk ?? recoverySecretKey`; both are tried, in that order, so a record where only
/// one survived still exports. When the account's record holds its recovery public key, the key
/// must match it: exporting a key that is not even this record's own root would hand the user a
/// file that recovers nothing. This is a check against the local record, not against the relay --
/// the desktop app's button is offered only after the relay's own `recoveryPublicKey` agrees.
///
/// # Errors
///
/// No key held here, or none that matches the account.
pub fn recovery_key_of(account: &Account) -> Result<RecoveryKey, String> {
    let candidates: Vec<&str> = [
        account.usk.as_deref(),
        account.recovery_secret_key.as_deref(),
    ]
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
    if let Some(public_key) = account
        .recovery_public_key
        .as_deref()
        .filter(|key| !key.is_empty())
    {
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
    // No recorded public key to check against. A key's own trailing half is its public key; one
    // whose two halves disagree is corrupt rather than stale, and the next copy is tried.
    candidates
        .into_iter()
        .find_map(|key| {
            cadre_crypto::b64_decode(key)
                .ok()
                .filter(|bytes| bytes.len() == 64)
                .map(|bytes| cadre_crypto::b64_encode(&bytes[32..]))
                .filter(|public_key| cadre_crypto::signing_key_matches_public_key(key, public_key))
                .map(|public_key| RecoveryKey {
                    secret_key: key.to_string(),
                    public_key,
                    checked_against_account: false,
                })
        })
        .ok_or_else(|| {
            format!(
                "error: the recovery key stored here for {} on {} is not a valid key, so it was not \
                 exported.",
                account.display_name, account.relay_url
            )
        })
}

/// Collapse a value into one line before it is interpolated, for `formatRecoveryKit`'s reason: a
/// display name comes from the relay, and one containing `\nRecovery key: …` must not forge a
/// second key line in a file whose whole job is to be read literally.
///
/// Collapsing newlines is not enough on its own, because the desktop parser also reads a file whose
/// line breaks a password manager turned into spaces: a name like `Dee Recovery key: <key>` would
/// then be a second key label on the same line. So the labels are neutralised too — the parser
/// refuses text with more than one, and a genuine file must have exactly one.
fn one_line(value: &str) -> String {
    let collapsed = value.split_whitespace().collect::<Vec<_>>().join(" ");
    neutralise_label(&neutralise_label(&collapsed, PUBLIC_KEY_LABEL), KEY_LABEL)
}

/// Replace every case-insensitive occurrence of `label` (which ends in `:`) with the same words
/// followed by ` -`, so it no longer reads as a label to the parser.
fn neutralise_label(value: &str, label: &str) -> String {
    let (lower, needle) = (value.to_ascii_lowercase(), label.to_ascii_lowercase());
    let mut out = String::with_capacity(value.len());
    let mut rest = 0;
    while let Some(found) = lower[rest..].find(&needle) {
        let at = rest + found;
        out.push_str(&value[rest..at]);
        out.push_str(&value[at..at + label.len() - 1]);
        out.push_str(" -");
        rest = at + label.len();
    }
    out.push_str(&value[rest..]);
    out
}

/// The file's text. Pure and clock-free, so the exact output is pinned by a test.
#[must_use]
pub fn format_recovery_key_file(
    account: &Account,
    key: &RecoveryKey,
    now: time::UtcDateTime,
) -> String {
    let exported_at = now
        .format(time::macros::format_description!(
            "[year]-[month]-[day] [hour]:[minute] UTC"
        ))
        .expect("the recovery export format uses only UTC date and time components");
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
        format!("Exported:             {exported_at}"),
        String::new(),
        format!("{PUBLIC_KEY_LABEL}  {}", key.public_key),
        format!("{KEY_LABEL}         {}", key.secret_key),
        checked.to_string(),
        "How to use it".to_string(),
        "  Sign in to this relay on a new device. When it asks for your recovery code,".to_string(),
        "  choose \"Use a recovery key instead\" and paste this whole file, or only the"
            .to_string(),
        "  Recovery key line.".to_string(),
        String::new(),
    ]
    .join("\n")
}

/// Write `contents` to `path`, owner-only, refusing to overwrite unless `force`.
///
/// **Never writes through whatever already sits at `path`.** Without `force` the file is created
/// with `O_EXCL`, which refuses an existing path outright — a symlink included, dangling or not.
/// With `force` the key goes into a fresh temp file beside the target (created `O_EXCL` and `0o600`,
/// so it is this user's own file from the first byte) and is then renamed over it. A rename replaces
/// a symlink or a hard link rather than following it, so a link planted at the chosen path cannot
/// steer the key into its target; a file owned by someone else is replaced rather than written into;
/// and a write that fails part-way leaves the previous export intact rather than truncated.
///
/// # Errors
///
/// The file exists and `force` was not given, or it could not be created, written or renamed.
fn write_private_file(path: &Path, contents: &[u8], force: bool) -> Result<(), String> {
    if !force {
        return write_new(path, contents).map_err(|err| {
            if err.kind() == std::io::ErrorKind::AlreadyExists {
                format!(
                    "error: {} already exists; pass --force to overwrite it",
                    path.display()
                )
            } else {
                format!("error: could not write {} ({err})", path.display())
            }
        });
    }
    let file_name = path
        .file_name()
        .ok_or_else(|| format!("error: {} is not a file path", path.display()))?;
    let dir = match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.to_path_buf(),
        _ => std::path::PathBuf::from("."),
    };
    // Visible, not a dotfile: if this process dies between the write and the rename, the partial
    // file is a full copy of the key, and the user was told to delete every copy -- one that `ls`
    // and Finder hide would be the copy nobody deletes. Eight hex digits keep the name short enough
    // that a long target name does not fail only under `--force`.
    let temp = dir.join(format!(
        "{}.partial-{}",
        file_name.to_string_lossy(),
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    // `write_new` removes its own file when the write fails, and a `create_new` that failed created
    // nothing -- the name then belongs to someone else and must not be deleted here. Only a failed
    // rename leaves this call's temp file behind.
    write_new(&temp, contents)
        .map_err(|err| format!("error: could not write {} ({err})", path.display()))?;
    std::fs::rename(&temp, path).map_err(|err| {
        let _ = std::fs::remove_file(&temp);
        format!("error: could not write {} ({err})", path.display())
    })?;
    // Best effort: make the rename itself durable, so a power cut does not bring back the file this
    // replaced. Directories cannot be opened for sync on Windows, where the rename is already
    // journalled.
    #[cfg(unix)]
    if let Ok(parent) = std::fs::File::open(&dir) {
        let _ = parent.sync_all();
    }
    Ok(())
}

/// Create `path` exclusively at `0o600` and write all of `contents`, removing it again if the write
/// fails — a half-written key file is worse than none, because it looks like one.
fn write_new(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    let written = file.write_all(contents).and_then(|()| file.sync_all());
    if written.is_err() {
        drop(file);
        let _ = std::fs::remove_file(path);
    }
    written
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

    fn noon() -> time::UtcDateTime {
        time::macros::utc_datetime!(2026-09-25 12:00:59.999)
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
        assert!(
            text.contains("Exported:             2026-09-25 12:00 UTC"),
            "{text}"
        );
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
        assert!(
            !text.contains(&account.secret_key),
            "the device key must not be exported"
        );
    }

    #[test]
    fn a_display_name_cannot_forge_a_second_key_label_anywhere() {
        let root = cadre_crypto::signing_key_pair_from_seed(&[9u8; 32]);
        let forged = cadre_crypto::signing_key_pair_from_seed(&[7u8; 32]);
        let mut account = account_with(&root);
        // Mid-line as well as on its own line: the desktop parser also reads files whose newlines a
        // password manager turned into spaces, where a mid-line label is as good as a real one.
        account.display_name = format!(
            "Dee\nRECOVERY KEY: {} recovery public key: x",
            forged.secret_key
        );
        account.user_id = "u Recovery key: y".to_string();
        let key = recovery_key_of(&account).unwrap();
        let text = format_recovery_key_file(&account, &key, noon());
        let lower = text.to_ascii_lowercase();
        assert_eq!(lower.matches("recovery key:").count(), 1, "{text}");
        assert_eq!(lower.matches("recovery public key:").count(), 1, "{text}");
    }

    #[test]
    fn a_stale_root_is_refused_rather_than_exported() {
        let root = cadre_crypto::signing_key_pair_from_seed(&[9u8; 32]);
        let stale = cadre_crypto::signing_key_pair_from_seed(&[8u8; 32]);
        let mut account = account_with(&root);
        account.usk = Some(stale.secret_key.clone());
        account.recovery_secret_key = Some(stale.secret_key);
        let err =
            recovery_key_of(&account).expect_err("a key that is not the account's must not export");
        assert!(err.contains("not the one this account uses"), "{err}");
    }

    #[test]
    fn the_matching_copy_wins_when_usk_and_recovery_secret_key_disagree() {
        let root = cadre_crypto::signing_key_pair_from_seed(&[9u8; 32]);
        let stale = cadre_crypto::signing_key_pair_from_seed(&[8u8; 32]);
        let mut account = account_with(&root);
        account.usk = Some(stale.secret_key);
        assert_eq!(
            recovery_key_of(&account).unwrap().secret_key,
            root.secret_key
        );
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
        assert_eq!(
            key.public_key, root.public_key,
            "derived from the key's own trailing half"
        );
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

        let exported =
            export_to(&config.0, &out, None, Some("u-dee"), false, noon()).expect("exports");
        assert_eq!(exported.key.secret_key, root.secret_key);
        let text = std::fs::read_to_string(&out).unwrap();
        assert!(text.contains(&root.secret_key));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(
                std::fs::metadata(&out).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }

        let err = export_to(&config.0, &out, None, Some("u-dee"), false, noon()).unwrap_err();
        assert!(err.contains("already exists"), "{err}");
        assert_eq!(
            std::fs::read_to_string(&out).unwrap(),
            text,
            "a refusal must not touch the file"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_at_the_target_is_replaced_under_force_and_refused_without_it() {
        let config = TempDir::new("config");
        let out_dir = TempDir::new("out");
        let root = cadre_crypto::signing_key_pair_from_seed(&[9u8; 32]);
        cadred::paths::append_account(&config.0, &account_with(&root)).unwrap();
        let victim = out_dir.0.join("synced-notes.txt");
        std::fs::write(&victim, "the user's own notes\n").unwrap();
        let out = out_dir.0.join("key.txt");
        std::os::unix::fs::symlink(&victim, &out).unwrap();

        let err = export_to(&config.0, &out, None, Some("u-dee"), false, noon()).unwrap_err();
        assert!(err.contains("already exists"), "{err}");

        export_to(&config.0, &out, None, Some("u-dee"), true, noon())
            .expect("--force replaces the link");
        assert_eq!(
            std::fs::read_to_string(&victim).unwrap(),
            "the user's own notes\n",
            "the key was written through the link"
        );
        assert!(!std::fs::symlink_metadata(&out)
            .unwrap()
            .file_type()
            .is_symlink());
        assert!(std::fs::read_to_string(&out)
            .unwrap()
            .contains(&root.secret_key));
        let leftovers: Vec<_> = std::fs::read_dir(&out_dir.0)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains(".partial-"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "a temp file was left behind: {leftovers:?}"
        );
    }

    #[test]
    fn with_no_public_key_a_corrupt_usk_falls_through_to_a_valid_copy() {
        let root = cadre_crypto::signing_key_pair_from_seed(&[9u8; 32]);
        let mut account = account_with(&root);
        account.recovery_public_key = None;
        account.usk = Some("bm90IGEga2V5".to_string());
        assert_eq!(
            recovery_key_of(&account).unwrap().secret_key,
            root.secret_key
        );
    }

    #[cfg(unix)]
    #[test]
    fn force_replaces_an_existing_loose_file_with_an_owner_only_one() {
        use std::os::unix::fs::PermissionsExt as _;
        let config = TempDir::new("config");
        let out_dir = TempDir::new("out");
        let root = cadre_crypto::signing_key_pair_from_seed(&[9u8; 32]);
        cadred::paths::append_account(&config.0, &account_with(&root)).unwrap();
        let out = out_dir.0.join("key.txt");
        std::fs::write(
            &out,
            "an older, much longer file that must be fully replaced\n".repeat(20),
        )
        .unwrap();
        std::fs::set_permissions(&out, std::fs::Permissions::from_mode(0o644)).unwrap();

        export_to(&config.0, &out, None, Some("u-dee"), true, noon()).expect("--force overwrites");
        assert_eq!(
            std::fs::metadata(&out).unwrap().permissions().mode() & 0o777,
            0o600
        );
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
        export_to(
            &config.0,
            &out,
            Some("https://relay.test"),
            Some("u-dee"),
            false,
            noon(),
        )
        .expect("logout keeps the root, so export must reach it");
        let err = export_to(
            &config.0,
            &out_dir.0.join("other.txt"),
            None,
            Some("u-nobody"),
            false,
            noon(),
        )
        .unwrap_err();
        assert!(err.contains("no account for u-nobody"), "{err}");
    }

    #[test]
    fn reset_refuses_without_confirm_flag() {
        assert_eq!(run_reset(None, None, false, true), 1);
    }

    #[tokio::test]
    async fn reset_account_mints_new_root_posts_reset_and_persists_locally() {
        use std::sync::{Arc, Mutex};

        struct StubResetHttp {
            calls: Arc<Mutex<Vec<(String, serde_json::Value)>>>,
        }

        #[async_trait::async_trait]
        impl cadre_archive::HttpTransport for StubResetHttp {
            async fn send(
                &self,
                req: cadre_archive::HttpRequest,
            ) -> Result<cadre_archive::HttpResponse, cadre_archive::ArchiveError> {
                let body: serde_json::Value = req
                    .body
                    .as_deref()
                    .and_then(|b| serde_json::from_slice(b).ok())
                    .unwrap_or(serde_json::Value::Null);
                self.calls.lock().unwrap().push((req.url.clone(), body));
                if req.url.ends_with("/auth/challenge") {
                    return Ok(cadre_archive::HttpResponse {
                        status: 200,
                        body: serde_json::to_vec(&serde_json::json!({
                            "challengeId": "ch-reset",
                            "nonce": "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA="
                        }))
                        .unwrap(),
                    });
                }
                if req.url.ends_with("/auth/verify") {
                    return Ok(cadre_archive::HttpResponse {
                        status: 200,
                        body: serde_json::to_vec(&serde_json::json!({ "token": "tok-reset" }))
                            .unwrap(),
                    });
                }
                if req.url.ends_with("/auth/recovery/reset") {
                    return Ok(cadre_archive::HttpResponse {
                        status: 200,
                        body: serde_json::to_vec(&serde_json::json!({
                            "ok": true,
                            "revokedDevices": 2,
                            "deregisteredMachines": 1,
                            "tombstonedArchives": 3,
                        }))
                        .unwrap(),
                    });
                }
                Err(cadre_archive::ArchiveError::Http {
                    status: 404,
                    body: format!("unexpected URL: {}", req.url),
                })
            }
        }

        let config = TempDir::new("config-reset");
        let old_root = cadre_crypto::signing_key_pair_from_seed(&[9u8; 32]);
        let device_kp = cadre_crypto::signing_key_pair_from_seed(&[3u8; 32]);
        let mut account = account_with(&old_root);
        account.public_key = device_kp.public_key;
        account.secret_key = device_kp.secret_key;
        account.device_id = Some("dev-cli-1".into());
        cadred::paths::append_account(&config.0, &account).unwrap();

        let calls = Arc::new(Mutex::new(Vec::new()));
        let http = StubResetHttp {
            calls: Arc::clone(&calls),
        };
        let outcome = reset_account_with_http(
            &config.0,
            Some("https://relay.test"),
            Some("u-dee"),
            true,
            &http,
        )
        .await
        .expect("reset succeeds");

        assert_ne!(outcome.recovery_public_key, old_root.public_key);
        assert_eq!(outcome.revoked_devices, 2);
        assert_eq!(outcome.deregistered_machines, 1);
        assert_eq!(outcome.tombstoned_archives, 3);

        let recorded = calls.lock().unwrap();
        let (_, reset_body) = recorded
            .iter()
            .find(|(u, _)| u.ends_with("/auth/recovery/reset"))
            .expect("POST /auth/recovery/reset");
        assert_eq!(reset_body["confirmReset"], serde_json::json!(true));
        assert_eq!(
            reset_body["keepCurrentDeviceId"],
            serde_json::json!("dev-cli-1")
        );
        assert_eq!(reset_body["deviceWraps"].as_array().unwrap().len(), 1);
        let wrap: cadre_crypto::RecoveryCodeWrap =
            serde_json::from_str(reset_body["recoveryCodeWrap"].as_str().unwrap()).unwrap();
        let opened = cadre_crypto::open_with_recovery_code(&wrap, &outcome.recovery_code)
            .expect("recovery code opens new wrap");

        let persisted = cadred::paths::read_accounts(&config.0);
        assert_eq!(persisted.len(), 1);
        assert_eq!(
            persisted[0].recovery_public_key.as_deref(),
            Some(outcome.recovery_public_key.as_str())
        );
        assert_eq!(persisted[0].usk.as_deref(), Some(opened.as_str()));
    }
}
