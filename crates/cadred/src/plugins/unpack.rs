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
//!   them. [`LinkPolicy::Create`] is the one exception and is *not* the default: it creates a
//!   symlink whose target it has proved resolves inside the unpack root, which is what the managed
//!   Node runtime needs (`bin/npm` is a relative symlink in nodejs.org's tarball) and what `tar`'s
//!   own `unpack` used to give that caller.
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
    /// Create a **symlink** whose target has been proved to resolve inside the unpack root, and pass
    /// over every other link-like entry (a hard link, a device node, a FIFO).
    ///
    /// What [`crate::node_runtime`] needs and the behaviour `tar`'s own `unpack` gave it: nodejs.org's
    /// Unix tarball ships `bin/npm` and `bin/npx` as relative symlinks into `lib/node_modules/npm`,
    /// so a managed Node install that refused or skipped them would silently be a Node with no npm.
    /// The containment proof is the reason that was safe before and is what makes it safe here.
    Create,
}

/// A link target longer than this is not a path. Bounds the read of a zip symlink's content.
const MAX_LINK_TARGET_BYTES: u64 = 4096;

/// Unpack `bytes` into `into`, refusing anything that could land outside it. Returns bytes written.
///
/// # Errors
///
/// One sentence naming the entry that was refused and what was wrong with it, or the read/write
/// that failed. Never the target path.
pub fn unpack_archive(
    bytes: &[u8],
    kind: ArchiveKind,
    into: &Path,
    cap: u64,
) -> Result<u64, String> {
    unpack_archive_with(bytes, kind, into, cap, LinkPolicy::Refuse)
}

/// [`unpack_archive`], with the choice of what a link entry does.
///
/// # Errors
///
/// As [`unpack_archive`].
pub fn unpack_archive_with(
    bytes: &[u8],
    kind: ArchiveKind,
    into: &Path,
    cap: u64,
    links: LinkPolicy,
) -> Result<u64, String> {
    std::fs::create_dir_all(into)
        .map_err(|err| format!("could not create the directory to unpack into: {err}"))?;
    let written = match kind {
        ArchiveKind::TarGz => unpack_tar_gz(bytes, into, cap, links),
        ArchiveKind::Zip => unpack_zip(bytes, into, cap, links),
    }?;
    if links == LinkPolicy::Create {
        verify_links_inside(into)?;
    }
    Ok(written)
}

fn unpack_tar_gz(bytes: &[u8], into: &Path, cap: u64, links: LinkPolicy) -> Result<u64, String> {
    use tar::EntryType;

    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(bytes));
    let entries = archive
        .entries()
        .map_err(|err| format!("could not read the archive: {err}"))?;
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
            // A tar keeps a symlink's target in the header, not in the entry's body.
            EntryType::Symlink if links == LinkPolicy::Create => {
                let raw = entry.link_name_bytes().unwrap_or_default().to_vec();
                let target = std::str::from_utf8(&raw)
                    .map_err(|_| {
                        format!("refusing \"{name}\": its link target is not valid UTF-8")
                    })?
                    .to_string();
                place_link(into, &name, &target)?;
                continue;
            }
            other => {
                // Under `Create` too: a hard link, a device node and a FIFO are passed over rather
                // than made. Nothing this daemon unpacks contains one -- and unlike a symlink, none
                // of them is a *name* the archive can hand back, so there is nothing to prove safe.
                if links == LinkPolicy::Create {
                    continue;
                }
                return Err(format!(
                    "refusing \"{name}\": it is {}, and a package holds only files and directories",
                    describe(other)
                ));
            }
        };
        let relative = inside(&name).ok_or_else(|| escapes(&name))?;
        // The whole path, the entry included: `File::create` on a name that is a link writes
        // wherever the link points.
        through_no_link(into, &relative.iter().collect::<Vec<_>>(), &name)?;
        let target = into.join(relative);
        if directory {
            std::fs::create_dir_all(&target)
                .map_err(|err| format!("could not create \"{name}\": {err}"))?;
            continue;
        }
        create_parent(&target, &name)?;
        let declared = entry.size();
        let remaining = cap.saturating_sub(written);
        if declared > remaining {
            return Err(over_cap(cap));
        }
        let mut file = std::fs::File::create(&target)
            .map_err(|err| format!("could not write \"{name}\": {err}"))?;
        let mode = entry.header().mode().ok();
        written += copy_capped(&mut entry, &mut file, remaining, cap, &name)?;
        drop(file);
        apply_mode(&target, mode);
    }
    Ok(written)
}

fn unpack_zip(bytes: &[u8], into: &Path, cap: u64, links: LinkPolicy) -> Result<u64, String> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes))
        .map_err(|err| format!("could not read the archive: {err}"))?;
    let mut written = 0u64;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|err| format!("could not read the archive: {err}"))?;
        // zip 9 decodes the name (UTF-8, else CP437) and can fail doing so; it does not sanitise it,
        // so `inside` and `through_no_link` below still see the archive's own name.
        let name = entry
            .name()
            .map_err(|err| format!("could not read the archive: {err}"))?
            .to_string();
        // `unix_mode` is the only accessor `zip` exposes for the external attributes, and it is the
        // top sixteen of them: the file-type nibble a symlink sets is `0o120000`.
        let mode = entry.unix_mode();
        if mode.is_some_and(|mode| mode & 0o170000 == 0o120000) {
            if links == LinkPolicy::Create {
                // A zip keeps a symlink's target as the entry's content.
                let mut raw = Vec::new();
                (&mut entry)
                    .take(MAX_LINK_TARGET_BYTES)
                    .read_to_end(&mut raw)
                    .map_err(|err| {
                        format!("could not read the link target of \"{name}\": {err}")
                    })?;
                let target = std::str::from_utf8(&raw)
                    .map_err(|_| {
                        format!("refusing \"{name}\": its link target is not valid UTF-8")
                    })?
                    .to_string();
                place_link(into, &name, &target)?;
                continue;
            }
            return Err(format!("refusing \"{name}\": it is a symlink, and a package holds only files and directories"));
        }
        let relative = inside(&name).ok_or_else(|| escapes(&name))?;
        // The whole path, the entry included: `File::create` on a name that is a link writes
        // wherever the link points.
        through_no_link(into, &relative.iter().collect::<Vec<_>>(), &name)?;
        let target = into.join(relative);
        if entry.is_dir() {
            std::fs::create_dir_all(&target)
                .map_err(|err| format!("could not create \"{name}\": {err}"))?;
            continue;
        }
        create_parent(&target, &name)?;
        let remaining = cap.saturating_sub(written);
        // The declared size is a claim -- checked first so a bomb is refused before it is
        // decompressed, and checked again below against what the decompressor actually produced.
        if entry.size() > remaining {
            return Err(over_cap(cap));
        }
        let mut file = std::fs::File::create(&target)
            .map_err(|err| format!("could not write \"{name}\": {err}"))?;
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

/// Refuse `relative` (an entry's own path, or a link target's walk) if any of its first `depth`
/// components is a link this unpack already made.
///
/// The lexical checks ([`inside`], [`link_stays_inside`]) reason about names; the disk reasons about
/// what the names *are*. Once `a/b -> ..` exists, `a/b/..` lexically is `a/` and really is the
/// root's parent -- so a link placed there, or a file written through it, leaves the root while every
/// name involved stays inside on paper. `tar`'s own `unpack`, which this replaced for the runtime
/// download, refused such a write by checking each entry's real parent. Nothing this daemon unpacks
/// puts an entry under a link or aims a link through one (nodejs.org's `bin/npm` points at a file),
/// so refusing both outright costs nothing and needs no canonicalisation of paths that may not exist
/// yet. Under [`LinkPolicy::Refuse`] no link is ever made, and this never fires.
fn through_no_link(into: &Path, relative: &[&std::ffi::OsStr], name: &str) -> Result<(), String> {
    let mut walked = into.to_path_buf();
    for part in relative {
        walked.push(part);
        if walked
            .symlink_metadata()
            .is_ok_and(|meta| meta.file_type().is_symlink())
        {
            return Err(format!(
                "refusing \"{name}\": it leads through a link the archive made"
            ));
        }
    }
    Ok(())
}

/// [`through_no_link`] for every directory above an entry -- the entry itself is about to be made.
fn parents_are_not_links(into: &Path, relative: &Path, name: &str) -> Result<(), String> {
    let parents: Vec<&std::ffi::OsStr> = relative
        .parent()
        .map(|parent| parent.iter().collect())
        .unwrap_or_default();
    through_no_link(into, &parents, name)
}

/// Create the symlink `name` -> `target` under `into`, or refuse if the target leads outside it.
fn place_link(into: &Path, name: &str, target: &str) -> Result<(), String> {
    let relative = inside(name).ok_or_else(|| escapes(name))?;
    link_stays_inside(&relative, name, target)?;
    parents_are_not_links(into, &relative, name)?;
    target_walks_through_no_link(into, &relative, name, target)?;
    let at = into.join(&relative);
    create_parent(&at, name)?;
    // `tar`'s own `unpack` overwrote what was there; `symlink` fails on an existing name.
    let _ = std::fs::remove_file(&at);
    create_link(&at, target, name)
}

/// Refuse a link target that leaves the unpack root -- the property that made `tar`'s `unpack` safe.
///
/// Resolved **virtually**, walking the target's components against the directory the link sits in,
/// because the target need not exist yet (nodejs.org's `bin/npm` is unpacked before the `npm` it
/// points at) and because `canonicalize` on a path that does exist would follow links already there.
/// An absolute target is refused outright: it names a place this archive does not own.
fn link_stays_inside(relative: &Path, name: &str, target: &str) -> Result<(), String> {
    let refused = || {
        format!("refusing \"{name}\": its link target \"{target}\" leads outside the directory it unpacks into")
    };
    if target.is_empty() || target.contains('\\') {
        return Err(refused());
    }
    let mut walked: Vec<&std::ffi::OsStr> = relative
        .parent()
        .map(|parent| parent.iter().collect())
        .unwrap_or_default();
    for component in Path::new(target).components() {
        match component {
            Component::Normal(part) => walked.push(part),
            Component::CurDir => {}
            Component::ParentDir => {
                if walked.pop().is_none() {
                    return Err(refused());
                }
            }
            Component::RootDir | Component::Prefix(_) => return Err(refused()),
        }
    }
    Ok(())
}

/// Refuse a link target whose walk passes through a link already made -- see [`through_no_link`].
/// Run after [`link_stays_inside`], which has already refused every target that leaves the root on
/// paper, so the walk here never pops above it.
fn target_walks_through_no_link(
    into: &Path,
    relative: &Path,
    name: &str,
    target: &str,
) -> Result<(), String> {
    let mut walked: Vec<&std::ffi::OsStr> = relative
        .parent()
        .map(|parent| parent.iter().collect())
        .unwrap_or_default();
    for component in Path::new(target).components() {
        match component {
            Component::Normal(part) => {
                walked.push(part);
                through_no_link(into, &walked, name)?;
            }
            Component::ParentDir => {
                walked.pop();
            }
            _ => {}
        }
    }
    Ok(())
}

/// Verify the final on-disk link graph after extraction.
///
/// The per-entry virtual walk cannot account for a later symlink changing the meaning of an
/// earlier link. Canonicalizing each created link after the archive is complete catches that
/// reverse-order chain while preserving the existing support for links whose targets are extracted
/// later in the stream.
fn verify_links_inside(into: &Path) -> Result<(), String> {
    let root = into
        .canonicalize()
        .map_err(|err| format!("could not verify unpacked links: {err}"))?;
    let mut pending = vec![into.to_path_buf()];
    while let Some(directory) = pending.pop() {
        for entry in std::fs::read_dir(&directory)
            .map_err(|err| format!("could not verify unpacked links: {err}"))?
        {
            let entry = entry.map_err(|err| format!("could not verify unpacked links: {err}"))?;
            let path = entry.path();
            let metadata = std::fs::symlink_metadata(&path)
                .map_err(|err| format!("could not verify unpacked links: {err}"))?;
            if metadata.file_type().is_symlink() {
                let resolved = path.canonicalize().map_err(|err| {
                    format!("refusing an unpacked link that cannot be resolved: {err}")
                })?;
                if !resolved.starts_with(&root) {
                    return Err(
                        "refusing an unpacked link whose resolved target leaves the unpack root"
                            .into(),
                    );
                }
            } else if metadata.is_dir() {
                pending.push(path);
            }
        }
    }
    Ok(())
}

#[cfg(unix)]
fn create_link(at: &Path, target: &str, name: &str) -> Result<(), String> {
    std::os::unix::fs::symlink(target, at)
        .map_err(|err| format!("could not create the link \"{name}\": {err}"))
}

#[cfg(windows)]
fn create_link(at: &Path, target: &str, name: &str) -> Result<(), String> {
    // Windows needs to know at creation time whether the link points at a directory, and neither a
    // tar header nor a zip's content says -- so ask the target, in the cases where it is there yet.
    let resolved = at.parent().map(|parent| parent.join(target));
    // An archive spells the target with `/`, and Windows stores a symlink's target verbatim: a
    // relative one is resolved without translating `/`, so following `../lib/…` fails with
    // ERROR_INVALID_NAME (123) even though the link was created. `link_stays_inside` has already
    // refused any target containing `\`, so this rewrite cannot change which file is named.
    let target = target.replace('/', "\\");
    let made = if resolved.as_deref().is_some_and(|path| path.is_dir()) {
        std::os::windows::fs::symlink_dir(&target, at)
    } else {
        std::os::windows::fs::symlink_file(&target, at)
    };
    match made {
        Ok(()) => Ok(()),
        // ERROR_PRIVILEGE_NOT_HELD (1314): creating a symlink on Windows needs elevation or
        // Developer Mode, and an ordinary account has neither. Pass the entry over rather than fail:
        // the alternative is that the Node download cannot work at all on such a machine, over a
        // `bin/npm` shim nothing in this daemon resolves.
        //
        // The raw code is the load-bearing half of this guard, not tidiness beside the kind: Rust
        // maps 1314 to `ErrorKind::Uncategorized` (measured), so a "simplification" to the kind
        // alone would turn every unelevated Windows download into a hard failure.
        Err(err)
            if err.raw_os_error() == Some(1314)
                || err.kind() == std::io::ErrorKind::PermissionDenied =>
        {
            Ok(())
        }
        Err(err) => Err(format!("could not create the link \"{name}\": {err}")),
    }
}

#[cfg(not(any(unix, windows)))]
fn create_link(_at: &Path, _target: &str, _name: &str) -> Result<(), String> {
    Ok(())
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
        std::fs::create_dir_all(parent)
            .map_err(|err| format!("could not create the directory for \"{name}\": {err}"))?;
    }
    Ok(())
}

/// Copy at most `remaining` bytes, refusing rather than overrunning the cap.
fn copy_capped(
    from: &mut impl std::io::Read,
    to: &mut impl std::io::Write,
    remaining: u64,
    cap: u64,
    name: &str,
) -> Result<u64, String> {
    let mut limited = from.take(remaining.saturating_add(1));
    let copied = std::io::copy(&mut limited, to)
        .map_err(|err| format!("could not write \"{name}\": {err}"))?;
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

    use tar::EntryType::{Directory, Link, Regular, Symlink};

    /// The three files every plugin package has: the manifest, one contribution frame, one service.
    const FIXTURE: [(&str, &[u8]); 3] = [
        ("manifest.json", br#"{"id":"demo","version":"1.0.0"}"#),
        ("frame/a.html", b"<!doctype html><title>a</title>"),
        ("service/s.mjs", b"export const handled = true;\n"),
    ];

    fn fixture_bytes() -> u64 {
        FIXTURE
            .iter()
            .map(|(_, contents)| contents.len() as u64)
            .sum()
    }

    /// One tar entry, named by writing the header's name field rather than through `set_path`.
    ///
    /// `tar`'s own writer refuses a name containing `..` ("paths in archives must not have `..`"),
    /// and the fixtures need archives no *writer* would produce -- the archive under test came from
    /// somewhere else. So the name goes into the 100-byte GNU name field directly and the checksum
    /// is taken afterwards. A link's target has no such check (`copy_path_into` skips it when the
    /// field is a link name), so `set_link_name` carries `../..` and `/etc/passwd` unaltered.
    fn tar_header(name: &str, kind: tar::EntryType, body: &[u8]) -> tar::Header {
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(kind);
        header.set_mode(0o644);
        if matches!(kind, Symlink | Link) {
            header.set_size(0);
            header
                .set_link_name(std::str::from_utf8(body).unwrap())
                .unwrap();
        } else {
            header.set_size(body.len() as u64);
        }
        let field = &mut header.as_gnu_mut().unwrap().name;
        assert!(
            name.len() <= field.len(),
            "fixture name too long for one tar header"
        );
        field[..name.len()].copy_from_slice(name.as_bytes());
        header.set_cksum();
        header
    }

    /// A `.tar.gz` of `entries`. For a link entry the third field is its **target**, which is where
    /// a tar keeps it -- in the header, not in the entry's body.
    fn tar_gz(entries: &[(&str, tar::EntryType, &[u8])]) -> Vec<u8> {
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::fast(),
        ));
        for (name, kind, contents) in entries {
            let body: &[u8] = if matches!(*kind, Symlink | Link) {
                &[]
            } else {
                contents
            };
            builder
                .append(&tar_header(name, *kind, contents), body)
                .unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap()
    }

    fn zip_of(entries: &[(&str, &[u8])]) -> Vec<u8> {
        use std::io::Write as _;
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, contents) in entries {
            writer
                .start_file(*name, zip::write::SimpleFileOptions::default())
                .unwrap();
            writer.write_all(contents).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    /// A zip holding one entry under a hostile name, patched into the finished bytes.
    ///
    /// `zip`'s name normalizer (`zip::unstable::path_to_string`, which drops `..` and a drive
    /// prefix) is reached only by the `*_from_path` writers; `start_file` stores what it is given, so
    /// today it would keep `../escape`. That is a property of the *writer*, though, and it is
    /// platform-dependent where it applies -- while the archive under test came from somewhere else
    /// entirely. So the name is patched in afterwards rather than trusted to survive: it appears
    /// once in the local header and once in the central directory, and the placeholder is the same
    /// length, so no offset in the archive moves. The read-back below is what proves the fixture
    /// really carries the name, whatever the writer does with one in a later release.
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
        assert_eq!(
            patched, 2,
            "the name appears in the local header and in the central directory"
        );
        let stored = zip::ZipArchive::new(std::io::Cursor::new(bytes.clone()))
            .unwrap()
            .by_index(0)
            .unwrap()
            .name()
            .unwrap()
            .to_string();
        assert_eq!(stored, name, "the fixture really carries the hostile name");
        bytes
    }

    /// `files`, then one symlink entry last. A zip keeps a link's target as the entry's content.
    fn zip_with_symlink(files: &[(&str, &[u8])], name: &str, target: &str) -> Vec<u8> {
        use std::io::Write as _;
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (each, contents) in files {
            writer
                .start_file(*each, zip::write::SimpleFileOptions::default())
                .unwrap();
            writer.write_all(contents).unwrap();
        }
        writer
            .add_symlink(name, target, zip::write::SimpleFileOptions::default())
            .unwrap();
        let bytes = writer.finish().unwrap().into_inner();
        // Or every assertion about a symlink would pass for the wrong reason.
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes.clone())).unwrap();
        let last = archive.len() - 1;
        let mode = archive.by_index(last).unwrap().unix_mode();
        assert_eq!(
            mode.map(|mode| mode & 0o170000),
            Some(0o120000),
            "the fixture is marked as a symlink"
        );
        bytes
    }

    /// Every path under `root`, relative and `/`-separated, directories with a trailing slash.
    fn tree(root: &Path) -> BTreeSet<String> {
        fn walk(dir: &Path, prefix: &str, found: &mut BTreeSet<String>) {
            let mut entries: Vec<_> = std::fs::read_dir(dir)
                .unwrap()
                .map(Result::unwrap)
                .collect();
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
        let tarred: Vec<_> = FIXTURE
            .iter()
            .map(|(name, contents)| (*name, Regular, *contents))
            .collect();
        let zipped: Vec<_> = FIXTURE
            .iter()
            .map(|(name, contents)| (*name, *contents))
            .collect();

        let from_tar = temp.path().join("from-tar");
        let from_zip = temp.path().join("from-zip");
        let written_tar = unpack_archive(
            &tar_gz(&tarred),
            ArchiveKind::TarGz,
            &from_tar,
            MAX_UNPACKED_BYTES,
        )
        .unwrap();
        let written_zip = unpack_archive(
            &zip_of(&zipped),
            ArchiveKind::Zip,
            &from_zip,
            MAX_UNPACKED_BYTES,
        )
        .unwrap();

        assert_eq!(written_tar, fixture_bytes());
        assert_eq!(written_zip, fixture_bytes());
        assert_eq!(
            tree(&from_tar),
            set([
                "frame/",
                "frame/a.html",
                "manifest.json",
                "service/",
                "service/s.mjs"
            ])
        );
        assert_eq!(
            tree(&from_zip),
            tree(&from_tar),
            "the two formats agree on this platform"
        );
        for (name, contents) in FIXTURE {
            assert_eq!(
                std::fs::read(from_tar.join(name)).unwrap(),
                contents,
                "{name} from the tarball"
            );
            assert_eq!(
                std::fs::read(from_zip.join(name)).unwrap(),
                contents,
                "{name} from the zip"
            );
        }
    }

    #[test]
    fn a_tar_entry_that_climbs_out_is_refused_and_nothing_lands_outside() {
        let temp = tempfile::tempdir().unwrap();
        let into = temp.path().join("into");
        let bytes = tar_gz(&[
            ("manifest.json", Regular, b"{}"),
            ("../escape", Regular, b"owned"),
        ]);

        let err =
            unpack_archive(&bytes, ArchiveKind::TarGz, &into, MAX_UNPACKED_BYTES).unwrap_err();

        assert!(
            err.contains("../escape"),
            "the refusal names the entry: {err}"
        );
        assert!(
            !err.contains(&into.display().to_string()),
            "the refusal does not leak the target path: {err}"
        );
        assert_eq!(
            tree(temp.path()),
            set(["into/", "into/manifest.json"]),
            "nothing was written beside the target"
        );
    }

    /// `tar -czf x.tgz .` writes `./` as its first entry. `inside` drops `.` components, so that
    /// entry has no ordinary component left, and the empty result is refused rather than read as
    /// "the root, which is fine" — which refuses the whole archive.
    ///
    /// This is the Rust half of a cross-language invariant, and until this case it was pinned only
    /// from *outside* the crate that implements it: the Go twin
    /// (`TestUnpackInMemoryRefusesARootEntryExactlyAsTheDaemonDoes`, which names this function) and
    /// one `cadre-cli` publish test. A refactor of `inside` that let an empty result through passed
    /// every test in this file.
    #[test]
    fn a_root_entry_is_refused_in_both_formats() {
        let cases: [(ArchiveKind, Vec<u8>); 2] = [
            (
                ArchiveKind::TarGz,
                tar_gz(&[("./", Directory, b""), ("manifest.json", Regular, b"{}")]),
            ),
            (ArchiveKind::Zip, zip_of(&[("./", b"owned")])),
        ];
        for (kind, bytes) in cases {
            let temp = tempfile::tempdir().unwrap();
            let into = temp.path().join("into");

            let err = unpack_archive(&bytes, kind, &into, MAX_UNPACKED_BYTES).unwrap_err();

            assert!(
                err.contains("./"),
                "{kind:?}: the refusal names the entry: {err}"
            );
            // The root entry is the archive's first, so the refusal lands before any content does:
            // the target directory exists and is empty. `manifest.json` sits behind `./` in the
            // tarball precisely so that a run which got past the root entry would show up here.
            assert_eq!(
                tree(temp.path()),
                set(["into/"]),
                "{kind:?}: no entry was written"
            );
        }
    }

    #[test]
    fn a_zip_entry_that_climbs_out_or_is_absolute_is_refused_and_nothing_lands_outside() {
        for name in ["../escape", "/abs", "C:\\abs"] {
            let temp = tempfile::tempdir().unwrap();
            let into = temp.path().join("into");
            let bytes = zip_with_raw_name(name, b"owned");

            let err =
                unpack_archive(&bytes, ArchiveKind::Zip, &into, MAX_UNPACKED_BYTES).unwrap_err();

            assert!(err.contains(name), "the refusal names the entry: {err}");
            assert_eq!(
                tree(temp.path()),
                set(["into/"]),
                "{name}: nothing was written beside the target"
            );
        }
    }

    #[test]
    fn a_tar_symlink_or_hard_link_is_refused_by_name() {
        for (kind, named) in [(Symlink, "symlink"), (Link, "hard link")] {
            let temp = tempfile::tempdir().unwrap();
            let into = temp.path().join("into");
            let bytes = tar_gz(&[
                ("manifest.json", Regular, b"{}"),
                ("shortcut", kind, b"manifest.json"),
            ]);

            let err =
                unpack_archive(&bytes, ArchiveKind::TarGz, &into, MAX_UNPACKED_BYTES).unwrap_err();

            assert!(
                err.contains(named),
                "{kind:?} is refused as a {named}: {err}"
            );
            assert!(
                err.contains("shortcut"),
                "{kind:?}: the refusal names the entry: {err}"
            );
            assert_eq!(
                tree(&into),
                set(["manifest.json"]),
                "{kind:?}: no link was created"
            );
        }
    }

    #[test]
    fn a_zip_symlink_is_refused_by_name() {
        let temp = tempfile::tempdir().unwrap();
        let into = temp.path().join("into");
        let bytes = zip_with_symlink(&[], "shortcut", "manifest.json");

        let err = unpack_archive(&bytes, ArchiveKind::Zip, &into, MAX_UNPACKED_BYTES).unwrap_err();

        assert!(err.contains("symlink"), "{err}");
        assert!(
            err.contains("shortcut"),
            "the refusal names the entry: {err}"
        );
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
        assert!(
            err.contains("64 bytes"),
            "the refusal says what the cap was: {err}"
        );

        let err = unpack_archive(
            &zip_of(&[("manifest.json", big.as_slice())]),
            ArchiveKind::Zip,
            &temp.path().join("zip"),
            64,
        )
        .unwrap_err();
        assert!(
            err.contains("64 bytes"),
            "the refusal says what the cap was: {err}"
        );
    }

    #[test]
    fn a_package_that_exactly_fills_the_cap_is_unpacked() {
        let temp = tempfile::tempdir().unwrap();
        let tarred: Vec<_> = FIXTURE
            .iter()
            .map(|(name, contents)| (*name, Regular, *contents))
            .collect();

        let written = unpack_archive(
            &tar_gz(&tarred),
            ArchiveKind::TarGz,
            temp.path(),
            fixture_bytes(),
        )
        .unwrap();

        assert_eq!(written, fixture_bytes());
    }

    /// The target `bin/npm` has in nodejs.org's Unix tarball, relative to `bin/`.
    const NPM_TARGET: &str = "../lib/node_modules/npm/bin/npm-cli.js";

    /// The runtime's shape, in whichever format that platform's archive uses.
    fn runtime_archive(kind: ArchiveKind, link_target: &str) -> Vec<u8> {
        let files: [(&str, &[u8]); 2] = [
            ("bin/node", b"binary"),
            ("lib/node_modules/npm/bin/npm-cli.js", b"cli"),
        ];
        match kind {
            ArchiveKind::TarGz => {
                let mut entries: Vec<(&str, tar::EntryType, &[u8])> = files
                    .iter()
                    .map(|(name, contents)| (*name, Regular, *contents))
                    .collect();
                entries.push(("bin/npm", Symlink, link_target.as_bytes()));
                // A hard link, to prove `Create` passes over one rather than making it.
                entries.push(("bin/dup", Link, b"bin/node"));
                tar_gz(&entries)
            }
            ArchiveKind::Zip => zip_with_symlink(&files, "bin/npm", link_target),
        }
    }

    #[test]
    fn a_managed_runtimes_npm_symlink_is_created_or_passed_over_where_the_platform_refuses() {
        for kind in [ArchiveKind::TarGz, ArchiveKind::Zip] {
            let temp = tempfile::tempdir().unwrap();
            let into = temp.path().join("into");

            let written = unpack_archive_with(
                &runtime_archive(kind, NPM_TARGET),
                kind,
                &into,
                MAX_UNPACKED_BYTES,
                LinkPolicy::Create,
            )
            .unwrap();

            assert_eq!(
                written, 9,
                "{kind:?}: the two files; a link is not bytes written"
            );
            assert_eq!(
                std::fs::read(into.join("bin/node")).unwrap(),
                b"binary",
                "{kind:?}"
            );
            assert!(
                !into.join("bin/dup").exists(),
                "{kind:?}: a hard link is passed over, not made"
            );
            let link = into.join("bin/npm");
            // A disjunction rather than a `#[cfg]`, on purpose. Creating a symlink on Windows needs
            // elevation or Developer Mode, and this account has neither -- the same missing privilege
            // that reddens two `gear_zero_sync` mode tests here -- so the unpacker passes the entry
            // over instead of failing (measured: `ERROR_PRIVILEGE_NOT_HELD`, 1314, is the branch this
            // machine takes; Unix CI takes the other one). `#[cfg(unix)]`-ing the case away would
            // stop testing the creation path on every platform that actually has it, which is the
            // half worth testing.
            // Except on Unix, where there is no privilege to be missing: the link *must* be there, or
            // the disjunction would let a regression that stopped creating links pass by falling into
            // the branch below -- which asserts only that the rest of the archive arrived, and would
            // still be true. This is the platform the creation path is actually tested on.
            #[cfg(unix)]
            assert!(
                link.symlink_metadata().is_ok(),
                "{kind:?}: a platform that can create links has to have created one"
            );
            if let Ok(metadata) = link.symlink_metadata() {
                assert!(
                    metadata.file_type().is_symlink(),
                    "{kind:?}: created as a link, not as a copy"
                );
                assert_eq!(
                    std::fs::read(&link).unwrap(),
                    b"cli",
                    "{kind:?}: the link resolves to npm-cli.js"
                );
            } else {
                assert_eq!(
                    std::fs::read(into.join("lib/node_modules/npm/bin/npm-cli.js")).unwrap(),
                    b"cli",
                    "{kind:?}: the link was passed over and the rest of the archive is there"
                );
            }
        }
    }

    #[test]
    fn a_link_whose_target_leads_out_of_the_root_is_refused_and_nothing_is_written() {
        // Counted from `bin/npm`: two `..` reach the root and the third leaves it. (`../outside` is
        // *inside* -- it is `into/outside` -- which is why the escaping case needs one more.)
        for target in ["../../outside", "/etc/passwd", "bin/../../../outside"] {
            for kind in [ArchiveKind::TarGz, ArchiveKind::Zip] {
                let temp = tempfile::tempdir().unwrap();
                let into = temp.path().join("into");
                let bytes = match kind {
                    // The link first, so that "nothing was written" is the whole tree.
                    ArchiveKind::TarGz => tar_gz(&[("bin/npm", Symlink, target.as_bytes())]),
                    ArchiveKind::Zip => zip_with_symlink(&[], "bin/npm", target),
                };

                let err = unpack_archive_with(
                    &bytes,
                    kind,
                    &into,
                    MAX_UNPACKED_BYTES,
                    LinkPolicy::Create,
                )
                .unwrap_err();

                assert!(
                    err.contains("bin/npm"),
                    "{kind:?} {target}: the refusal names the entry: {err}"
                );
                assert!(
                    err.contains(target),
                    "{kind:?} {target}: the refusal names the target: {err}"
                );
                assert!(
                    !err.contains(&into.display().to_string()),
                    "{kind:?}: no target path in the refusal: {err}"
                );
                assert_eq!(
                    tree(temp.path()),
                    set(["into/"]),
                    "{kind:?} {target}: nothing was written"
                );
            }
        }

        // And `Create` does not soften what an entry *name* may be.
        let temp = tempfile::tempdir().unwrap();
        let into = temp.path().join("into");
        let escaping = tar_gz(&[("../escape", Regular, b"owned")]);
        let err = unpack_archive_with(
            &escaping,
            ArchiveKind::TarGz,
            &into,
            MAX_UNPACKED_BYTES,
            LinkPolicy::Create,
        )
        .unwrap_err();
        assert!(err.contains("../escape"), "{err}");
        assert_eq!(tree(temp.path()), set(["into/"]));
    }

    /// Links that are each inside on paper and outside together: `a/b` is the root, so `a/b/..` is
    /// the root's parent on disk while a lexical walk reads it as `a/`. `tar`'s own `unpack`, which
    /// this replaced for the runtime download, refused the write that followed; so must this.
    #[cfg(unix)]
    #[test]
    fn a_chain_of_links_cannot_carry_a_write_out_of_the_root() {
        let temp = tempfile::tempdir().unwrap();
        let into = temp.path().join("into");
        let bytes = tar_gz(&[
            ("a/", Directory, b""),
            ("a/b", Symlink, b".."),
            ("c", Symlink, b"a/b/.."),
            ("c/pwn", Regular, b"owned"),
        ]);

        let result = unpack_archive_with(
            &bytes,
            ArchiveKind::TarGz,
            &into,
            MAX_UNPACKED_BYTES,
            LinkPolicy::Create,
        );

        assert!(result.is_err(), "the chain must be refused: {result:?}");
        assert!(
            !temp.path().join("pwn").exists(),
            "nothing was written outside the root"
        );

        // The write guard on its own: a link that stays inside is made, but nothing is written
        // through it -- neither under it nor at its name.
        for through in ["d/x", "d"] {
            let temp = tempfile::tempdir().unwrap();
            let into = temp.path().join("into");
            let bytes = tar_gz(&[
                ("a/", Directory, b""),
                ("d", Symlink, b"a"),
                (through, Regular, b"x"),
            ]);
            let err = unpack_archive_with(
                &bytes,
                ArchiveKind::TarGz,
                &into,
                MAX_UNPACKED_BYTES,
                LinkPolicy::Create,
            )
            .unwrap_err();
            assert!(err.contains("through a link"), "{through}: {err}");
            assert!(
                !into.join("a/x").exists(),
                "{through}: nothing written through the link"
            );
        }
    }

    /// A later link can change the meaning of an earlier link, so validation must inspect the
    /// completed graph rather than only links that already existed at each entry.
    #[cfg(unix)]
    #[test]
    fn reverse_order_link_chain_cannot_resolve_outside_the_root() {
        let temp = tempfile::tempdir().unwrap();
        let into = temp.path().join("into");
        let bytes = tar_gz(&[
            ("d1/d2", Directory, b""),
            ("d1/d2/escape", Symlink, b"../../d1/pivot/.."),
            ("d1/pivot", Symlink, b".."),
        ]);

        let result = unpack_archive_with(
            &bytes,
            ArchiveKind::TarGz,
            &into,
            MAX_UNPACKED_BYTES,
            LinkPolicy::Create,
        );

        assert!(
            result.is_err(),
            "the reverse chain must be refused: {result:?}"
        );
    }

    #[test]
    fn detect_reads_the_bytes_first_and_the_extension_second() {
        let gzip = [0x1f, 0x8b, 0x08, 0x00];
        let pk = *b"PK\x03\x04";

        assert_eq!(
            ArchiveKind::detect(Path::new("p.tgz"), &[]),
            Some(ArchiveKind::TarGz)
        );
        assert_eq!(
            ArchiveKind::detect(Path::new("p.tar.gz"), &[]),
            Some(ArchiveKind::TarGz)
        );
        assert_eq!(
            ArchiveKind::detect(Path::new("p.ZIP"), &[]),
            Some(ArchiveKind::Zip)
        );
        assert_eq!(
            ArchiveKind::detect(Path::new("no-extension"), &gzip),
            Some(ArchiveKind::TarGz)
        );
        assert_eq!(
            ArchiveKind::detect(Path::new("no-extension"), &pk),
            Some(ArchiveKind::Zip)
        );
        assert_eq!(ArchiveKind::detect(Path::new("p.tar.bz2"), b"BZh9"), None);
        assert_eq!(ArchiveKind::detect(Path::new("p.txt"), &[]), None);

        // A file *named* `.zip` whose bytes are gzip is a tarball: the bytes are what the decoder
        // has to parse, and the name is metadata whoever handed us the archive chose.
        assert_eq!(
            ArchiveKind::detect(Path::new("mislabelled.zip"), &gzip),
            Some(ArchiveKind::TarGz)
        );
        assert_eq!(
            ArchiveKind::detect(Path::new("mislabelled.tar.gz"), &pk),
            Some(ArchiveKind::Zip)
        );
    }
}
