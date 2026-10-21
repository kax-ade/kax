//! The structured failure shape, and the two ways of producing one.
//!
//! A reply carries both the flattened legacy string and [`cadre_protocol::generated::FsError`],
//! because the client's errno → `FileSystemProviderError` mapping keys on exactly the symbolic
//! `code` strings and until the structured field existed it had to re-guess them out of the flat
//! text. `code` is therefore passed through verbatim, never re-spelled.

use std::io;

use cadre_protocol::generated::FsError;

/// Why CADRE refused. Set on [`FsError::denied`]; its presence is what makes a refusal
/// distinguishable from a miss.
///
/// The list is `FS_DENIAL_REASONS` from `packages/protocol/src/fs.ts`. It is an enum here rather
/// than the artifact's `Option<String>` because every one of these is produced by this crate and
/// a typo would be a silently unrecognised refusal on the client.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum FsDenialReason {
    OutsideRoots,
    SymlinkEscape,
    ReadOnlyRole,
    NoRole,
    NoPolicy,
    NoBinaryChannel,
    TooLarge,
    TooManyRequests,
    Incomplete,
    /// `fs.openNative` from a caller that is not on this machine.
    NotLocal,
    /// `fs.openNative` `open` of a file that opening would run, without the person's confirmation.
    Executable,
}

impl FsDenialReason {
    /// The wire spelling.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OutsideRoots => "outside-roots",
            Self::SymlinkEscape => "symlink-escape",
            Self::ReadOnlyRole => "read-only-role",
            Self::NoRole => "no-role",
            Self::NoPolicy => "no-policy",
            Self::NoBinaryChannel => "no-binary-channel",
            Self::TooLarge => "too-large",
            Self::TooManyRequests => "too-many-requests",
            Self::Incomplete => "incomplete",
            Self::NotLocal => "not-local",
            Self::Executable => "executable",
        }
    }

    /// Fixed text, so a denial reveals nothing about what is or is not there.
    ///
    /// `SymlinkEscape` deliberately shares `OutsideRoots`' wording. The distinction is real and
    /// worth having in the reason code for logs, but spelling it out in the message would tell a
    /// caller that a link exists at a path it is not allowed to see. Pinned by
    /// `symlink_escape_is_worded_exactly_like_outside_roots`.
    #[must_use]
    pub fn message(self) -> &'static str {
        match self {
            Self::OutsideRoots | Self::SymlinkEscape => {
                "path is not inside any root granted to this caller"
            }
            Self::ReadOnlyRole => "this caller's role is read-only",
            Self::NoRole => "this caller has no role on this machine",
            Self::NoPolicy => "this daemon has no filesystem policy configured",
            Self::NoBinaryChannel => "this transport cannot carry file content",
            Self::TooLarge => "payload exceeds this daemon's limit",
            Self::TooManyRequests => "too many bulk transfers in flight for this caller",
            Self::Incomplete => "the content of this write never arrived in full",
            Self::NotLocal => "only a client on this machine can open its files in other programs",
            Self::Executable => "opening this file with its default program would run it",
        }
    }
}

/// A refusal. `code` defaults to `EACCES`; the byte-ceiling and timeout refusals override it with
/// the errno a filesystem would have used, because the client's mapping keys on that.
#[must_use]
pub fn fs_denial(reason: FsDenialReason, path: Option<&str>, code: &str) -> FsError {
    FsError {
        code: code.to_string(),
        message: reason.message().to_string(),
        denied: Some(reason.as_str().to_owned().into()),
        path: path.map(str::to_string),
        errno: None,
        syscall: None,
    }
}

/// [`fs_denial`] with the `EACCES` every access refusal uses.
#[must_use]
pub fn denial(reason: FsDenialReason, path: &str) -> FsError {
    fs_denial(reason, Some(path), "EACCES")
}

/// A failure that is *not* a refusal: no `denied`, so the client renders it as the filesystem
/// error it is.
#[must_use]
pub fn errno(code: &str, message: impl Into<String>, path: &str) -> FsError {
    FsError {
        code: code.to_string(),
        message: message.into(),
        denied: None,
        path: Some(path.to_string()),
        errno: None,
        syscall: None,
    }
}

/// Translate an `io::Error` into the structured shape, in the spelling the client's mapping
/// expects.
///
/// # Where this cannot be as good as Node
///
/// Node hands the daemon `err.code` — the symbolic errno — for free. Rust's `io::Error` exposes
/// `raw_os_error()` (a *platform* number: errno on Unix, a Win32 code on Windows) and an
/// `ErrorKind`, and the two carry different amounts of information depending on the host. So the
/// mapping goes through `ErrorKind` first, which is portable and covers everything the tests
/// assert, and falls back to the raw code for the handful of cases `ErrorKind` still lumps into
/// `Uncategorized` (`ENOTEMPTY` is the one that matters — a non-empty `rmdir` is a distinct answer
/// the client seam calls out by name).
///
/// `syscall` is set by the caller, because `io::Error` does not carry one and the client's error
/// rendering uses it. `errno` carries the raw platform number when there is one, which is *not*
/// the same field Node fills (Node's is the negative libuv errno); it is documented on the wire as
/// advisory and no consumer branches on it.
#[must_use]
pub fn fs_error_from(err: &io::Error, path: &str, syscall: &str) -> FsError {
    FsError {
        code: errno_code(err).to_string(),
        message: format!("{}: {err}, {syscall} '{path}'", errno_code(err)),
        denied: None,
        path: Some(path.to_string()),
        errno: err.raw_os_error().map(i64::from),
        syscall: Some(syscall.to_string()),
    }
}

/// The symbolic errno the client's mapping keys on.
fn errno_code(err: &io::Error) -> &'static str {
    use io::ErrorKind as K;
    match err.kind() {
        K::NotFound => "ENOENT",
        K::PermissionDenied => "EACCES",
        K::AlreadyExists => "EEXIST",
        K::InvalidInput | K::InvalidData => "EINVAL",
        K::IsADirectory => "EISDIR",
        K::NotADirectory => "ENOTDIR",
        K::DirectoryNotEmpty => "ENOTEMPTY",
        K::TimedOut => "ETIMEDOUT",
        K::FileTooLarge => "EFBIG",
        K::ReadOnlyFilesystem => "EROFS",
        K::CrossesDevices => "EXDEV",
        K::TooManyLinks => "EMLINK",
        _ => raw_errno_code(err),
    }
}

/// Second pass for the kinds `ErrorKind` still reports as `Uncategorized`.
///
/// Windows and Unix are separate because the numbers are: `ERROR_DIR_NOT_EMPTY` is 145 on Windows
/// and `ENOTEMPTY` is 39 on Linux / 66 on macOS, and a single table would quietly answer for the
/// wrong platform.
#[cfg(windows)]
fn raw_errno_code(err: &io::Error) -> &'static str {
    match err.raw_os_error() {
        Some(145) => "ENOTEMPTY",   // ERROR_DIR_NOT_EMPTY
        Some(267) => "ENOTDIR",     // ERROR_DIRECTORY
        Some(2 | 3) => "ENOENT",    // ERROR_FILE_NOT_FOUND / ERROR_PATH_NOT_FOUND
        Some(5) => "EACCES",        // ERROR_ACCESS_DENIED
        Some(80 | 183) => "EEXIST", // ERROR_FILE_EXISTS / ERROR_ALREADY_EXISTS
        Some(87 | 123) => "EINVAL", // ERROR_INVALID_PARAMETER / ERROR_INVALID_NAME
        _ => "EUNKNOWN",
    }
}

#[cfg(not(windows))]
fn raw_errno_code(err: &io::Error) -> &'static str {
    match err.raw_os_error() {
        Some(libc_enotempty) if libc_enotempty == 39 || libc_enotempty == 66 => "ENOTEMPTY",
        Some(21) => "EISDIR",
        Some(20) => "ENOTDIR",
        _ => "EUNKNOWN",
    }
}

/// The one-line form, for logs and for the `error` string that predates the structured shape.
#[must_use]
pub fn flatten(error: &FsError) -> String {
    if error.message.starts_with(&error.code) {
        error.message.clone()
    } else {
        format!("{} {}", error.code, error.message)
            .trim()
            .to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn symlink_escape_is_worded_exactly_like_outside_roots() {
        // The property that keeps a denial from being an existence oracle for links. If these ever
        // differ, a caller can tell "there is a link here that I may not follow" from "there is
        // nothing here", which is exactly the leak the shared wording prevents.
        assert_eq!(
            FsDenialReason::SymlinkEscape.message(),
            FsDenialReason::OutsideRoots.message()
        );
        assert_ne!(
            FsDenialReason::SymlinkEscape.as_str(),
            FsDenialReason::OutsideRoots.as_str()
        );
    }

    #[test]
    fn a_denial_is_never_enoent() {
        // "Outside every root" must not be distinguishable from "outside every root and also
        // absent". `EACCES` plus a `denied` reason is what makes that true.
        let e = denial(FsDenialReason::OutsideRoots, "/x");
        assert_eq!(e.code, "EACCES");
        assert_eq!(
            e.denied
                .as_ref()
                .map(cadre_protocol::generated::FsDenialReason::as_str),
            Some("outside-roots")
        );
        assert_ne!(e.code, "ENOENT");
    }

    #[test]
    fn flatten_does_not_double_the_code() {
        let with = errno("ENOENT", "ENOENT: no such file or directory", "/x");
        assert_eq!(flatten(&with), "ENOENT: no such file or directory");
        let without = denial(FsDenialReason::NoRole, "/x");
        assert!(flatten(&without).starts_with("EACCES "));
    }

    #[test]
    fn io_errors_map_to_the_symbolic_codes_the_client_keys_on() {
        let cases = [
            (io::ErrorKind::NotFound, "ENOENT"),
            (io::ErrorKind::PermissionDenied, "EACCES"),
            (io::ErrorKind::AlreadyExists, "EEXIST"),
            (io::ErrorKind::InvalidInput, "EINVAL"),
        ];
        for (kind, code) in cases {
            let e = fs_error_from(&io::Error::new(kind, "x"), "/p", "open");
            assert_eq!(e.code, code);
            assert_eq!(e.syscall.as_deref(), Some("open"));
            assert!(e.denied.is_none(), "a filesystem error is not a refusal");
        }
    }

    #[test]
    fn an_unrecognised_platform_error_is_eunknown_not_a_guess() {
        let e = fs_error_from(&io::Error::other("mystery"), "/p", "open");
        assert_eq!(e.code, "EUNKNOWN");
    }
}
