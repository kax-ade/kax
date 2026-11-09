//! `cadre account export-recovery-key`, driven through the real binary (#755, #649).
//!
//! The unit tests in `verbs::recovery_key_verb` own the format and the refusals; this pins what
//! only the binary can show — that the verb is reachable under the `account` spelling the docs use,
//! that it reads the store `CADRE_CONFIG_DIR` points at, and that the file lands owner-only.

use std::path::PathBuf;

struct TempDir(PathBuf);
impl TempDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cadre-erk-it-{tag}-{}-{}",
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

#[test]
fn the_binary_exports_the_active_accounts_root_owner_only() {
    let config = TempDir::new("config");
    let out_dir = TempDir::new("out");
    let root = cadre_crypto::generate_signing_key_pair();
    let device = cadre_crypto::generate_signing_key_pair();
    let account = serde_json::json!({
        "relayUrl": "https://relay.test",
        "userId": "u-dee",
        "publicKey": device.public_key,
        "secretKey": device.secret_key,
        "displayName": "Dee",
        "usk": root.secret_key,
        "recoverySecretKey": root.secret_key,
        "recoveryPublicKey": root.public_key,
    });
    // Seeded through `accounts upsert`, the same door the desktop app writes by.
    let mut upsert = cadre_process::command(env!("CARGO_BIN_EXE_cadre"))
        .args(["accounts", "upsert"])
        .env("CADRE_CONFIG_DIR", &config.0)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    std::io::Write::write_all(
        upsert.stdin.as_mut().unwrap(),
        account.to_string().as_bytes(),
    )
    .unwrap();
    drop(upsert.stdin.take());
    assert!(upsert.wait().unwrap().success());

    let out = out_dir.0.join("cadre-recovery-key.txt");
    let run = cadre_process::command(env!("CARGO_BIN_EXE_cadre"))
        .args(["account", "export-recovery-key", "--out"])
        .arg(&out)
        .env("CADRE_CONFIG_DIR", &config.0)
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(run.status.success(), "export failed: {stderr}");
    assert!(
        stderr.contains("IS your account"),
        "the warning must be printed: {stderr}"
    );
    // The key goes into the file and nowhere else -- not stdout, not stderr.
    assert!(!String::from_utf8_lossy(&run.stdout).contains(&root.secret_key));
    assert!(!stderr.contains(&root.secret_key));

    let text = std::fs::read_to_string(&out).unwrap();
    let key = text
        .lines()
        .find_map(|line| line.strip_prefix("Recovery key:"))
        .map(str::trim)
        .expect("a Recovery key line");
    assert_eq!(key, root.secret_key);
    assert!(cadre_crypto::signing_key_matches_public_key(
        key,
        &root.public_key
    ));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        assert_eq!(
            std::fs::metadata(&out).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    // A second run without --force refuses and leaves the file alone.
    let again = cadre_process::command(env!("CARGO_BIN_EXE_cadre"))
        .args(["account", "export-recovery-key", "--out"])
        .arg(&out)
        .env("CADRE_CONFIG_DIR", &config.0)
        .output()
        .unwrap();
    assert!(!again.status.success());
    assert!(String::from_utf8_lossy(&again.stderr).contains("--force"));
    assert_eq!(std::fs::read_to_string(&out).unwrap(), text);
}
