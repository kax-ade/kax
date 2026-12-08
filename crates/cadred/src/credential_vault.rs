//! OS keychain / DPAPI-backed secret custody for `~/.cadre/accounts/<id>.json` (#996 §2).
//!
//! Account files hold four sensitive fields: `secretKey`, `usk`, `recoverySecretKey`, and
//! `refreshToken`. When OS credential storage is available, those four fields are moved out of
//! the on-disk JSON into the platform vault:
//!
//! - **macOS:** Keychain via `/usr/bin/security -i` (commands fed over stdin so no secret ever
//!   appears on process `argv`).
//! - **Linux:** freedesktop Secret Service via `secret-tool` (secret fed over stdin). On headless
//!   machines without a running Secret Service daemon, `auto` mode transparently falls back to
//!   `0o600` file storage.
//! - **Windows:** Per-user DPAPI (`ProtectedData::Protect` via stdin, never on `argv`), stored as
//!   a `dpapi:<base64>` envelope in the account record so it works even headless without
//!   Credential Manager size limits.
//!
//! Hardware-backed non-exportable keys (TPM 2.0 / Secure Enclave) are documented in `DESIGN.md`
//! §10 and `docs/state-directory.md` as the next hardware custody tier above software vaults.

use std::io::Write as _;
use std::path::Path;
use std::process::Stdio;

use serde::{Deserialize, Serialize};
use sha2::Digest as _;

/// Environment variable selecting credential vault custody mode:
/// - `auto` (default): use OS vault when available; fall back to hardened `0o600` / ACL file on
///   headless hosts or temporary test directories.
/// - `keychain`: require OS vault custody; fail closed instead of writing plaintext secrets.
/// - `file`: store secrets in the hardened `0o600` / Windows ACL account JSON file only.
pub const VAULT_MODE_ENV: &str = "CADRE_CREDENTIAL_VAULT";

/// Custody marker stored in `Account.secret_custody` when secrets live in an external OS keychain.
pub const CUSTODY_KEYCHAIN: &str = "keychain";

/// Custody prefix stored in `Account.secret_custody` when secrets are encrypted inline with DPAPI.
pub const CUSTODY_DPAPI_PREFIX: &str = "dpapi:";

/// Keychain service identifier shared by the desktop app (via the `cadre` sidecar), CLI, and daemon.
pub const KEYCHAIN_SERVICE: &str = "dev.cadre.account";

/// How the account store chooses between OS vault custody and file-only custody.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VaultMode {
    /// Use the OS vault when available and fall back transparently to `0o600` / ACL file storage.
    Auto,
    /// Require OS vault custody; return an error rather than writing plaintext secrets to disk.
    Keychain,
    /// Write secrets only to the hardened `0o600` / Windows ACL JSON file.
    File,
}

impl VaultMode {
    /// Parse `CADRE_CREDENTIAL_VAULT` (case-insensitive). Unknown values fall back to `Auto`.
    #[must_use]
    pub fn from_env() -> Self {
        match std::env::var(VAULT_MODE_ENV)
            .ok()
            .map(|v| v.trim().to_ascii_lowercase())
            .as_deref()
        {
            Some("file" | "off" | "none") => Self::File,
            Some("keychain" | "vault" | "required" | "on") => Self::Keychain,
            _ => {
                if cfg!(test) {
                    Self::File
                } else {
                    Self::Auto
                }
            }
        }
    }
}

/// The four sensitive fields moved out of `accounts/<id>.json` when vault custody is active.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSecrets {
    pub secret_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usk: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_secret_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
}

impl AccountSecrets {
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.secret_key.is_empty()
            && self.usk.is_none()
            && self.recovery_secret_key.is_none()
            && self.refresh_token.is_none()
    }
}

/// Result of storing secrets in a [`SecretVault`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StoredCustody {
    /// Secrets are stored in an external OS keychain (`secretCustody = "keychain"`).
    ExternalKeychain,
    /// Secrets are encrypted inline (`secretCustody = "dpapi:<base64>"`).
    InlineEnvelope(String),
}

/// Pluggable OS secret vault seam so tests can verify round-trips, fallback, and migration without
/// touching the host OS keychain.
pub trait SecretVault: Send + Sync {
    /// Store `secrets` under `vault_key`.
    ///
    /// # Errors
    ///
    /// Returns a human-readable diagnostic when the OS vault is unavailable or refuses the write.
    fn store(&self, vault_key: &str, secrets: &AccountSecrets) -> Result<StoredCustody, String>;

    /// Load secrets for `vault_key` given the `secret_custody` marker from the account JSON.
    ///
    /// # Errors
    ///
    /// Returns a diagnostic if the vault cannot be reached or the stored payload is corrupt.
    fn load(&self, vault_key: &str, custody_marker: &str)
        -> Result<Option<AccountSecrets>, String>;

    /// Remove any external entry for `vault_key`. Missing entries are not an error.
    ///
    /// # Errors
    ///
    /// Returns a diagnostic if the vault command fails for a reason other than absence.
    fn delete(&self, vault_key: &str) -> Result<(), String>;
}

/// Scope keychain entries by both `config_dir` and `account_id` so multiple `--state-dir`
/// instances on the same machine never overwrite each other's keychain entries.
#[must_use]
pub fn vault_key_for(config_dir: &Path, account_id: &str) -> String {
    let normalized = std::fs::canonicalize(config_dir)
        .unwrap_or_else(|_| config_dir.to_path_buf())
        .to_string_lossy()
        .into_owned();
    let digest = sha2::Sha256::digest(normalized.as_bytes());
    let mut prefix = String::with_capacity(12);
    for byte in digest.iter().take(6) {
        prefix.push_str(&format!("{byte:02x}"));
    }
    format!("{prefix}:{account_id}")
}

/// Returns true when `config_dir` sits inside the OS temporary directory (e.g. integration tests
/// passing a scratch `--state-dir`), so `Auto` mode never pollutes the developer's OS keychain.
#[must_use]
pub fn is_ephemeral_config_dir(config_dir: &Path) -> bool {
    let temp = std::env::temp_dir();
    let canonical_temp = std::fs::canonicalize(&temp).unwrap_or(temp);
    let canonical_dir =
        std::fs::canonicalize(config_dir).unwrap_or_else(|_| config_dir.to_path_buf());
    canonical_dir.starts_with(&canonical_temp)
}

/// Validate that a vault key contains only safe ASCII characters before passing it to an OS helper.
fn validate_vault_key(vault_key: &str) -> Result<(), String> {
    if vault_key.is_empty()
        || vault_key.len() > 128
        || !vault_key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'-' | b'_' | b'.'))
    {
        return Err(format!("invalid credential vault key: {vault_key:?}"));
    }
    Ok(())
}

fn encode_secrets(secrets: &AccountSecrets) -> Result<String, String> {
    use base64::Engine as _;
    let json =
        serde_json::to_vec(secrets).map_err(|e| format!("serializing account secrets: {e}"))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(json))
}

fn decode_secrets(encoded: &str) -> Result<AccountSecrets, String> {
    use base64::Engine as _;
    let raw = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim())
        .map_err(|e| format!("decoding account secrets base64: {e}"))?;
    serde_json::from_slice(&raw).map_err(|e| format!("parsing account secrets JSON: {e}"))
}

/// Production OS-native credential vault.
#[derive(Clone, Copy, Debug, Default)]
pub struct OsSecretVault;

impl SecretVault for OsSecretVault {
    fn store(&self, vault_key: &str, secrets: &AccountSecrets) -> Result<StoredCustody, String> {
        validate_vault_key(vault_key)?;
        let encoded = encode_secrets(secrets)?;
        store_platform(vault_key, &encoded)
    }

    fn load(
        &self,
        vault_key: &str,
        custody_marker: &str,
    ) -> Result<Option<AccountSecrets>, String> {
        validate_vault_key(vault_key)?;
        let Some(encoded) = load_platform(vault_key, custody_marker)? else {
            return Ok(None);
        };
        decode_secrets(&encoded).map(Some)
    }

    fn delete(&self, vault_key: &str) -> Result<(), String> {
        validate_vault_key(vault_key)?;
        delete_platform(vault_key)
    }
}

#[cfg(target_os = "macos")]
fn store_platform(vault_key: &str, encoded: &str) -> Result<StoredCustody, String> {
    // Use `/usr/bin/security -i` so the secret rides stdin and never appears on `argv` / `ps`.
    let mut child = cadre_process::command("/usr/bin/security")
        .arg("-i")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("spawning macOS security helper: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        writeln!(
            stdin,
            "add-generic-password -U -a {vault_key} -s {KEYCHAIN_SERVICE} -w {encoded}"
        )
        .map_err(|e| format!("writing macOS keychain command: {e}"))?;
    }
    let output = child
        .wait_with_output()
        .map_err(|e| format!("waiting for macOS security helper: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "macOS keychain store failed ({}): {}",
            output.status,
            stderr.trim()
        ));
    }
    Ok(StoredCustody::ExternalKeychain)
}

#[cfg(target_os = "macos")]
fn load_platform(vault_key: &str, custody_marker: &str) -> Result<Option<String>, String> {
    if custody_marker != CUSTODY_KEYCHAIN {
        return Err(format!(
            "unsupported credential custody marker on macOS: {custody_marker}"
        ));
    }
    let output = cadre_process::command("/usr/bin/security")
        .args([
            "find-generic-password",
            "-a",
            vault_key,
            "-s",
            KEYCHAIN_SERVICE,
            "-w",
        ])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("spawning macOS security lookup: {e}"))?;
    if output.status.success() {
        let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
        return Ok(if value.is_empty() { None } else { Some(value) });
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    // Exit status 44 = errSecItemNotFound on macOS security(1).
    if output.status.code() == Some(44) || stderr.contains("could not be found") {
        return Ok(None);
    }
    Err(format!(
        "macOS keychain lookup failed ({}): {}",
        output.status,
        stderr.trim()
    ))
}

#[cfg(target_os = "macos")]
fn delete_platform(vault_key: &str) -> Result<(), String> {
    let output = cadre_process::command("/usr/bin/security")
        .args([
            "delete-generic-password",
            "-a",
            vault_key,
            "-s",
            KEYCHAIN_SERVICE,
        ])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("spawning macOS security delete: {e}"))?;
    if output.status.success() || output.status.code() == Some(44) {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    if stderr.contains("could not be found") {
        return Ok(());
    }
    Err(format!(
        "macOS keychain delete failed ({}): {}",
        output.status,
        stderr.trim()
    ))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn store_platform(vault_key: &str, encoded: &str) -> Result<StoredCustody, String> {
    let label = format!("CADRE Account ({vault_key})");
    let mut child = cadre_process::command("secret-tool")
        .args([
            "store",
            "--label",
            &label,
            "service",
            KEYCHAIN_SERVICE,
            "account",
            vault_key,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("spawning Linux secret-tool: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(encoded.as_bytes())
            .map_err(|e| format!("writing to secret-tool stdin: {e}"))?;
    }
    let output = child
        .wait_with_output()
        .map_err(|e| format!("waiting for secret-tool: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "Linux Secret Service store failed ({}): {}",
            output.status,
            stderr.trim()
        ));
    }
    Ok(StoredCustody::ExternalKeychain)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn load_platform(vault_key: &str, custody_marker: &str) -> Result<Option<String>, String> {
    if custody_marker != CUSTODY_KEYCHAIN {
        return Err(format!(
            "unsupported credential custody marker on Linux: {custody_marker}"
        ));
    }
    let output = cadre_process::command("secret-tool")
        .args(["lookup", "service", KEYCHAIN_SERVICE, "account", vault_key])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("spawning Linux secret-tool lookup: {e}"))?;
    if output.status.success() {
        let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
        return Ok(if value.is_empty() { None } else { Some(value) });
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    if output.status.code() == Some(1) && stderr.trim().is_empty() {
        return Ok(None);
    }
    Err(format!(
        "Linux Secret Service lookup failed ({}): {}",
        output.status,
        stderr.trim()
    ))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn delete_platform(vault_key: &str) -> Result<(), String> {
    let output = cadre_process::command("secret-tool")
        .args(["clear", "service", KEYCHAIN_SERVICE, "account", vault_key])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("spawning Linux secret-tool clear: {e}"))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    Err(format!(
        "Linux Secret Service clear failed ({}): {}",
        output.status,
        stderr.trim()
    ))
}

#[cfg(windows)]
fn store_platform(_vault_key: &str, encoded: &str) -> Result<StoredCustody, String> {
    use std::os::windows::process::CommandExt as _;

    // Encrypt with Windows DPAPI (CurrentUser scope) via stdin so no secret ever touches argv.
    const SCRIPT: &str = "Add-Type -AssemblyName System.Security; \
        $raw = [Console]::In.ReadToEnd().Trim(); \
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($raw); \
        $enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); \
        [Console]::Out.Write([Convert]::ToBase64String($enc))";
    let mut cmd = cadre_process::command("powershell.exe");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // CREATE_NO_WINDOW: hide the console when invoked from the GUI-launched daemon.
        .creation_flags(0x0800_0000);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("spawning Windows DPAPI helper: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(encoded.as_bytes())
            .map_err(|e| format!("writing to Windows DPAPI helper: {e}"))?;
    }
    let output = child
        .wait_with_output()
        .map_err(|e| format!("waiting for Windows DPAPI helper: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "Windows DPAPI protect failed ({}): {}",
            output.status,
            stderr.trim()
        ));
    }
    let blob = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if blob.is_empty() {
        return Err("Windows DPAPI protect returned an empty blob".to_string());
    }
    Ok(StoredCustody::InlineEnvelope(format!(
        "{CUSTODY_DPAPI_PREFIX}{blob}"
    )))
}

#[cfg(windows)]
fn load_platform(_vault_key: &str, custody_marker: &str) -> Result<Option<String>, String> {
    use std::os::windows::process::CommandExt as _;

    let Some(blob) = custody_marker.strip_prefix(CUSTODY_DPAPI_PREFIX) else {
        return Err(format!(
            "unsupported credential custody marker on Windows: {custody_marker}"
        ));
    };
    const SCRIPT: &str = "Add-Type -AssemblyName System.Security; \
        $raw = [Console]::In.ReadToEnd().Trim(); \
        $enc = [Convert]::FromBase64String($raw); \
        $bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); \
        [Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($bytes))";
    let mut cmd = cadre_process::command("powershell.exe");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // CREATE_NO_WINDOW: hide the console when invoked from the GUI-launched daemon.
        .creation_flags(0x0800_0000);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("spawning Windows DPAPI unprotect helper: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(blob.as_bytes())
            .map_err(|e| format!("writing DPAPI blob to stdin: {e}"))?;
    }
    let output = child
        .wait_with_output()
        .map_err(|e| format!("waiting for Windows DPAPI unprotect helper: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "Windows DPAPI unprotect failed ({}): {}",
            output.status,
            stderr.trim()
        ));
    }
    let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Ok(if value.is_empty() { None } else { Some(value) })
}

#[cfg(windows)]
fn delete_platform(_vault_key: &str) -> Result<(), String> {
    // DPAPI blobs live inline in the account file; nothing external to delete.
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vault_keys_are_scoped_per_config_dir_and_validated() {
        let a = vault_key_for(Path::new("/tmp/cadre-a"), "abcdef012345");
        let b = vault_key_for(Path::new("/tmp/cadre-b"), "abcdef012345");
        assert_ne!(a, b);
        assert!(validate_vault_key(&a).is_ok());
        assert!(validate_vault_key("bad key with space").is_err());
        assert!(validate_vault_key("bad\"quote").is_err());
        assert!(validate_vault_key("").is_err());
    }

    #[test]
    fn encode_decode_round_trips_all_secret_fields() {
        let secrets = AccountSecrets {
            secret_key: "sk-1".into(),
            usk: Some("usk-1".into()),
            recovery_secret_key: Some("rsk-1".into()),
            refresh_token: Some("rt-1".into()),
        };
        let encoded = encode_secrets(&secrets).expect("encode");
        assert!(encoded
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=')));
        assert_eq!(decode_secrets(&encoded).expect("decode"), secrets);
    }
}
