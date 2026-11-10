use super::*;
use std::sync::Arc;

pub(super) type Stamp = [i128; 9];

pub(super) fn stamp(stat: &rustix::fs::Stat) -> Stamp {
    [
        i128::from(stat.st_dev),
        i128::from(stat.st_ino),
        i128::from(stat.st_mode),
        i128::from(stat.st_nlink),
        i128::from(stat.st_size),
        i128::from(stat.st_mtime),
        i128::from(stat.st_mtime_nsec),
        i128::from(stat.st_ctime),
        i128::from(stat.st_ctime_nsec),
    ]
}

struct Source {
    workspace: OwnedFd,
    directory: String,
    stamps: BTreeMap<String, Stamp>,
}

/// Detects source changes without reading asset payloads. The caller must bound
/// concurrent blocking jobs and poll frequency. Errors mean source availability
/// is unknown, never that the captured revision is still current.
#[derive(Clone)]
pub struct SourceWatch(Arc<Source>);

impl SourceWatch {
    pub(super) fn new(
        workspace: &File,
        directory: &str,
        stamps: BTreeMap<String, Stamp>,
    ) -> io::Result<Self> {
        Ok(Self(Arc::new(Source {
            workspace: openat(workspace, ".", DIRECTORY, Mode::empty())?,
            directory: directory.into(),
            stamps,
        })))
    }

    pub(crate) fn captured_directory(&self) -> io::Result<std::path::PathBuf> {
        let root = rustix::fs::getpath(&self.0.workspace)?;
        let root = root
            .to_str()
            .map_err(|_| invalid("Invalid capture directory"))?;
        Ok(std::path::Path::new(root).join(&self.0.directory))
    }

    /// Compare file identity, length, modification/change timestamps and names
    /// against observations made while capturing. No-follow traversal and the
    /// same entry/file/depth limits also apply to a source that grew afterward.
    /// This metadata hint supplements the exact served-byte revision; it is not
    /// a fresh cryptographic content identity or an atomic filesystem snapshot.
    pub fn changed(&self, cancelled: &AtomicBool) -> io::Result<bool> {
        self.changed_any(&[cancelled])
    }

    /// A source check ends when either its run or its individual request ends.
    pub fn changed_for_request(
        &self,
        run_cancelled: &AtomicBool,
        request_cancelled: &AtomicBool,
    ) -> io::Result<bool> {
        self.changed_any(&[run_cancelled, request_cancelled])
    }

    fn changed_any(&self, cancelled: &[&AtomicBool]) -> io::Result<bool> {
        check_all(cancelled)?;
        let mut root = openat(&self.0.workspace, ".", DIRECTORY, Mode::empty())?;
        for component in relative(&self.0.directory, true)? {
            root = openat(&root, component, DIRECTORY, Mode::empty())?;
        }
        let mut scan = Scan {
            expected: &self.0.stamps,
            observed: 0,
            entries: 0,
            files: 0,
            cancelled,
        };
        Ok(scan.visit(&root, "", 0)? || scan.observed != self.0.stamps.len())
    }
}

struct Scan<'a> {
    expected: &'a BTreeMap<String, Stamp>,
    observed: usize,
    entries: usize,
    files: usize,
    cancelled: &'a [&'a AtomicBool],
}

impl Scan<'_> {
    fn differs(&mut self, path: &str, stat: &rustix::fs::Stat) -> bool {
        self.observed += 1;
        self.expected.get(path) != Some(&stamp(stat))
    }

    fn visit(&mut self, directory: &OwnedFd, prefix: &str, depth: usize) -> io::Result<bool> {
        check_all(self.cancelled)?;
        if depth > MAX_DEPTH {
            return Err(invalid("Source directory exceeds the preview depth limit"));
        }
        if self.differs(prefix, &rustix::fs::fstat(directory)?) {
            return Ok(true);
        }
        let mut entries = Dir::read_from(directory)?;
        let mut names = BTreeSet::new();
        while let Some(entry) = entries.read() {
            check_all(self.cancelled)?;
            self.entries += 1;
            if self.entries > MAX_ENTRIES {
                return Err(invalid("Source directory exceeds the preview entry limit"));
            }
            let entry = entry?;
            let name = entry
                .file_name()
                .to_str()
                .map_err(|_| invalid("Invalid source name"))?;
            if name.starts_with('.') {
                continue;
            }
            relative(name, false)?;
            let canonical_name: String = name.nfc().collect();
            if !names.insert(canonical_name.clone()) {
                return Err(invalid("Source names collide after Unicode normalization"));
            }
            let path = format!("{prefix}{canonical_name}");
            if path.len() > 4096 {
                return Err(invalid("Source path exceeds the preview limit"));
            }
            let fd = openat(
                directory,
                name,
                OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
                Mode::empty(),
            )?;
            let stat = rustix::fs::fstat(&fd)?;
            match FileType::from_raw_mode(stat.st_mode) {
                FileType::Directory => {
                    if self.visit(&fd, &format!("{path}/"), depth + 1)? {
                        return Ok(true);
                    }
                }
                FileType::RegularFile => {
                    self.files += 1;
                    if self.files > MAX_FILES || stat.st_nlink != 1 {
                        return Err(invalid("Source no longer satisfies preview file limits"));
                    }
                    if self.differs(&path, &stat) {
                        return Ok(true);
                    }
                }
                _ => return Err(invalid("Source contains a special file")),
            }
        }
        Ok(false)
    }
}

fn check_all(cancelled: &[&AtomicBool]) -> io::Result<()> {
    for flag in cancelled {
        check_cancelled(flag)?;
    }
    Ok(())
}
