use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::OwnedFd;
use std::sync::atomic::{AtomicBool, Ordering};

use rustix::fs::{openat, Dir, FileType, Mode, OFlags, CWD};
use serde::Serialize;
use sha2::{Digest, Sha256};

mod source;
pub use source::SourceWatch;

const MAX_FILES: usize = 4096;
const MAX_ENTRIES: usize = 16_384;
const MAX_DEPTH: usize = 32;
const MAX_FILE: u64 = 128 * 1024 * 1024;
const MAX_TOTAL: u64 = 256 * 1024 * 1024;
const DIRECTORY: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);

/// Provenance for the exact bytes served. This is a content identity, not a
/// claim that the project's mutable filesystem was captured atomically.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureInfo {
    pub revision: String,
    pub directory: String,
    pub entry: String,
    pub files: usize,
    pub bytes: u64,
}

pub(super) struct Asset {
    pub slot: String,
    pub bytes: u64,
    pub digest: String,
}

/// Private temporary files plus a closed set of public asset names. The root
/// and every source component are opened relative to pinned directory handles.
pub struct Capture {
    pub(super) assets: BTreeMap<String, Asset>,
    pub(super) root: OwnedFd,
    pub(super) info: CaptureInfo,
    source: SourceWatch,
    _directory: tempfile::TempDir,
}

impl Capture {
    /// Capture an explicitly chosen built directory in an already authorized
    /// workspace directory handle. The caller must pin and authorize this exact
    /// handle, not authorize a pathname and reopen it afterward. Blocking I/O:
    /// use a bounded blocking job, with cancellation.
    /// Hidden entries are excluded. Symlinks, hard links, devices, oversized
    /// trees and malformed paths fail the entire capture.
    pub fn create(
        workspace: &File,
        directory: &str,
        entry: &str,
        cancelled: &AtomicBool,
    ) -> io::Result<Self> {
        check_cancelled(cancelled)?;
        let components = relative(directory, true)?;
        relative(entry, false)?;
        if !entry.to_ascii_lowercase().ends_with(".html") {
            return Err(invalid("Choose an HTML entry in the built directory"));
        }
        if FileType::from_raw_mode(rustix::fs::fstat(workspace)?.st_mode) != FileType::Directory {
            return Err(invalid(
                "Authorization must supply an open workspace directory",
            ));
        }
        let mut source = openat(workspace, ".", DIRECTORY, Mode::empty())?;
        for component in components {
            source = openat(&source, component, DIRECTORY, Mode::empty())?;
        }
        let temporary = tempfile::Builder::new()
            .prefix("cadre-web-preview-")
            .tempdir()?;
        let root = openat(CWD, temporary.path(), DIRECTORY, Mode::empty())?;
        let mut builder = Builder {
            root: &root,
            assets: BTreeMap::new(),
            bytes: 0,
            entries: 0,
            sources: BTreeMap::new(),
            cancelled,
        };
        builder.visit(&source, "", 0)?;
        builder.touch(entry)?;
        if !builder.assets.contains_key(entry) {
            return Err(invalid(
                "The built directory does not contain that HTML entry",
            ));
        }
        let mut hash = Sha256::new();
        // Length-prefix names and fields to make the content identity unambiguous.
        hash.update(b"cadre-static-preview-v1\0");
        hash.update((entry.len() as u64).to_le_bytes());
        hash.update(entry.as_bytes());
        for (name, asset) in &builder.assets {
            hash.update((name.len() as u64).to_le_bytes());
            hash.update(name.as_bytes());
            hash.update(asset.bytes.to_le_bytes());
            hash.update(asset.digest.as_bytes());
        }
        check_cancelled(cancelled)?;
        let info = CaptureInfo {
            revision: hash
                .finalize()
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect(),
            directory: directory.into(),
            entry: entry.into(),
            files: builder.assets.len(),
            bytes: builder.bytes,
        };
        let source = SourceWatch::new(workspace, directory, builder.sources)?;
        let assets = builder.assets;
        Ok(Self {
            assets,
            root,
            info,
            source,
            _directory: temporary,
        })
    }

    pub fn info(&self) -> &CaptureInfo {
        &self.info
    }

    /// Bounded metadata checks for changes to the captured source. This never
    /// changes served bytes and does not claim an atomic filesystem snapshot.
    pub fn source_watch(&self) -> SourceWatch {
        self.source.clone()
    }

    pub(super) fn open(&self, asset: &Asset) -> io::Result<File> {
        // Independent opens, not dup/try_clone: concurrent ranges must not share
        // a seek cursor. Slots are generated integers in a private directory.
        Ok(openat(
            &self.root,
            &asset.slot,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )?
        .into())
    }
}

struct Builder<'a> {
    root: &'a OwnedFd,
    assets: BTreeMap<String, Asset>,
    bytes: u64,
    entries: usize,
    sources: BTreeMap<String, source::Stamp>,
    cancelled: &'a AtomicBool,
}

impl Builder<'_> {
    fn touch(&mut self, entry: &str) -> io::Result<()> {
        use crate::touch_controls as touch;
        if !self.assets.contains_key(touch::LAYOUT) {
            return Ok(());
        }
        let read = |name: &str, limit: u64| -> io::Result<Option<Vec<u8>>> {
            let Some(asset) = self.assets.get(name) else {
                return Ok(None);
            };
            if asset.bytes > limit {
                return Err(invalid("Touch controls file exceeds its size limit"));
            }
            let mut file = File::from(openat(
                self.root,
                &asset.slot,
                OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::empty(),
            )?);
            let mut bytes = Vec::new();
            file.read_to_end(&mut bytes)?;
            Ok(Some(bytes))
        };
        let layout = read(touch::LAYOUT, touch::MAX_LAYOUT)?.unwrap();
        let words = read(touch::WORDS, touch::MAX_WORDS)?;
        let html = read(entry, touch::MAX_HTML)?.ok_or_else(|| invalid("Missing HTML entry"))?;
        let existing = read(touch::SCRIPT, 128 * 1024)?;
        let patch = touch::prepare(&layout, words.as_deref(), &html, entry, existing.as_deref())?;
        if self.assets.keys().any(|p| {
            p.split('/')
                .next()
                .is_some_and(|n| n.eq_ignore_ascii_case(touch::SCRIPT))
                && p != touch::SCRIPT
        }) {
            return Err(invalid(
                "Touch runtime filename conflicts with a captured entry",
            ));
        }
        if existing.is_none() && self.assets.len() >= MAX_FILES {
            return Err(invalid("Touch runtime exceeds preview file limit"));
        }
        for (name, bytes) in [(entry, patch.html), (touch::SCRIPT, patch.script)] {
            check_cancelled(self.cancelled)?;
            let slot = self
                .assets
                .get(name)
                .map(|a| a.slot.clone())
                .unwrap_or_else(|| self.assets.len().to_string());
            self.bytes =
                self.bytes - self.assets.get(name).map_or(0, |a| a.bytes) + bytes.len() as u64;
            if self.bytes > MAX_TOTAL {
                return Err(invalid("Touch runtime exceeds preview byte limit"));
            }
            let mut file = File::from(openat(
                self.root,
                &slot,
                OFlags::WRONLY
                    | OFlags::CREATE
                    | OFlags::TRUNC
                    | OFlags::NOFOLLOW
                    | OFlags::CLOEXEC,
                Mode::RUSR | Mode::WUSR,
            )?);
            file.write_all(&bytes)?;
            self.assets.insert(
                name.into(),
                Asset {
                    slot,
                    bytes: bytes.len() as u64,
                    digest: Sha256::digest(&bytes)
                        .iter()
                        .map(|b| format!("{b:02x}"))
                        .collect(),
                },
            );
        }
        Ok(())
    }
    fn visit(&mut self, directory: &OwnedFd, prefix: &str, depth: usize) -> io::Result<()> {
        if depth > MAX_DEPTH {
            return Err(invalid("The built directory is too deeply nested"));
        }
        self.sources
            .insert(prefix.into(), source::stamp(&rustix::fs::fstat(directory)?));
        let mut entries = Dir::read_from(directory)?;
        while let Some(entry) = entries.read() {
            check_cancelled(self.cancelled)?;
            let entry = entry?;
            self.entries += 1;
            if self.entries > MAX_ENTRIES {
                return Err(invalid("Too many directory entries"));
            }
            let name = entry
                .file_name()
                .to_str()
                .map_err(|_| invalid("Asset names must be UTF-8"))?;
            if name.starts_with('.') {
                continue;
            }
            relative(name, false)?;
            if matches!(name, "node_modules" | "target" | "vendor") {
                return Err(invalid(
                    "Choose a built output directory without dependency trees",
                ));
            }
            let path = format!("{prefix}{name}");
            if path.len() > 4096 {
                return Err(invalid("Asset path is too long"));
            }
            // NONBLOCK prevents a swapped FIFO from hanging before fstat. The
            // no-follow open is authoritative, not readdir's advisory d_type.
            let fd = openat(
                directory,
                name,
                OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
                Mode::empty(),
            )?;
            let stat = rustix::fs::fstat(&fd)?;
            match FileType::from_raw_mode(stat.st_mode) {
                FileType::Directory => self.visit(&fd, &format!("{path}/"), depth + 1)?,
                FileType::RegularFile => {
                    self.sources.insert(path.clone(), source::stamp(&stat));
                    if stat.st_nlink != 1 {
                        return Err(invalid("Hard-linked assets are not supported"));
                    }
                    if stat.st_size < 0 || stat.st_size as u64 > MAX_FILE {
                        return Err(invalid("A preview asset exceeds 128 MiB"));
                    }
                    if self.assets.len() >= MAX_FILES {
                        return Err(invalid("Too many preview assets"));
                    }
                    let slot = self.assets.len().to_string();
                    let mut output: File = openat(
                        self.root,
                        &slot,
                        OFlags::WRONLY
                            | OFlags::CREATE
                            | OFlags::EXCL
                            | OFlags::NOFOLLOW
                            | OFlags::CLOEXEC,
                        Mode::RUSR | Mode::WUSR,
                    )?
                    .into();
                    let mut input: File = fd.into();
                    let mut hash = Sha256::new();
                    let mut bytes = 0;
                    // Keep recursive directory traversal's stack bounded even
                    // on the blocking pool's default stack at MAX_DEPTH.
                    let mut buffer = vec![0u8; 64 * 1024];
                    loop {
                        check_cancelled(self.cancelled)?;
                        let count = input.read(&mut buffer)?;
                        if count == 0 {
                            break;
                        }
                        bytes += count as u64;
                        self.bytes += count as u64;
                        if bytes > MAX_FILE || self.bytes > MAX_TOTAL {
                            return Err(invalid("Preview capture exceeds its byte limit"));
                        }
                        hash.update(&buffer[..count]);
                        output.write_all(&buffer[..count])?;
                    }
                    self.assets.insert(
                        path,
                        Asset {
                            slot,
                            bytes,
                            digest: hash
                                .finalize()
                                .iter()
                                .map(|byte| format!("{byte:02x}"))
                                .collect(),
                        },
                    );
                }
                _ => {
                    return Err(invalid(
                        "Only regular files and directories can be previewed",
                    ))
                }
            }
        }
        Ok(())
    }
}

pub(super) fn relative(path: &str, root_allowed: bool) -> io::Result<Vec<&str>> {
    if root_allowed && path == "." {
        return Ok(Vec::new());
    }
    if path.is_empty()
        || path.len() > 4096
        || path.contains(['\\', ':', '\0'])
        || path.chars().any(char::is_control)
    {
        return Err(invalid("Choose a relative path inside the built directory"));
    }
    let parts: Vec<_> = path.split('/').collect();
    // MAX_DEPTH directories followed by one file is a supported public path.
    if parts.len() > MAX_DEPTH + 1 || parts.iter().any(|s| s.is_empty() || s.starts_with('.')) {
        return Err(invalid(
            "Hidden, absolute and traversing paths are not supported",
        ));
    }
    Ok(parts)
}

pub(super) fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}
fn check_cancelled(cancelled: &AtomicBool) -> io::Result<()> {
    if cancelled.load(Ordering::SeqCst) {
        Err(io::Error::new(
            io::ErrorKind::Interrupted,
            "Preview capture cancelled",
        ))
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests;
