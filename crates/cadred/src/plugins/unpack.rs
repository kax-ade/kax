//! The one archive unpacker in this daemon.
//!
//! Two things arrive here as archives -- the managed Node runtime ([`crate::node_runtime`]) and a
//! plugin package a person installs -- and until this module they had an unpacker each, with
//! different refusals. That is the shape this consolidation exists to remove: a hostile entry that
//! one of them rejects and the other writes is a hole whose existence nobody can see from either
//! call site, and the plugin installer is about to accept archives from a **URL**, which is the
//! first time an unpacker here reads bytes nobody on this machine chose.
//!
//! So there is one implementation and it refuses, for both callers:
//!
//! - **Anything that could land outside the target.** Every component of every entry name must be
//!   an ordinary name -- no `..`, no root, no drive prefix -- and no name may contain a backslash,
//!   which is a separator on Windows and an ordinary character on Unix and so is the one way an
//!   archive can mean two different trees on two platforms.
//! - **Anything that is not a file or a directory.** A symlink, a hard link, a device node and a
//!   FIFO are all ways to reach a file the archive does not contain, and a package needs none of
//!   them. [`LinkPolicy::Skip`] passes over them instead of refusing the whole archive, which is
//!   what the Node runtime needs and is *not* the default.
//! - **More bytes than the caller allowed.** The cap is a parameter rather than a constant so a
//!   test can inject a small one; [`MAX_UNPACKED_BYTES`] is there for callers with no better
//!   number. Both the declared size and the bytes actually written are counted, because a zip's
//!   declared size is a claim and the decompressor is what tells the truth.
//!
//! A refusal is read by a person installing a plugin, so it names the entry and what was wrong with
//! it -- and never the target path, because these messages reach a remote caller and the daemon's
//! own paths are not theirs to see.
//!
//! A refusal may leave part of the archive already written. Callers unpack into a scratch directory
//! and remove it, which is what makes the partial tree harmless.

use std::io::Read as _;
use std::path::{Component, Path, PathBuf};

/// The cap for a caller with no better number: no package or runtime this daemon unpacks is close.
pub const MAX_UNPACKED_BYTES: u64 = 512 * 1024 * 1024;

/// The two archive formats this daemon reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArchiveKind {
    TarGz,
    Zip,
}

impl ArchiveKind {
    /// What `path`, whose first bytes are `head`, actually is -- or `None` if it is neither.
    ///
    /// The **bytes win** when the two disagree: they are what the decoder has to parse, while the
    /// name is metadata whoever handed us the archive chose, and a download can be named anything
    /// its server likes. `head` may be empty, in which case the extension is all there is.
    #[must_use]
    pub fn detect(path: &Path, head: &[u8]) -> Option<Self> {
        if head.starts_with(&[0x1f, 0x8b]) {
            return Some(Self::TarGz);
        }
        if head.starts_with(b"PK") {
            return Some(Self::Zip);
        }
        let name = path.file_name()?.to_string_lossy().to_ascii_lowercase();
        if name.ends_with(".tar.gz") || name.ends_with(".tgz") {
            return Some(Self::TarGz);
        }
        if name.ends_with(".zip") {
            return Some(Self::Zip);
        }
        None
    }
}

/// What to do with an entry that is neither a file nor a directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkPolicy {
    /// Refuse the archive. The default, and what a plugin package gets.
    Refuse,
    /// Pass over the entry and keep unpacking. What [`crate::node_runtime`] needs: nodejs.org's
    /// Unix tarball ships `bin/npm` and `bin/npx` as relative symlinks, and the daemon runs
    /// `bin/node`.
    Skip,
}

/// Unpack `bytes` into `into`, refusing anything that could land outside it. Returns bytes written.
///
/// # Errors
///
/// One sentence naming the entry that was refused and what was wrong with it, or the read/write
/// that failed. Never the target path.
pub fn unpack_archive(bytes: &[u8], kind: ArchiveKind, into: &Path, cap: u64) -> Result<u64, String> {
    unpack_archive_with(bytes, kind, into, cap, LinkPolicy::Refuse)
}

/// [`unpack_archive`], with the choice of what a link entry does.
///
/// # Errors
///
/// As [`unpack_archive`].
pub fn unpack_archive_with(bytes: &[u8], kind: ArchiveKind, into: &Path, cap: u64, links: LinkPolicy) -> Result<u64, String> {
    std::fs::create_dir_all(into).map_err(|err| format!("could not create the directory to unpack into: {err}"))?;
    match kind {
        ArchiveKind::TarGz => unpack_tar_gz(bytes, into, cap, links),
        ArchiveKind::Zip => unpack_zip(bytes, into, cap, links),
    }
}

fn unpack_tar_gz(bytes: &[u8], into: &Path, cap: u64, links: LinkPolicy) -> Result<u64, String> {
    use tar::EntryType;

    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(bytes));
    let entries = archive.entries().map_err(|err| format!("could not read the archive: {err}"))?;
    let mut written = 0u64;
    for entry in entries {
        let mut entry = entry.map_err(|err| format!("could not read the archive: {err}"))?;
        let raw = entry.path_bytes().to_vec();
        let name = std::str::from_utf8(&raw)
            .map_err(|_| "refusing an entry whose name is not valid UTF-8".to_string())?
            .to_string();
        let kind = entry.header().entry_type();
        let directory = match kind {
            EntryType::Regular | EntryType::Continuous => false,
            EntryType::Directory => true,
            other => {
                if links == LinkPolicy::Skip {
                    continue;
                }
                return Err(format!("refusing \"{name}\": it is {}, and a package holds only files and directories", describe(other)));
            }
        };
        let target = into.join(inside(&name).ok_or_else(|| escapes(&name))?);
        if directory {
            std::fs::create_dir_all(&target).map_err(|err| format!("could not create \"{name}\": {err}"))?;
            continue;
        }
        create_parent(&target, &name)?;
        let declared = entry.size();
        let remaining = cap.saturating_sub(written);
        if declared > remaining {
            return Err(over_cap(cap));
        }
        let mut file = std::fs::File::create(&target).map_err(|err| format!("could not write \"{name}\": {err}"))?;
        let mode = entry.header().mode().ok();
        written += copy_capped(&mut entry, &mut file, remaining, cap, &name)?;
        drop(file);
        apply_mode(&target, mode);
    }
    Ok(written)
}

fn unpack_zip(bytes: &[u8], into: &Path, cap: u64, links: LinkPolicy) -> Result<u64, String> {
    let mut archive =
        zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|err| format!("could not read the archive: {err}"))?;
    let mut written = 0u64;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|err| format!("could not read the archive: {err}"))?;
        let name = entry.name().to_string();
        // `unix_mode` is the only accessor `zip` exposes for the external attributes, and it is the
        // top sixteen of them: the file-type nibble a symlink sets is `0o120000`.
        let mode = entry.unix_mode();
        if mode.is_some_and(|mode| mode & 0o170000 == 0o120000) {
            if links == LinkPolicy::Skip {
                continue;
            }
            return Err(format!("refusing \"{name}\": it is a symlink, and a package holds only files and directories"));
        }
        let target = into.join(inside(&name).ok_or_else(|| escapes(&name))?);
        if entry.is_dir() {
            std::fs::create_dir_all(&target).map_err(|err| format!("could not create \"{name}\": {err}"))?;
            continue;
        }
        create_parent(&target, &name)?;
        let remaining = cap.saturating_sub(written);
        // The declared size is a claim -- checked first so a bomb is refused before it is
        // decompressed, and checked again below against what the decompressor actually produced.
        if entry.size() > remaining {
            return Err(over_cap(cap));
        }
        let mut file = std::fs::File::create(&target).map_err(|err| format!("could not write \"{name}\": {err}"))?;
        written += copy_capped(&mut entry, &mut file, remaining, cap, &name)?;
        drop(file);
        apply_mode(&target, mode);
    }
    Ok(written)
}

/// The entry's path relative to the target, or `None` when it could reach outside it.
fn inside(name: &str) -> Option<PathBuf> {
    if name.contains('\\') {
        return None;
    }
    let mut relative = PathBuf::new();
    for component in Path::new(name).components() {
        match component {
            Component::Normal(part) => relative.push(part),
            // `./x` is how GNU tar spells a name in the archive root; harmless, and dropping it
            // keeps such an archive unpacking.
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    (!relative.as_os_str().is_empty()).then_some(relative)
}

fn escapes(name: &str) -> String {
    format!("refusing \"{name}\": an archive entry may not name a path outside the directory it unpacks into")
}

fn over_cap(cap: u64) -> String {
    format!("the archive unpacks to more than the {cap} bytes allowed")
}

fn describe(kind: tar::EntryType) -> &'static str {
    use tar::EntryType;
    match kind {
        EntryType::Symlink => "a symlink",
        EntryType::Link => "a hard link",
        EntryType::Char | EntryType::Block => "a device node",
        EntryType::Fifo => "a FIFO",
        _ => "not a file or a directory",
    }
}

fn create_parent(target: &Path, name: &str) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|err| format!("could not create the directory for \"{name}\": {err}"))?;
    }
    Ok(())
}

/// Copy at most `remaining` bytes, refusing rather than overrunning the cap.
fn copy_capped(from: &mut impl std::io::Read, to: &mut impl std::io::Write, remaining: u64, cap: u64, name: &str) -> Result<u64, String> {
    let mut limited = from.take(remaining.saturating_add(1));
    let copied = std::io::copy(&mut limited, to).map_err(|err| format!("could not write \"{name}\": {err}"))?;
    if copied > remaining {
        return Err(over_cap(cap));
    }
    Ok(copied)
}

/// Keep the archive's permission bits, so an unpacked `bin/node` is still executable.
#[cfg(unix)]
fn apply_mode(path: &Path, mode: Option<u32>) {
    use std::os::unix::fs::PermissionsExt as _;
    if let Some(mode) = mode {
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode & 0o777));
    }
}

#[cfg(not(unix))]
fn apply_mode(_path: &Path, _mode: Option<u32>) {}

#[cfg(test)]
mod tests {
    use super::*;

    use std::collections::BTreeSet;
    use std::path::Path;

    use tar::EntryType::{Link, Regular, Symlink};

    /// The three files every plugin package has: the manifest, one contribution frame, one service.
    const FIXTURE: [(&str, &[u8]); 3] = [
        ("manifest.json", br#"{"id":"demo","version":"1.0.0"}"#),
        ("frame/a.html", b"<!doctype html><title>a</title>"),
        ("service/s.mjs", b"export const handled = true;\n"),
    ];

    fn fixture_bytes() -> u64 {
        FIXTURE.iter().map(|(_, contents)| contents.len() as u64).sum()
    }

    /// One tar entry, named by writing the header's name field rather than through `set_path`.
    ///
    /// `tar`'s own writer refuses a name containing `..` ("paths in archives must not have `..`"),
    /// and the fixtures need archives no *writer* would produce -- the archive under test came from
    /// somewhere else. So the name goes into the 100-byte GNU name field directly and the checksum
    /// is taken afterwards.
    fn tar_header(name: &str, kind: tar::EntryType, size: u64) -> tar::Header {
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(kind);
        header.set_mode(0o644);
        header.set_size(size);
        if matches!(kind, Symlink | Link) {
            header.set_link_name("manifest.json").unwrap();
        }
        let field = &mut header.as_gnu_mut().unwrap().name;
        assert!(name.len() <= field.len(), "fixture name too long for one tar header");
        field[..name.len()].copy_from_slice(name.as_bytes());
        header.set_cksum();
        header
    }

    fn tar_gz(entries: &[(&str, tar::EntryType, &[u8])]) -> Vec<u8> {
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
        for (name, kind, contents) in entries {
            let body: &[u8] = if matches!(*kind, Symlink | Link) { &[] } else { contents };
            builder.append(&tar_header(name, *kind, body.len() as u64), body).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap()
    }

    fn zip_of(entries: &[(&str, &[u8])]) -> Vec<u8> {
        use std::io::Write as _;
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, contents) in entries {
            writer.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            writer.write_all(contents).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    /// A zip holding one entry under a name `zip`'s own writer would not have stored.
    ///
    /// `ZipWriter::start_file` runs every name through `zip::unstable::path_to_string`, and that
    /// normalizer is **platform-dependent**: on Windows `../escape` is stored verbatim (it only
    /// looks for `\`, the platform separator), while on Unix the same name is rewritten to `escape`.
    /// `C:\abs` is normalized on Windows (the drive prefix is dropped, leaving `abs`) and stored
    /// verbatim on Unix. A fixture built through `start_file` would therefore test a different
    /// thing on each platform -- and none of it is the thing that matters, which is what this
    /// unpacker does with an archive **someone else** wrote. So the hostile name is patched into
    /// the finished bytes: it appears once in the local header and once in the central directory,
    /// and the placeholder is the same length, so no offset in the archive moves.
    fn zip_with_raw_name(name: &str, contents: &[u8]) -> Vec<u8> {
        let placeholder = "q".repeat(name.len());
        let mut bytes = zip_of(&[(placeholder.as_str(), contents)]);
        let needle = placeholder.as_bytes();
        let mut patched = 0;
        let mut at = 0;
        while at + needle.len() <= bytes.len() {
            if &bytes[at..at + needle.len()] == needle {
                bytes[at..at + needle.len()].copy_from_slice(name.as_bytes());
                patched += 1;
                at += needle.len();
            } else {
                at += 1;
            }
        }
        assert_eq!(patched, 2, "the name appears in the local header and in the central directory");
        bytes
    }

    fn zip_with_symlink(name: &str, target: &str) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        writer.add_symlink(name, target, zip::write::SimpleFileOptions::default()).unwrap();
        let bytes = writer.finish().unwrap().into_inner();
        // Or the refusal test would pass for the wrong reason.
        let mode = zip::ZipArchive::new(std::io::Cursor::new(bytes.clone())).unwrap().by_index(0).unwrap().unix_mode();
        assert_eq!(mode.map(|mode| mode & 0o170000), Some(0o120000), "the fixture is marked as a symlink");
        bytes
    }

    /// Every path under `root`, relative and `/`-separated, directories with a trailing slash.
    fn tree(root: &Path) -> BTreeSet<String> {
        fn walk(dir: &Path, prefix: &str, found: &mut BTreeSet<String>) {
            let mut entries: Vec<_> = std::fs::read_dir(dir).unwrap().map(Result::unwrap).collect();
            entries.sort_by_key(std::fs::DirEntry::file_name);
            for entry in entries {
                let name = entry.file_name().to_string_lossy().into_owned();
                if entry.file_type().unwrap().is_dir() {
                    found.insert(format!("{prefix}{name}/"));
                    walk(&entry.path(), &format!("{prefix}{name}/"), found);
                } else {
                    found.insert(format!("{prefix}{name}"));
                }
            }
        }
        let mut found = BTreeSet::new();
        if root.is_dir() {
            walk(root, "", &mut found);
        }
        found
    }

    fn set<const N: usize>(paths: [&str; N]) -> BTreeSet<String> {
        paths.iter().map(|path| (*path).to_string()).collect()
    }

    #[test]
    fn a_tar_gz_and_a_zip_of_the_same_package_unpack_to_the_same_tree() {
        let temp = tempfile::tempdir().unwrap();
        let tarred: Vec<_> = FIXTURE.iter().map(|(name, contents)| (*name, Regular, *contents)).collect();
        let zipped: Vec<_> = FIXTURE.iter().map(|(name, contents)| (*name, *contents)).collect();

        let from_tar = temp.path().join("from-tar");
        let from_zip = temp.path().join("from-zip");
        let written_tar = unpack_archive(&tar_gz(&tarred), ArchiveKind::TarGz, &from_tar, MAX_UNPACKED_BYTES).unwrap();
        let written_zip = unpack_archive(&zip_of(&zipped), ArchiveKind::Zip, &from_zip, MAX_UNPACKED_BYTES).unwrap();

        assert_eq!(written_tar, fixture_bytes());
        assert_eq!(written_zip, fixture_bytes());
        assert_eq!(tree(&from_tar), set(["frame/", "frame/a.html", "manifest.json", "service/", "service/s.mjs"]));
        assert_eq!(tree(&from_zip), tree(&from_tar), "the two formats agree on this platform");
        for (name, contents) in FIXTURE {
            assert_eq!(std::fs::read(from_tar.join(name)).unwrap(), contents, "{name} from the tarball");
            assert_eq!(std::fs::read(from_zip.join(name)).unwrap(), contents, "{name} from the zip");
        }
    }

    #[test]
    fn a_tar_entry_that_climbs_out_is_refused_and_nothing_lands_outside() {
        let temp = tempfile::tempdir().unwrap();
        let into = temp.path().join("into");
        let bytes = tar_gz(&[("manifest.json", Regular, b"{}"), ("../escape", Regular, b"owned")]);

        let err = unpack_archive(&bytes, ArchiveKind::TarGz, &into, MAX_UNPACKED_BYTES).unwrap_err();

        assert!(err.contains("../escape"), "the refusal names the entry: {err}");
        assert!(!err.contains(&into.display().to_string()), "the refusal does not leak the target path: {err}");
        assert_eq!(tree(temp.path()), set(["into/", "into/manifest.json"]), "nothing was written beside the target");
    }

    #[test]
    fn a_zip_entry_that_climbs_out_or_is_absolute_is_refused_and_nothing_lands_outside() {
        for name in ["../escape", "/abs", "C:\\abs"] {
            let temp = tempfile::tempdir().unwrap();
            let into = temp.path().join("into");
            let bytes = zip_with_raw_name(name, b"owned");

            let err = unpack_archive(&bytes, ArchiveKind::Zip, &into, MAX_UNPACKED_BYTES).unwrap_err();

            assert!(err.contains(name), "the refusal names the entry: {err}");
            assert_eq!(tree(temp.path()), set(["into/"]), "{name}: nothing was written beside the target");
        }
    }

    #[test]
    fn a_tar_symlink_or_hard_link_is_refused_by_name() {
        for (kind, named) in [(Symlink, "symlink"), (Link, "hard link")] {
            let temp = tempfile::tempdir().unwrap();
            let into = temp.path().join("into");
            let bytes = tar_gz(&[("manifest.json", Regular, b"{}"), ("shortcut", kind, b"")]);

            let err = unpack_archive(&bytes, ArchiveKind::TarGz, &into, MAX_UNPACKED_BYTES).unwrap_err();

            assert!(err.contains(named), "{kind:?} is refused as a {named}: {err}");
            assert!(err.contains("shortcut"), "{kind:?}: the refusal names the entry: {err}");
            assert_eq!(tree(&into), set(["manifest.json"]), "{kind:?}: no link was created");
        }
    }

    #[test]
    fn a_zip_symlink_is_refused_by_name() {
        let temp = tempfile::tempdir().unwrap();
        let into = temp.path().join("into");
        let bytes = zip_with_symlink("shortcut", "manifest.json");

        let err = unpack_archive(&bytes, ArchiveKind::Zip, &into, MAX_UNPACKED_BYTES).unwrap_err();

        assert!(err.contains("symlink"), "{err}");
        assert!(err.contains("shortcut"), "the refusal names the entry: {err}");
        assert_eq!(tree(&into), set([]), "no link was created");
    }

    #[test]
    fn unpacking_past_the_cap_is_refused_in_both_formats() {
        // The cap is a parameter so this needs a 64-byte one rather than a 512 MiB fixture.
        let temp = tempfile::tempdir().unwrap();
        let big = vec![b'x'; 4096];

        let err = unpack_archive(
            &tar_gz(&[("manifest.json", Regular, big.as_slice())]),
            ArchiveKind::TarGz,
            &temp.path().join("tar"),
            64,
        )
        .unwrap_err();
        assert!(err.contains("64 bytes"), "the refusal says what the cap was: {err}");

        let err = unpack_archive(&zip_of(&[("manifest.json", big.as_slice())]), ArchiveKind::Zip, &temp.path().join("zip"), 64)
            .unwrap_err();
        assert!(err.contains("64 bytes"), "the refusal says what the cap was: {err}");
    }

    #[test]
    fn a_package_that_exactly_fills_the_cap_is_unpacked() {
        let temp = tempfile::tempdir().unwrap();
        let tarred: Vec<_> = FIXTURE.iter().map(|(name, contents)| (*name, Regular, *contents)).collect();

        let written = unpack_archive(&tar_gz(&tarred), ArchiveKind::TarGz, temp.path(), fixture_bytes()).unwrap();

        assert_eq!(written, fixture_bytes());
    }

    #[test]
    fn skipping_links_passes_over_them_and_still_refuses_an_escape() {
        // What `node_runtime` asks for: nodejs.org's Unix tarball ships `bin/npm` and `bin/npx` as
        // relative symlinks, and the daemon needs only `bin/node`.
        let temp = tempfile::tempdir().unwrap();
        let into = temp.path().join("into");
        let bytes = tar_gz(&[("bin/node", Regular, b"binary"), ("bin/npm", Symlink, b"")]);

        let written = unpack_archive_with(&bytes, ArchiveKind::TarGz, &into, MAX_UNPACKED_BYTES, LinkPolicy::Skip).unwrap();

        assert_eq!(written, 6);
        assert_eq!(tree(&into), set(["bin/", "bin/node"]));

        // Skipping links does not soften the traversal refusal.
        let escaping = tar_gz(&[("../escape", Regular, b"owned")]);
        let second = temp.path().join("second");
        let err = unpack_archive_with(&escaping, ArchiveKind::TarGz, &second, MAX_UNPACKED_BYTES, LinkPolicy::Skip).unwrap_err();
        assert!(err.contains("../escape"), "{err}");
        assert_eq!(tree(&second), set([]));
    }

    #[test]
    fn detect_reads_the_bytes_first_and_the_extension_second() {
        let gzip = [0x1f, 0x8b, 0x08, 0x00];
        let pk = *b"PK\x03\x04";

        assert_eq!(ArchiveKind::detect(Path::new("p.tgz"), &[]), Some(ArchiveKind::TarGz));
        assert_eq!(ArchiveKind::detect(Path::new("p.tar.gz"), &[]), Some(ArchiveKind::TarGz));
        assert_eq!(ArchiveKind::detect(Path::new("p.ZIP"), &[]), Some(ArchiveKind::Zip));
        assert_eq!(ArchiveKind::detect(Path::new("no-extension"), &gzip), Some(ArchiveKind::TarGz));
        assert_eq!(ArchiveKind::detect(Path::new("no-extension"), &pk), Some(ArchiveKind::Zip));
        assert_eq!(ArchiveKind::detect(Path::new("p.tar.bz2"), b"BZh9"), None);
        assert_eq!(ArchiveKind::detect(Path::new("p.txt"), &[]), None);

        // A file *named* `.zip` whose bytes are gzip is a tarball: the bytes are what the decoder
        // has to parse, and the name is metadata whoever handed us the archive chose.
        assert_eq!(ArchiveKind::detect(Path::new("mislabelled.zip"), &gzip), Some(ArchiveKind::TarGz));
        assert_eq!(ArchiveKind::detect(Path::new("mislabelled.tar.gz"), &pk), Some(ArchiveKind::Zip));
    }
}
