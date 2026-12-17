//! Shared, owner-only recovery export format and atomic writer for CLI and desktop.
use crate::paths::Account;
use std::io::Write as _;
use std::path::Path;
use zeroize::Zeroize;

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

impl Drop for RecoveryKey {
    fn drop(&mut self) {
        self.secret_key.zeroize();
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
            .find(|key| kax_crypto::signing_key_matches_public_key(key, public_key))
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
            kax_crypto::b64_decode(key)
                .ok()
                .filter(|bytes| bytes.len() == 64)
                .map(|bytes| kax_crypto::b64_encode(&bytes[32..]))
                .filter(|public_key| kax_crypto::signing_key_matches_public_key(key, public_key))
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
    let mut lines = [
        "KAX account recovery key".to_string(),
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
    ];
    let contents = lines.join("\n");
    for line in &mut lines {
        line.zeroize();
    }
    contents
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
pub fn write_private_file(path: &Path, contents: &[u8], force: bool) -> Result<(), String> {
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
