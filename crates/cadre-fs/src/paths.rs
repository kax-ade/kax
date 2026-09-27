//! Pure path arithmetic: the textual containment rule, and the platform-shaped helpers around it.
//!
//! # Where this lives, and why it is not in `cadre-protocol`
//!
//! [`normalize_path`] and [`is_under_root`] are ports of `packages/protocol/src/paths.ts` — the
//! *shared* home of the rule, imported by both the enforcing daemon and the advisory client copy.
//! The Rust `cadre-protocol` crate is generated verbatim from the committed JSON Schema artifact
//! and has no room for a hand-written helper (`tests/generated_fresh.rs` re-runs the generator and
//! byte-compares, so anything hand-added there fails the suite). So the port lands here, in the
//! only crate that consumes it, and this module's tests are what keep it in step with the
//! TypeScript.
//!
//! # The one thing to understand about `normalize_path`
//!
//! It is **not** `std::path`. It is a string transform that treats `\` and `/` as interchangeable
//! separators on every platform, recognises a `C:`-style drive prefix on every platform, and
//! collapses `.`/`..` lexically. That is deliberate and inherited: the same rule runs in a browser
//! bundle where `std::path`'s Windows/POSIX split does not exist, and the daemon must not be able
//! to disagree with the client about whether a path escapes.
//!
//! It has one consequence worth stating out loud. On POSIX, a file whose *name* legitimately
//! contains a backslash — `evil\..\..\etc` is a perfectly legal single filename on Linux — is
//! split into components it does not have. That direction is safe (the rule sees an escape where
//! the kernel sees a filename, so it refuses something it could have allowed) and it is pinned by
//! `posix_backslash_in_a_filename_is_refused_not_traversed`.
//!
//! # Rust vs Node, measured on this machine
//!
//! `examples/winpath-probe.rs` is the measurement, re-runnable; these are its answers, and they
//! are the reason the containment rule is sound on Windows without emulating Win32 normalisation:
//!
//! | spelling                        | Node `fs.readFileSync` | Rust `fs::read_to_string` |
//! |---------------------------------|------------------------|---------------------------|
//! | `root\..\elsewhere\secret.txt`  | reads it               | reads it                  |
//! | `root\.. \elsewhere\secret.txt` | ENOENT                 | NotFound                  |
//! | `root\...\elsewhere\secret.txt` | ENOENT                 | NotFound                  |
//! | `root\a\in.txt ` (trailing sp)  | ENOENT                 | **reads `in.txt`**        |
//! | `root\a\in.txt.` (trailing dot) | ENOENT                 | **reads `in.txt`**        |
//! | `root.\a\in.txt` (dot on a dir) | ENOENT                 | **reads `in.txt`**        |
//!
//! Two things follow. First, **neither runtime turns a non-`..` component into a traversal**:
//! `.. `, `...` and `. ` are ordinary names to both, so lexical `..`-collapsing is not
//! under-approximating what the syscall will do, and the class of evasion that would have been a
//! hole is simply not there. Second, **Rust and Node disagree** about trailing dots and spaces:
//! Rust's `std::fs` goes through `CreateFileW`'s Win32 normalisation and strips them, Node's
//! libuv path does not. That difference can only *shorten a component name*, never introduce a
//! `..`, so it cannot move a path out of a root — it can only alias one in-root name onto another
//! in-root name. Pinned by `windows_trailing_dot_aliasing_stays_inside_the_root`.

use std::fmt;

/// Which platform's spelling rules to apply. Mirrors `FsManagerDeps.platform`, which is already
/// an injected dependency in the TypeScript — this is not a new knob, it is that one made
/// type-safe, and it is what lets the POSIX rules be tested on a Windows box and vice versa.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Flavor {
    Windows,
    Posix,
}

impl Flavor {
    /// The flavor of the machine this daemon is running on.
    #[must_use]
    pub fn host() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else {
            Self::Posix
        }
    }

    /// `"win32"` and friends, as `process.platform` spells them. Accepts anything, because the
    /// TypeScript's `platform` field is a free-form string and only ever tests it against
    /// `"win32"`.
    #[must_use]
    pub fn from_platform(platform: &str) -> Self {
        if platform == "win32" {
            Self::Windows
        } else {
            Self::Posix
        }
    }

    /// The native separator. `\` on Windows, `/` elsewhere.
    #[must_use]
    pub fn separator(self) -> char {
        match self {
            Self::Windows => '\\',
            Self::Posix => '/',
        }
    }
}

impl fmt::Display for Flavor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Windows => "win32",
            Self::Posix => "posix",
        })
    }
}

/// What a caller-supplied path is, before anything touches the filesystem.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PathKind {
    /// Fully qualified: a drive + separator, a UNC share, or a leading `/`.
    Absolute,
    /// Anything that would need a base to mean something — including `C:foo`, which names a
    /// location relative to the process's *per-drive* current directory.
    Relative,
    /// Spelled in a form whose whole purpose is to bypass the normalisation this module reasons
    /// about. The `&'static str` is the phrase for the error message.
    Unsupported(&'static str),
}

/// Classify a caller-supplied path.
///
/// # Deliberate divergence from Node, in the fail-closed direction
///
/// Two spellings that `path.win32.isAbsolute` calls absolute are [`PathKind::Relative`] or
/// [`PathKind::Unsupported`] here:
///
/// - **`\root\x` — rooted, no drive.** Node calls it absolute, and `path.resolve` then binds it to
///   whatever drive the daemon's *process working directory* happens to be on. That is a caller
///   getting a path it did not ask for, decided by daemon state it cannot see, and the echoed
///   reply would carry that drive letter back out. Rust's own `Path::is_absolute` already says
///   false. Refusing it means the root-scoped operations never consult the process cwd at all,
///   which is a property worth having outright rather than by argument.
/// - **`\\?\C:\x` and `\\.\PhysicalDrive0` — verbatim and device paths.** `\\?\` exists precisely
///   to switch off the normalisation everything below reasons about: under it, `..` is a literal
///   directory name and trailing dots survive. An authorizer whose containment argument is lexical
///   cannot make a promise about a path defined by having different lexical semantics. Node's
///   copy happens to end up refusing these too — `normalize_path` turns the prefix into a `/?/`
///   component that is under no root — but by accident rather than by decision, and only for as
///   long as no grant is ever spelled that way.
///
/// Neither refusal costs a real client anything: every path a client has comes from `fs.roots` or
/// `fs.listDir`, which emit fully qualified drive or UNC paths.
#[must_use]
pub fn classify(flavor: Flavor, path: &str) -> PathKind {
    match flavor {
        Flavor::Posix => {
            if path.starts_with('/') {
                PathKind::Absolute
            } else {
                PathKind::Relative
            }
        }
        Flavor::Windows => classify_windows(path),
    }
}

fn classify_windows(path: &str) -> PathKind {
    let b = path.as_bytes();
    let sep = |i: usize| matches!(b.get(i), Some(b'\\' | b'/'));
    // `\\?\`, `\\.\`, and the `\\?\UNC\...` family. Checked before UNC, since they are spelled
    // the same way for the first two bytes.
    if sep(0) && sep(1) && matches!(b.get(2), Some(b'?' | b'.')) && sep(3) {
        return PathKind::Unsupported("verbatim and device paths are not accepted");
    }
    // `C:\x`, `c:/x`. A bare `C:x` is drive-*relative* and falls through.
    if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && sep(2) {
        return PathKind::Absolute;
    }
    // `\\server\share\...`. The share component must be present: `\\server` alone names no
    // location, and `\\` alone is not a path.
    if sep(0) && sep(1) {
        let rest = &path[2..];
        let mut parts = rest.split(['\\', '/']).filter(|s| !s.is_empty());
        if parts.next().is_some() && parts.next().is_some() {
            return PathKind::Absolute;
        }
        return PathKind::Unsupported("a UNC path must name a server and a share");
    }
    PathKind::Relative
}

/// Collapse `.`/`..`/duplicate separators and convert `\` to `/`.
///
/// A faithful port of `normalizePath` (`packages/protocol/src/paths.ts:25`), including the part
/// that looks like a bug and is not: **leading `..` segments survive**. A relative path that
/// climbs above its own base cannot be resolved without knowing the base, and dropping the `..`
/// would turn an escape into an innocuous-looking path that then passes containment.
#[must_use]
pub fn normalize_path(p: &str) -> String {
    let slashed: String = p.chars().map(|c| if c == '\\' { '/' } else { c }).collect();
    let drive_len = drive_prefix_len(&slashed);
    let drive = &slashed[..drive_len];
    let body = &slashed[drive_len..];
    let is_abs = body.starts_with('/');

    let mut out: Vec<&str> = Vec::new();
    for seg in body.split('/') {
        match seg {
            "" | "." => continue,
            ".." => {
                // `out` empty, or already climbing: keep climbing. Otherwise pop.
                if out.last().is_none_or(|last| *last == "..") {
                    out.push("..");
                } else {
                    out.pop();
                }
            }
            other => out.push(other),
        }
    }
    let mut result = String::with_capacity(slashed.len());
    result.push_str(drive);
    if is_abs {
        result.push('/');
    }
    result.push_str(&out.join("/"));
    result
}

/// Length of a leading `C:`-style drive prefix, on any platform. `/^[a-zA-Z]:/`.
fn drive_prefix_len(slashed: &str) -> usize {
    let b = slashed.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        2
    } else {
        0
    }
}

/// True when `path` is `root` itself or lies beneath it.
///
/// The separator is appended before the prefix test on purpose: a bare `starts_with` accepts
/// `/srv/project-secrets` as being under `/srv/project`. Pinned by
/// `sibling_sharing_the_roots_prefix_is_not_under_it`.
///
/// **Case-sensitive, on every platform, including Windows.** That is a decision and not an
/// oversight; see the module test `windows_case_difference_is_refused_not_folded` for the
/// argument. Briefly: folding case would be more convenient and would usually match the
/// filesystem, but NTFS supports per-directory case sensitivity (`fsutil file
/// setCaseSensitiveInfo`), under which `ROOT` and `root` in the same parent are two different
/// directories — so a case-insensitive prefix test would authorize a path into a directory that
/// is not the granted one. Comparing exactly can only produce a spurious *refusal*.
#[must_use]
pub fn is_under_root(root: &str, path: &str) -> bool {
    let r = normalize_path(root);
    let p = normalize_path(path);
    if p == r {
        return true;
    }
    if r.ends_with('/') {
        p.starts_with(&r)
    } else {
        p.starts_with(&format!("{r}/"))
    }
}

/// The absolute, `.`/`..`-free, natively-spelled form of an already-[`PathKind::Absolute`] path.
///
/// This is `path.resolve` for the only input the root-scoped operations ever hand it. It never
/// reads the process's working directory — there is nothing to resolve *against*, which is the
/// whole point of refusing relative paths one layer up.
///
/// `..` at the top clamps rather than escaping (`C:\..\x` is `C:\x`), which is what both
/// `path.resolve` and the kernel do.
#[must_use]
pub fn lexical_resolve(flavor: Flavor, path: &str) -> String {
    let sep = flavor.separator();
    let (prefix, body) = split_prefix(flavor, path);
    let mut out: Vec<&str> = Vec::new();
    for seg in body.split(['\\', '/']) {
        match seg {
            "" | "." => continue,
            ".." => {
                out.pop(); // clamp at the root: an absolute path cannot climb above it
            }
            other => out.push(other),
        }
    }
    if out.is_empty() {
        return format!("{prefix}{sep}");
    }
    let mut result = String::with_capacity(path.len());
    result.push_str(&prefix);
    for seg in out {
        result.push(sep);
        result.push_str(seg);
    }
    result
}

/// Split an absolute path into the part that can never be climbed above and the rest.
///
/// Windows: `C:` or `\\server\share` (re-spelled with native separators). POSIX: the empty
/// string, since `/` is contributed by the separator that follows.
fn split_prefix(flavor: Flavor, path: &str) -> (String, &str) {
    match flavor {
        Flavor::Posix => (String::new(), path),
        Flavor::Windows => {
            let b = path.as_bytes();
            if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
                return (path[..2].to_string(), &path[2..]);
            }
            if b.len() >= 2 && matches!(b[0], b'\\' | b'/') && matches!(b[1], b'\\' | b'/') {
                // `\\server\share` — two components, then the body.
                let rest = &path[2..];
                let mut seen = 0;
                let mut cut = rest.len();
                let mut start = 0;
                for (i, c) in rest.char_indices() {
                    if c == '\\' || c == '/' {
                        if i > start {
                            seen += 1;
                            if seen == 2 {
                                cut = i;
                                break;
                            }
                        }
                        start = i + 1;
                    }
                }
                let (head, tail) = rest.split_at(cut);
                let mut parts = head.split(['\\', '/']).filter(|s| !s.is_empty());
                let server = parts.next().unwrap_or("");
                let share = parts.next().unwrap_or("");
                return (format!(r"\\{server}\{share}"), tail);
            }
            (String::new(), path)
        }
    }
}

/// `path.dirname`. Returns `path` itself once there is nothing left to climb, which is the
/// termination condition `FsAuthorizer::real_or_ancestor` walks on.
#[must_use]
pub fn dirname(flavor: Flavor, path: &str) -> String {
    let sep = flavor.separator();
    let (prefix, body) = split_prefix(flavor, path);
    let trimmed = body.trim_end_matches(['\\', '/']);
    match trimmed.rfind(['\\', '/']) {
        Some(0) => format!("{prefix}{sep}"),
        Some(i) => format!("{prefix}{}", &trimmed[..i]),
        // No separator left in the body: either we are at the prefix root already, or this is a
        // bare name with a drive-relative prefix. Both are fixed points.
        None => {
            if body.starts_with(['\\', '/']) {
                format!("{prefix}{sep}")
            } else {
                path.to_string()
            }
        }
    }
}

/// `path.basename`. Empty for a root.
#[must_use]
pub fn basename(flavor: Flavor, path: &str) -> String {
    let (_, body) = split_prefix(flavor, path);
    let trimmed = body.trim_end_matches(['\\', '/']);
    match trimmed.rfind(['\\', '/']) {
        Some(i) => trimmed[i + 1..].to_string(),
        None => trimmed.to_string(),
    }
}

/// `base` + one child name, with the native separator and no doubled one. The port of
/// `joinPath` in `fs-manager.ts`.
#[must_use]
pub fn join_child(flavor: Flavor, base: &str, name: &str) -> String {
    let sep = flavor.separator();
    let trimmed = base.trim_end_matches(['\\', '/']);
    format!("{trimmed}{sep}{name}")
}

/// The parent to report in an `fs.listDir` reply, or `None` at a filesystem root.
///
/// Port of `computeParent`. The Windows branch has to answer `None` for `C:\` *and* for
/// `\\server\share`, which is why it compares against the resolved prefix rather than looking for
/// a separator.
#[must_use]
pub fn compute_parent(flavor: Flavor, path: &str) -> Option<String> {
    let (prefix, body) = split_prefix(flavor, path);
    let body_trimmed = body.trim_end_matches(['\\', '/']);
    if body_trimmed.is_empty() && (flavor == Flavor::Windows || path.starts_with('/')) {
        return None;
    }
    let parent = dirname(flavor, path);
    if parent == path {
        return None;
    }
    let _ = prefix;
    Some(parent)
}

/// Strip the `\\?\` that `std::fs::canonicalize` prepends on Windows, so a canonical path can be
/// compared with a caller-supplied one.
///
/// This is the one job `dunce` would do, and the reason it is not a dependency: the crate also
/// changes *when* it strips (it refuses to strip paths that genuinely need the prefix — over
/// `MAX_PATH`, reserved names, trailing dots), and that conditional behaviour would silently make
/// two canonical paths incomparable depending on their length. Here the prefix is always removed,
/// because both sides of every comparison go through this function.
#[must_use]
pub fn strip_verbatim(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    if let Some(rest) = path.strip_prefix(r"\\?\") {
        return rest.to_string();
    }
    path.to_string()
}

/// Windows reserved device names, upper-cased, without extensions.
///
/// Which of these `CreateFileW` actually intercepts is **configuration-dependent**, which is the
/// argument for refusing the whole list rather than the measured subset. See
/// [`has_reserved_device_component`] for what was measured.
const RESERVED_DEVICE_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// True when any component of `path` names a Windows device.
///
/// # This closes a hazard the *port* introduces, not one the TypeScript had
///
/// It is the sharpest Rust-vs-Node divergence found. `examples/device-probe.rs` writes
/// `"escaped"` to `<root>\NAME` for each name and reads it back; both runtimes on this machine,
/// same directory:
///
/// | name          | Rust `std::fs`                        | Node `fs`                    |
/// |---------------|---------------------------------------|------------------------------|
/// | `NUL`         | **write Ok, reads back `""`, never appears in the directory** | real file, reads back `"escaped"` |
/// | `CON`, `AUX`, `COM1`, `NUL.txt` | real file           | real file                    |
///
/// So `fs.writeFile` to `C:\project\NUL` under the TypeScript daemon creates a file in the
/// project; under a naive port it reports success and the bytes go to the null device. libuv is
/// why: it prefixes absolute paths with `\\?\` before the syscall, which switches off device-name
/// interception; Rust's `std::fs` passes the path through and gets the Win32 mapping. A port that
/// simply translated the TypeScript would have shipped a silent-data-loss bug that no test in
/// `fs-manager.ops.test.ts` could have caught, because on Node there is nothing to catch.
///
/// Only bare `NUL` was intercepted *here*. The list is refused whole anyway: which names map to
/// devices depends on the Windows build and on what hardware is present (`COM1` is a real serial
/// port on a machine that has one), so a check narrowed to the measured subset would be correct
/// on exactly this machine.
///
/// It is a *refusal*, not a rewrite: there is no useful file at these names, so nothing is lost,
/// and refusing is the only answer that does not require reproducing `CreateFileW`'s
/// name-to-device mapping.
#[must_use]
pub fn has_reserved_device_component(flavor: Flavor, path: &str) -> bool {
    if flavor != Flavor::Windows {
        return false;
    }
    path.split(['\\', '/']).any(|component| {
        // `NUL`, `NUL.txt`, `NUL   ` and `NUL.` all reach the device.
        let stem = component.split('.').next().unwrap_or(component);
        let stem = stem.trim_end_matches([' ', '.']);
        RESERVED_DEVICE_NAMES
            .iter()
            .any(|reserved| stem.eq_ignore_ascii_case(reserved))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // ---------------------------------------------------------------- //
    // normalize_path: the faithful port
    // ---------------------------------------------------------------- //

    #[test]
    fn collapses_dot_and_dotdot_and_duplicate_separators() {
        assert_eq!(normalize_path("/a/./b//c"), "/a/b/c");
        assert_eq!(normalize_path("/a/b/../c"), "/a/c");
        assert_eq!(normalize_path("/a/b/../../c"), "/c");
    }

    #[test]
    fn converts_backslashes_and_keeps_a_drive_letter_verbatim() {
        assert_eq!(normalize_path(r"C:\a\b"), "C:/a/b");
        assert_eq!(normalize_path(r"c:\a\..\b"), "c:/b");
        // The drive letter's case is preserved, not folded: see `is_under_root`'s docs.
        assert_ne!(normalize_path(r"C:\a"), normalize_path(r"c:\a"));
    }

    #[test]
    fn leading_dotdot_survives_because_dropping_it_would_hide_an_escape() {
        assert_eq!(normalize_path("../a"), "../a");
        assert_eq!(normalize_path("../../a"), "../../a");
        assert_eq!(normalize_path("a/../../b"), "../b");
    }

    #[test]
    fn an_absolute_path_that_climbs_past_its_root_keeps_the_climb_textually() {
        // Matching the TypeScript exactly: `normalizePath` does not clamp, `lexical_resolve` does.
        // Only the resolved form is ever handed to `is_under_root` by the authorizer.
        assert_eq!(normalize_path("/a/../../b"), "/../b");
        assert_eq!(lexical_resolve(Flavor::Posix, "/a/../../b"), "/b");
    }

    // ---------------------------------------------------------------- //
    // is_under_root
    // ---------------------------------------------------------------- //

    #[test]
    fn root_contains_itself_and_its_children() {
        assert!(is_under_root("/srv/project", "/srv/project"));
        assert!(is_under_root("/srv/project", "/srv/project/a/b"));
        assert!(is_under_root("/srv/project/", "/srv/project/a"));
    }

    #[test]
    fn sibling_sharing_the_roots_prefix_is_not_under_it() {
        assert!(!is_under_root("/srv/project", "/srv/project-secrets/x"));
        assert!(!is_under_root("/srv/project", "/srv/projectx"));
        assert!(!is_under_root(
            r"C:\srv\project",
            r"C:\srv\project-secrets\x"
        ));
    }

    #[test]
    fn separator_spelling_does_not_change_containment() {
        assert!(is_under_root(r"C:\srv\project", "C:/srv/project/a"));
        assert!(is_under_root("C:/srv/project", r"C:\srv\project\a"));
    }

    #[test]
    fn windows_case_difference_is_refused_not_folded() {
        // The decision recorded in `is_under_root`'s docs, pinned so that "make it case-insensitive
        // on Windows, it is more convenient" is a test failure and a conversation rather than a
        // silent widening. NTFS per-directory case sensitivity means `ROOT` and `root` can be two
        // different directories, so folding would authorize a path into a directory that was never
        // granted. Refusing can only cost a spurious denial.
        assert!(!is_under_root(r"C:\srv\Project", r"C:\srv\project\a"));
        assert!(!is_under_root(r"C:\srv\project", r"C:\SRV\PROJECT\a"));
    }

    // ---------------------------------------------------------------- //
    // Traversal, POSIX flavour
    // ---------------------------------------------------------------- //

    #[test]
    fn posix_dotdot_escape_however_it_is_spelled() {
        let root = "/srv/project";
        for escape in [
            "/srv/project/../elsewhere/secret",
            "/srv/project/sub/../../elsewhere/secret",
            "/srv/project/./../elsewhere/secret",
            "/srv/project/a/b/c/../../../../elsewhere/secret",
        ] {
            let resolved = lexical_resolve(Flavor::Posix, escape);
            assert!(
                !is_under_root(root, &resolved),
                "{escape} resolved to {resolved} and was accepted"
            );
        }
    }

    #[test]
    fn url_encoded_traversal_is_a_filename_and_nothing_is_decoded() {
        // Nothing in this module decodes percent-escapes, and nothing should: the daemon receives
        // JSON, not a URL. The test exists so that a future "helpfully" added decode — which would
        // turn `%2e%2e` into a traversal *after* containment had already been decided — fails here
        // rather than in production.
        let resolved = lexical_resolve(Flavor::Posix, "/srv/project/%2e%2e/%2e%2e/etc/passwd");
        assert_eq!(resolved, "/srv/project/%2e%2e/%2e%2e/etc/passwd");
        assert!(is_under_root("/srv/project", &resolved));
        // ...and the double-encoded form likewise.
        assert!(is_under_root(
            "/srv/project",
            &lexical_resolve(Flavor::Posix, "/srv/project/%252e%252e/etc")
        ));
    }

    #[test]
    fn posix_backslash_in_a_filename_is_refused_not_traversed() {
        // On Linux `evil\..\..\etc` is one legal filename. `normalize_path` splits it anyway, sees
        // an escape, and refuses — a *tighter* answer than the kernel's, which is the safe
        // direction. Recorded rather than fixed: making the rule flavour-aware would make the
        // daemon and the browser-side advisory copy disagree, which is the failure the shared
        // module exists to prevent.
        let resolved = lexical_resolve(Flavor::Posix, r"/srv/project/evil\..\..\etc/passwd");
        assert!(!is_under_root("/srv/project", &resolved));
    }

    // ---------------------------------------------------------------- //
    // Traversal, Windows flavour: the evasions
    // ---------------------------------------------------------------- //

    #[test]
    fn windows_dotdot_escape_however_it_is_spelled() {
        let root = r"C:\srv\project";
        for escape in [
            r"C:\srv\project\..\elsewhere\secret",
            r"C:/srv/project/../elsewhere/secret",
            r"C:\srv\project\sub\..\..\elsewhere\secret",
            r"C:\srv\project\\..\\elsewhere\secret",
            r"C:\srv\project\.\..\elsewhere\secret",
        ] {
            let resolved = lexical_resolve(Flavor::Windows, escape);
            assert!(
                !is_under_root(root, &resolved),
                "{escape} resolved to {resolved} and was accepted"
            );
        }
    }

    #[test]
    fn windows_dot_padded_components_are_names_not_traversal() {
        // `.. `, `...`, `....` and `. ` are the classic "surely Windows folds this into `..`"
        // guesses. `examples/winpath-probe.rs` measures that neither Node nor Rust does: every one
        // of them is ENOENT/NotFound against a real filesystem. So they must stay *inside* the
        // root here — treating them as traversal would be a spurious denial, and treating them as
        // traversal-that-escapes would be inventing a threat.
        let root = r"C:\srv\project";
        for inside in [
            r"C:\srv\project\.. \elsewhere\secret",
            r"C:\srv\project\...\elsewhere\secret",
            r"C:\srv\project\....\elsewhere\secret",
            r"C:\srv\project\a\. \elsewhere",
        ] {
            let resolved = lexical_resolve(Flavor::Windows, inside);
            assert!(
                is_under_root(root, &resolved),
                "{inside} resolved to {resolved}, which left the root"
            );
        }
        // The pair that would have been the hole: `. ` behaves as a real directory name, so the
        // two `..` after it climb only as far as the root itself.
        let resolved = lexical_resolve(Flavor::Windows, r"C:\srv\project\a\. \..\..\elsewhere");
        assert_eq!(resolved, r"C:\srv\project\elsewhere");
        assert!(is_under_root(root, &resolved));
    }

    #[test]
    fn windows_trailing_dot_aliasing_stays_inside_the_root() {
        // Rust's `std::fs` strips trailing dots and spaces (measured), so `secret.txt.` opens
        // `secret.txt`. That aliasing is harmless *because it only ever shortens a component
        // name*: it can move one in-root name onto another in-root name, never out of the root.
        let root = r"C:\srv\project";
        assert!(is_under_root(
            root,
            &lexical_resolve(Flavor::Windows, r"C:\srv\project\secret.txt.")
        ));
        // And in the other direction it is a spurious *denial*, never an escape: a request for
        // `project.` is textually a different root and is refused, even though the syscall would
        // have reached inside the real one.
        assert!(!is_under_root(
            root,
            &lexical_resolve(Flavor::Windows, r"C:\srv\project.\secret.txt")
        ));
    }

    #[test]
    fn windows_drive_relative_paths_are_relative() {
        // `C:foo` names a location relative to the *per-drive* current directory, which is process
        // state no caller can see. Node's `isAbsolute` agrees it is relative; the danger is a port
        // that looks at the `C:` and calls it absolute.
        assert_eq!(classify(Flavor::Windows, "C:foo"), PathKind::Relative);
        assert_eq!(
            classify(Flavor::Windows, r"C:..\..\Windows"),
            PathKind::Relative
        );
        assert_eq!(classify(Flavor::Windows, r"C:\foo"), PathKind::Absolute);
        assert_eq!(classify(Flavor::Windows, "C:/foo"), PathKind::Absolute);
    }

    #[test]
    fn windows_rooted_without_a_drive_is_relative_here_and_absolute_in_node() {
        // The divergence documented on `classify`. Node calls `\srv\project` absolute and binds it
        // to the daemon's current drive; this port refuses it, so no reply can ever carry a drive
        // letter the caller did not send.
        assert_eq!(
            classify(Flavor::Windows, r"\srv\project"),
            PathKind::Relative
        );
        assert_eq!(
            classify(Flavor::Windows, "/srv/project"),
            PathKind::Relative
        );
    }

    #[test]
    fn windows_verbatim_and_device_paths_are_refused_outright() {
        assert!(matches!(
            classify(Flavor::Windows, r"\\?\C:\srv\project\..\..\secret"),
            PathKind::Unsupported(_)
        ));
        assert!(matches!(
            classify(Flavor::Windows, r"\\?\UNC\server\share\x"),
            PathKind::Unsupported(_)
        ));
        assert!(matches!(
            classify(Flavor::Windows, r"\\.\PhysicalDrive0"),
            PathKind::Unsupported(_)
        ));
        // ...and would have been refused by containment anyway, which is the belt to this braces:
        // the `\\?\` prefix normalises into a `/?/` component that is under no drive-rooted grant.
        assert!(!is_under_root(
            r"C:\srv\project",
            &normalize_path(r"\\?\C:\srv\project\x")
        ));
    }

    #[test]
    fn unc_shares_are_absolute_and_contain_their_own_children() {
        assert_eq!(
            classify(Flavor::Windows, r"\\srv\share\x"),
            PathKind::Absolute
        );
        assert!(matches!(
            classify(Flavor::Windows, r"\\srv"),
            PathKind::Unsupported(_)
        ));
        assert_eq!(
            lexical_resolve(Flavor::Windows, r"\\srv\share\a\..\b"),
            r"\\srv\share\b"
        );
        // A UNC path cannot climb out of its own share.
        assert_eq!(
            lexical_resolve(Flavor::Windows, r"\\srv\share\..\..\..\x"),
            r"\\srv\share\x"
        );
        assert!(is_under_root(r"\\srv\share", r"\\srv\share\a"));
        // And a share is not the local directory that spells the same after normalisation.
        assert!(!is_under_root(r"C:\srv\share", r"\\srv\share\a"));
    }

    #[test]
    fn windows_short_names_are_not_expanded_here_so_they_fail_closed() {
        // `PROGRA~1` is a different string from `Program Files`, so a short-named request against
        // a long-named grant is refused by the textual layer before any syscall. That is the
        // fail-closed direction; the link-resolution layer is what makes the *legitimate* short
        // path work, because `std::fs::canonicalize` expands 8.3 names (measured).
        assert!(!is_under_root(
            r"C:\Program Files\proj",
            r"C:\PROGRA~1\proj\secret"
        ));
    }

    #[test]
    fn alternate_data_stream_suffixes_do_not_leave_the_root() {
        // `file.txt::$DATA` reads the file's default stream — measured, it works. It names a
        // stream of a file that is still inside the root, so there is nothing to refuse; the case
        // is pinned so that a future "reject `:` in a path" change is a deliberate one.
        assert!(is_under_root(
            r"C:\srv\project",
            &lexical_resolve(Flavor::Windows, r"C:\srv\project\a.txt::$DATA")
        ));
        assert!(!is_under_root(
            r"C:\srv\project",
            &lexical_resolve(Flavor::Windows, r"C:\srv\project\..\elsewhere\a.txt::$DATA")
        ));
    }

    #[test]
    fn reserved_device_names_are_detected_in_every_position_and_spelling() {
        let f = Flavor::Windows;
        for path in [
            r"C:\srv\project\NUL",
            r"C:\srv\project\nul",
            r"C:\srv\project\NUL.txt",
            r"C:\srv\project\CON",
            r"C:\srv\project\COM1",
            r"C:\srv\project\lpt9.log",
            r"C:\srv\project\NUL\child.txt",
            r"C:\srv\project\nul.",
        ] {
            assert!(
                has_reserved_device_component(f, path),
                "{path} was not caught"
            );
        }
        for path in [
            r"C:\srv\project\NULL.txt",
            r"C:\srv\project\console.log",
            r"C:\srv\project\com10",
            r"C:\srv\project\a.txt",
        ] {
            assert!(!has_reserved_device_component(f, path), "{path} was caught");
        }
        // POSIX has no device names in the filesystem namespace; `NUL` there is a file.
        assert!(!has_reserved_device_component(
            Flavor::Posix,
            "/srv/project/NUL"
        ));
    }

    // ---------------------------------------------------------------- //
    // Helpers
    // ---------------------------------------------------------------- //

    #[test]
    fn lexical_resolve_produces_native_separators_and_clamps_at_the_root() {
        assert_eq!(lexical_resolve(Flavor::Windows, "C:/a/b/../c"), r"C:\a\c");
        assert_eq!(lexical_resolve(Flavor::Windows, r"C:\..\..\a"), r"C:\a");
        assert_eq!(lexical_resolve(Flavor::Windows, r"C:\"), r"C:\");
        assert_eq!(lexical_resolve(Flavor::Posix, "/a/b/../c"), "/a/c");
        assert_eq!(lexical_resolve(Flavor::Posix, "/../.."), "/");
    }

    #[test]
    fn dirname_and_basename_stop_at_the_root() {
        assert_eq!(dirname(Flavor::Windows, r"C:\a\b"), r"C:\a");
        assert_eq!(dirname(Flavor::Windows, r"C:\a"), r"C:\");
        assert_eq!(dirname(Flavor::Windows, r"C:\"), r"C:\");
        assert_eq!(dirname(Flavor::Posix, "/a/b"), "/a");
        assert_eq!(dirname(Flavor::Posix, "/a"), "/");
        assert_eq!(dirname(Flavor::Posix, "/"), "/");
        assert_eq!(basename(Flavor::Windows, r"C:\a\b.txt"), "b.txt");
        assert_eq!(basename(Flavor::Posix, "/a/b.txt"), "b.txt");
        assert_eq!(basename(Flavor::Posix, "/"), "");
    }

    #[test]
    fn compute_parent_is_none_at_a_filesystem_root() {
        assert_eq!(compute_parent(Flavor::Windows, r"C:\"), None);
        assert_eq!(compute_parent(Flavor::Windows, r"C:\\"), None);
        assert_eq!(compute_parent(Flavor::Windows, r"\\srv\share"), None);
        assert_eq!(compute_parent(Flavor::Posix, "/"), None);
        assert_eq!(
            compute_parent(Flavor::Windows, r"C:\a"),
            Some(r"C:\".into())
        );
        assert_eq!(compute_parent(Flavor::Posix, "/a/b"), Some("/a".into()));
    }

    #[test]
    fn join_child_never_doubles_the_separator() {
        assert_eq!(join_child(Flavor::Windows, r"C:\a", "b"), r"C:\a\b");
        assert_eq!(join_child(Flavor::Windows, r"C:\", "b"), r"C:\b");
        assert_eq!(join_child(Flavor::Posix, "/a", "b"), "/a/b");
        assert_eq!(join_child(Flavor::Posix, "/", "b"), "/b");
    }

    #[test]
    fn strip_verbatim_undoes_what_canonicalize_adds() {
        assert_eq!(strip_verbatim(r"\\?\C:\a\b"), r"C:\a\b");
        assert_eq!(strip_verbatim(r"\\?\UNC\srv\share\a"), r"\\srv\share\a");
        assert_eq!(strip_verbatim("/a/b"), "/a/b");
    }
}
