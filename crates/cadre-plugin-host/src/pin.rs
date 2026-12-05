//! Executable containment & SHA-256 pinning for native plugin binaries.
//!
//! Mirrors `cadre-provider-host/src/pin.rs`: a package manifest names a relative `bin/<name>`
//! entry (without `.exe`), which is resolved to an OS executable, canonicalized, verified to stay
//! strictly inside the canonical package root (refusing symlink escapes), and pinned by SHA-256
//! before spawning.

use std::io::Read as _;
use std::path::{Path, PathBuf};

use sha2::{Digest as _, Sha256};

/// Errors refusing to resolve or pin a native plugin executable.
#[derive(Debug, thiserror::Error)]
pub enum PinError {
    #[error("native plugin entry `{0}` must be a single file under `bin/`")]
    InvalidEntry(String),
    #[error("native plugin executable `{0}` does not exist")]
    Missing(PathBuf),
    #[error("native plugin executable `{0}` escapes package root `{1}`")]
    EscapesPackage(PathBuf, PathBuf),
    #[error("failed to inspect native plugin executable `{path}`: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("native plugin executable `{0}` changed on disk after pinning")]
    DigestChanged(PathBuf),
}

/// Verified, canonicalized path + SHA-256 digest of a native plugin binary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeExecutablePin {
    pub path: PathBuf,
    pub sha256: [u8; 32],
}

impl NativeExecutablePin {
    /// Resolve `entry` (e.g. `"bin/cadre-godot-play"`) inside `package_dir`, enforcing symlink
    /// containment and computing its SHA-256 digest.
    ///
    /// # Errors
    ///
    /// Returns [`PinError`] if `entry` is malformed, missing, escapes `package_dir`, or unreadable.
    pub fn resolve_in_package(package_dir: &Path, entry: &str) -> Result<Self, PinError> {
        let rel = normalize_native_entry(entry)?;
        let candidate = package_dir.join(&rel);
        if !candidate.is_file() {
            return Err(PinError::Missing(candidate));
        }
        let canon_root = std::fs::canonicalize(package_dir).map_err(|source| PinError::Io {
            path: package_dir.to_path_buf(),
            source,
        })?;
        let canon_exe = std::fs::canonicalize(&candidate).map_err(|source| PinError::Io {
            path: candidate.clone(),
            source,
        })?;
        if !canon_exe.starts_with(&canon_root) {
            return Err(PinError::EscapesPackage(canon_exe, canon_root));
        }
        Self::pin_path(&canon_exe)
    }

    /// Pin an explicit executable path directly (used in tests and explicit local dev overrides).
    ///
    /// # Errors
    ///
    /// Returns [`PinError`] if the file cannot be read.
    pub fn pin_path(path: &Path) -> Result<Self, PinError> {
        let canon = std::fs::canonicalize(path).map_err(|source| PinError::Io {
            path: path.to_path_buf(),
            source,
        })?;
        let sha256 = hash_file(&canon)?;
        Ok(Self {
            path: canon,
            sha256,
        })
    }

    /// Re-hash the file right before spawn to detect tampering or half-written replacements.
    ///
    /// # Errors
    ///
    /// Returns [`PinError::DigestChanged`] if bytes changed since pinning.
    pub fn verify(&self) -> Result<(), PinError> {
        let current = hash_file(&self.path)?;
        if current != self.sha256 {
            return Err(PinError::DigestChanged(self.path.clone()));
        }
        Ok(())
    }
}

/// Convert a platform-neutral `"bin/<name>"` manifest entry into a relative path with `.exe` on
/// Windows, rejecting path traversal or nested subdirectories.
///
/// # Errors
///
/// Returns [`PinError::InvalidEntry`] if `entry` does not match `bin/<single-segment>`.
pub fn normalize_native_entry(entry: &str) -> Result<PathBuf, PinError> {
    let Some(name) = entry.strip_prefix("bin/") else {
        return Err(PinError::InvalidEntry(entry.to_owned()));
    };
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name == "."
        || name == ".."
        || name.contains("..")
    {
        return Err(PinError::InvalidEntry(entry.to_owned()));
    }
    let file_name = if cfg!(windows) && !name.to_ascii_lowercase().ends_with(".exe") {
        format!("{name}.exe")
    } else {
        name.to_owned()
    };
    Ok(PathBuf::from("bin").join(file_name))
}

fn hash_file(path: &Path) -> Result<[u8; 32], PinError> {
    let mut file = std::fs::File::open(path).map_err(|source| PinError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|source| PinError::Io {
            path: path.to_path_buf(),
            source,
        })?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize().into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pins_native_entry_and_detects_tampering() {
        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let rel = normalize_native_entry("bin/cadre-demo").unwrap();
        let exe = dir.path().join(&rel);
        std::fs::write(&exe, b"binary-v1").unwrap();

        let pin = NativeExecutablePin::resolve_in_package(dir.path(), "bin/cadre-demo").unwrap();
        pin.verify().unwrap();

        std::fs::write(&exe, b"binary-v2").unwrap();
        assert!(matches!(pin.verify(), Err(PinError::DigestChanged(_))));
    }

    #[test]
    fn refuses_traversal_entries() {
        assert!(matches!(
            normalize_native_entry("bin/../escape"),
            Err(PinError::InvalidEntry(_))
        ));
        assert!(matches!(
            normalize_native_entry("service/demo.mjs"),
            Err(PinError::InvalidEntry(_))
        ));
    }
}
