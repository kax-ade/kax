//! Retained, no-follow handles for a bounded authored values file.
use super::values::{Binding, MAX_BYTES};
use crate::asset_studio::{StudioError, StudioResult};
use rustix::fs::{openat, FileType, Mode, OFlags, Stat};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{Read, Write},
    os::fd::OwnedFd,
};

const DIRECTORY: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);
fn io(_: impl std::fmt::Display) -> StudioError {
    StudioError::recoverable(
        "VALUES_FILE_UNAVAILABLE",
        "The authored values file could not be accessed safely. Read source again before saving.",
    )
}
fn conflict() -> StudioError {
    StudioError::recoverable(
        "VALUES_CHANGED",
        "The authored values file changed. Rebuild and reload before saving these values.",
    )
}
fn same(a: &Stat, b: &Stat) -> bool {
    a.st_dev == b.st_dev
        && a.st_ino == b.st_ino
        && a.st_mode == b.st_mode
        && a.st_nlink == b.st_nlink
        && a.st_size == b.st_size
        && a.st_mtime == b.st_mtime
        && a.st_mtime_nsec == b.st_mtime_nsec
        && a.st_ctime == b.st_ctime
        && a.st_ctime_nsec == b.st_ctime_nsec
}
pub fn hash(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub struct SourceFile {
    parent: OwnedFd,
    ancestors: Vec<Stat>,
    path: String,
    name: String,
    stat: Stat,
    pub bytes: Vec<u8>,
}
fn parents(root: &File, path: &str) -> StudioResult<(OwnedFd, Vec<Stat>, String)> {
    let mut components: Vec<_> = path.split('/').collect();
    let name = components.pop().ok_or_else(|| io("path"))?.to_owned();
    let mut parent = openat(root, ".", DIRECTORY, Mode::empty()).map_err(io)?;
    let mut ancestors = vec![rustix::fs::fstat(&parent).map_err(io)?];
    for component in components {
        parent = openat(&parent, component, DIRECTORY, Mode::empty()).map_err(io)?;
        ancestors.push(rustix::fs::fstat(&parent).map_err(io)?);
    }
    Ok((parent, ancestors, name))
}
impl SourceFile {
    pub fn read(root: &File, binding: &Binding) -> StudioResult<Self> {
        binding.checked()?;
        let (parent, ancestors, name) = parents(root, &binding.path)?;
        let fd = openat(
            &parent,
            name.as_str(),
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
            Mode::empty(),
        )
        .map_err(io)?;
        let stat = rustix::fs::fstat(&fd).map_err(io)?;
        if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile
            || stat.st_nlink != 1
            || stat.st_size < 0
            || stat.st_size as u64 > MAX_BYTES
        {
            return Err(io("file type or size"));
        }
        let mut file = File::from(fd);
        let mut bytes = Vec::new();
        (&mut file)
            .take(MAX_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(io)?;
        if bytes.len() as u64 > MAX_BYTES || !same(&stat, &rustix::fs::fstat(&file).map_err(io)?) {
            return Err(conflict());
        }
        if hash(&bytes) != binding.version {
            return Err(conflict());
        }
        Ok(Self {
            parent,
            ancestors,
            path: binding.path.clone(),
            name,
            stat,
            bytes,
        })
    }

    /// `before_commit` is the final admission check; cancellation after it can race commit.
    /// Always call `committed` after rename, including when the requester has gone away.
    pub fn replace<G>(
        &self,
        root: &File,
        output: &[u8],
        before_commit: impl FnOnce() -> StudioResult<G>,
        committed: impl FnOnce(),
    ) -> StudioResult<bool> {
        self.replace_with_sync(root, output, before_commit, committed, |parent| {
            rustix::fs::fsync(parent).is_ok()
        })
    }
    fn replace_with_sync<G>(
        &self,
        root: &File,
        output: &[u8],
        before_commit: impl FnOnce() -> StudioResult<G>,
        committed: impl FnOnce(),
        sync_parent: impl FnOnce(&OwnedFd) -> bool,
    ) -> StudioResult<bool> {
        if output.len() as u64 > MAX_BYTES {
            return Err(io("size"));
        }
        let temporary = format!(".cadre-values-{}.tmp", uuid::Uuid::new_v4());
        let result = (|| {
            let fd = openat(
                &self.parent,
                temporary.as_str(),
                OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::RUSR | Mode::WUSR,
            )
            .map_err(io)?;
            let mut file = File::from(fd);
            file.write_all(output).map_err(io)?;
            rustix::fs::fchmod(&file, Mode::from_raw_mode(self.stat.st_mode & 0o777))
                .map_err(io)?;
            file.sync_all().map_err(io)?;
            let (_, ancestors, _) = parents(root, &self.path)?;
            if ancestors.len() != self.ancestors.len()
                || ancestors
                    .iter()
                    .zip(&self.ancestors)
                    .any(|(a, b)| a.st_dev != b.st_dev || a.st_ino != b.st_ino)
            {
                return Err(conflict());
            }
            let binding = Binding {
                path: self.path.clone(),
                version: hash(&self.bytes),
            };
            let current = Self::read(root, &binding)?;
            if !same(&current.stat, &self.stat) || current.bytes != self.bytes {
                return Err(conflict());
            }
            let _lifecycle = before_commit()?;
            // The name must still identify the private candidate we actually synced.
            // Nonparticipants can still race this last check and rename; see limitations.
            let candidate = openat(
                &self.parent,
                temporary.as_str(),
                OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
                Mode::empty(),
            )
            .map_err(io)?;
            let stat = rustix::fs::fstat(&candidate).map_err(io)?;
            if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile
                || stat.st_nlink != 1
                || !same(&stat, &rustix::fs::fstat(&file).map_err(io)?)
            {
                return Err(conflict());
            }
            let mut candidate = File::from(candidate);
            let mut checked = Vec::new();
            (&mut candidate)
                .take(MAX_BYTES + 1)
                .read_to_end(&mut checked)
                .map_err(io)?;
            if checked != output || !same(&stat, &rustix::fs::fstat(&candidate).map_err(io)?) {
                return Err(conflict());
            }
            rustix::fs::renameat(
                &self.parent,
                temporary.as_str(),
                &self.parent,
                self.name.as_str(),
            )
            .map_err(io)?;
            committed();
            // Rename has committed even when directory synchronization fails.
            Ok(sync_parent(&self.parent))
        })();
        let _ = rustix::fs::unlinkat(
            &self.parent,
            temporary.as_str(),
            rustix::fs::AtFlags::empty(),
        );
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    fn fixture() -> (tempfile::TempDir, File, Binding) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("data")).unwrap();
        std::fs::write(dir.path().join("data/values.json"), b"original").unwrap();
        let root = File::open(dir.path()).unwrap();
        (
            dir,
            root,
            Binding {
                path: "data/values.json".into(),
                version: hash(b"original"),
            },
        )
    }

    #[test]
    fn replacement_preserves_permissions_and_reports_commit_once() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, root, binding) = fixture();
        let path = dir.path().join(&binding.path);
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o640)).unwrap();
        let source = SourceFile::read(&root, &binding).unwrap();
        let committed = AtomicBool::new(false);
        assert!(source
            .replace(
                &root,
                b"edited",
                || Ok(()),
                || {
                    assert!(!committed.swap(true, Ordering::SeqCst));
                }
            )
            .unwrap());
        assert!(committed.load(Ordering::SeqCst));
        assert_eq!(std::fs::read(&path).unwrap(), b"edited");
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o640
        );
        assert_eq!(
            std::fs::read_dir(path.parent().unwrap()).unwrap().count(),
            1
        );
    }

    #[test]
    fn changed_bytes_replaced_file_or_parent_refuse_without_commit() {
        for change in ["bytes", "file", "parent"] {
            let (dir, root, binding) = fixture();
            let source = SourceFile::read(&root, &binding).unwrap();
            let path = dir.path().join(&binding.path);
            match change {
                "bytes" => std::fs::write(&path, b"external").unwrap(),
                "file" => {
                    std::fs::remove_file(&path).unwrap();
                    std::fs::write(&path, b"original").unwrap();
                }
                _ => {
                    std::fs::rename(dir.path().join("data"), dir.path().join("old")).unwrap();
                    std::fs::create_dir(dir.path().join("data")).unwrap();
                    std::fs::write(&path, b"original").unwrap();
                }
            }
            assert!(
                source
                    .replace(&root, b"edited", || Ok(()), || panic!("must not commit"))
                    .is_err(),
                "{change}"
            );
            assert_ne!(std::fs::read(&path).unwrap(), b"edited");
        }
    }

    #[test]
    fn cancelled_admission_leaves_source_and_cleans_temporary_file() {
        let (dir, root, binding) = fixture();
        let source = SourceFile::read(&root, &binding).unwrap();
        assert!(source
            .replace(
                &root,
                b"edited",
                || Err::<(), _>(conflict()),
                || panic!("must not commit")
            )
            .is_err());
        assert_eq!(
            std::fs::read(dir.path().join(&binding.path)).unwrap(),
            b"original"
        );
        assert_eq!(
            std::fs::read_dir(dir.path().join("data")).unwrap().count(),
            1
        );
    }

    #[test]
    fn directory_sync_failure_is_committed_with_uncertain_durability() {
        let (dir, root, binding) = fixture();
        let source = SourceFile::read(&root, &binding).unwrap();
        let committed = AtomicBool::new(false);
        let durable = source
            .replace_with_sync(
                &root,
                b"edited",
                || Ok(()),
                || committed.store(true, Ordering::SeqCst),
                |_| false,
            )
            .unwrap();
        assert!(!durable);
        assert!(committed.load(Ordering::SeqCst));
        assert_eq!(
            std::fs::read(dir.path().join(binding.path)).unwrap(),
            b"edited"
        );
    }

    #[test]
    fn substituted_or_modified_candidate_never_replaces_source() {
        use std::os::unix::fs::symlink;
        for action in ["bytes", "file", "symlink", "hardlink"] {
            let (dir, root, binding) = fixture();
            let source = SourceFile::read(&root, &binding).unwrap();
            let changed = source.replace(
                &root,
                b"edited",
                || {
                    let path = std::fs::read_dir(dir.path().join("data"))
                        .unwrap()
                        .map(|e| e.unwrap().path())
                        .find(|p| {
                            p.file_name()
                                .unwrap()
                                .to_string_lossy()
                                .starts_with(".cadre-values-")
                        })
                        .unwrap();
                    match action {
                        "bytes" => std::fs::write(&path, b"forged").unwrap(),
                        "file" => {
                            std::fs::remove_file(&path).unwrap();
                            std::fs::write(&path, b"edited").unwrap();
                        }
                        "symlink" => {
                            std::fs::remove_file(&path).unwrap();
                            symlink("values.json", &path).unwrap();
                        }
                        _ => std::fs::hard_link(&path, dir.path().join("alias")).unwrap(),
                    }
                    Ok(())
                },
                || panic!("substituted candidate committed"),
            );
            assert!(changed.is_err(), "{action}");
            assert_eq!(
                std::fs::read(dir.path().join(binding.path)).unwrap(),
                b"original"
            );
        }
    }

    #[test]
    fn unsafe_types_links_oversize_and_wrong_version_are_refused() {
        use std::os::unix::fs::symlink;
        for kind in [
            "symlink",
            "parent-link",
            "hardlink",
            "fifo",
            "directory",
            "oversize",
            "version",
        ] {
            let (dir, root, mut binding) = fixture();
            let path = dir.path().join(&binding.path);
            match kind {
                "symlink" => {
                    std::fs::rename(&path, dir.path().join("other")).unwrap();
                    symlink("../other", &path).unwrap();
                }
                "parent-link" => {
                    std::fs::rename(dir.path().join("data"), dir.path().join("other")).unwrap();
                    symlink("other", dir.path().join("data")).unwrap();
                }
                "hardlink" => std::fs::hard_link(&path, dir.path().join("other")).unwrap(),
                "fifo" => {
                    std::fs::remove_file(&path).unwrap();
                    assert!(cadre_process::command("mkfifo")
                        .arg(&path)
                        .status()
                        .unwrap()
                        .success());
                }
                "directory" => {
                    std::fs::remove_file(&path).unwrap();
                    std::fs::create_dir(&path).unwrap();
                }
                "oversize" => std::fs::write(&path, vec![0; MAX_BYTES as usize + 1]).unwrap(),
                _ => binding.version = hash(b"wrong"),
            }
            assert!(SourceFile::read(&root, &binding).is_err(), "{kind}");
        }
    }
}
