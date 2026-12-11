//! The worker generation a binding is pinned to: an executable path **and** its content hash.
//!
//! A version string alone is not a pin. A provider package updated by replacing files in place
//! keeps its path and may keep its version, and a binding that recovered against the new bytes
//! would be running code nobody chose for it. So the hash is taken before the worker starts, again
//! after its handshake (a swap during spawn is refused), and again before any recovery of a binding
//! that is still pinned.

use std::io::Read as _;
use std::path::{Path, PathBuf};

use sha2::{Digest as _, Sha256};

/// One worker generation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkerPin {
    pub path: PathBuf,
    /// Lower-case hex SHA-256 of the executable's bytes.
    pub sha256: String,
}

impl WorkerPin {
    /// Hash `path`. Blocking; call from `spawn_blocking` on a runtime.
    ///
    /// # Errors
    ///
    /// The file cannot be opened or read.
    pub fn compute(path: &Path) -> std::io::Result<Self> {
        let mut file = std::fs::File::open(path)?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = file.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        let digest = hasher.finalize();
        let mut sha256 = String::with_capacity(64);
        for byte in digest.iter() {
            sha256.push_str(&format!("{byte:02x}"));
        }
        Ok(Self {
            path: path.to_path_buf(),
            sha256,
        })
    }

    /// [`Self::compute`] off the async runtime.
    ///
    /// # Errors
    ///
    /// As [`Self::compute`].
    pub async fn compute_async(path: &Path) -> std::io::Result<Self> {
        let path = path.to_path_buf();
        tokio::task::spawn_blocking(move || Self::compute(&path))
            .await
            .map_err(std::io::Error::other)?
    }

    /// The first twelve hex digits, for messages.
    #[must_use]
    pub fn short(&self) -> &str {
        &self.sha256[..self.sha256.len().min(12)]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_hash_is_the_sha256_of_the_bytes_and_changes_with_them() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("w");
        std::fs::write(&path, b"abc").expect("write");
        let pin = WorkerPin::compute(&path).expect("hash");
        assert_eq!(
            pin.sha256,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(pin.short(), "ba7816bf8f01");
        std::fs::write(&path, b"abd").expect("write");
        assert_ne!(WorkerPin::compute(&path).expect("hash"), pin);
    }
}
