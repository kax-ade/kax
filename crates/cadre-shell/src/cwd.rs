//! Where a shell is allowed to *start*, and why that is a smaller question than it looks.
//!
//! # This is not containment, and pretending otherwise would be theatre
//!
//! `manager.ts` says it plainly and it is right: a shell can `cd` anywhere its OS user can reach
//! the moment it starts, so checking the starting directory against a set of roots would buy
//! nothing. Nothing here is a boundary of that kind, and this module deliberately has no notion of
//! a root, a grant or a project path.
//!
//! # What it *is*: the daemon must not resolve a client's path against state the client cannot see
//!
//! `shell.open.cwd` has two consumers, and the second is the one the TypeScript overlooks:
//!
//! 1. it becomes `CreateProcessW`'s `lpCurrentDirectory` (or a `chdir` in the child on POSIX);
//! 2. it is echoed back verbatim in `ShellInfo.cwd`, to **every** authorized viewer, and it is the
//!    label a panel is titled with and the string a user copies out of the UI.
//!
//! A spelling that resolves against the *daemon process's* working directory satisfies (1) and
//! breaks (2): the client is told the shell is at `.` while it is standing in whatever directory
//! `cadred` was launched from — a directory chosen by however the daemon was started, invisible to
//! the caller, and different on every machine. That is the same defect
//! `cadre_fs::authorizer`'s port notes as its first deliberate divergence ("a relative path is
//! refused, not resolved"), reached from the other end: there the hazard is *which file*, here it
//! is *which directory, reported as which other directory*.
//!
//! # Measured, not assumed
//!
//! `examples/cwd-probe.rs` (in this crate) and a matching Node script were run on this Windows 11
//! machine. Both spawn `cmd.exe /c cd` and print what the **child** says its directory is, which is
//! the only authority on where it ended up. Daemon cwd during the run:
//! `…\worktrees\rust-crates\crates` (Rust) / `…\worktrees\rust-crates` (Node).
//!
//! | `cwd` handed to spawn | Node `child_process.spawnSync` | Rust `std::process::Command` |
//! |---|---|---|
//! | `C:\…\cadre-cwd-probe` | that directory | that directory |
//! | `sub` | ENOENT | os error 267 |
//! | `.` | **the daemon's cwd** | **the daemon's cwd** |
//! | `..` | **the daemon's parent** | **the daemon's parent** |
//! | `C:sub` (drive-relative) | ENOENT | os error 267 |
//! | `\Windows` (rooted, no drive) | **`C:\Windows`** | **`C:\Windows`** |
//! | `\\?\C:\…\cadre-cwd-probe` | **spawns, child lands in `C:\Windows`** | spawns, child lands in the named directory |
//! | `\\nosuchserver\share` | ENOENT | os error 267 |
//! | `NUL`, `C:\…\NUL` | ENOENT | os error 267 |
//! | `C:\…\cadre-cwd-probe.` (trailing dot) | the directory, dot stripped | the directory, dot stripped |
//! | `C:\…\cadre-cwd-probe ` (trailing space) | the directory, space stripped | the directory, space stripped |
//! | nonexistent | ENOENT | os error 267 |
//! | `""` | ENOENT | os error 123 |
//!
//! Three things follow, and each one is a decision below.
//!
//! - **`.` and `..` are the hole, on both runtimes.** They spawn, they bind to daemon state, and
//!   the echoed `cwd` is a lie. [`check_cwd`] refuses every non-absolute spelling, which covers
//!   these and costs nothing else: the OS already refuses `sub`, `C:sub` and `""`, so the only
//!   spellings this newly rejects are the two that were silently wrong.
//! - **`\Windows` is refused too**, and that *is* a behaviour change from the TypeScript, which
//!   spawns there. It is rooted but has no drive, so the drive comes from the daemon's process
//!   state — the same defect as `.`, one level up. `cadre_fs::paths::classify` already refuses it
//!   for the same reason, which is why that classifier is reused rather than re-derived.
//! - **`\\?\…` is the sharpest Rust-vs-Node divergence here, and Node is the one that is wrong.**
//!   Measured in isolation, twice: Node spawns a child whose working directory is `C:\Windows`,
//!   not the directory named, and reports no error. Rust lands in the named directory. So the two
//!   implementations of this product disagree about where a verbatim-spelled shell opens, and
//!   neither answer can be echoed to a client honestly. Refused — which is also what
//!   `cadre_fs::paths::classify` does with it, and for the deeper reason: `\\?\` exists precisely
//!   to switch off the normalisation every other rule here reasons about.
//!
//! # What is *not* refused, stated so the gap is on the record
//!
//! **Trailing dots and spaces are allowed through.** Both runtimes strip them and both land in the
//! same real directory, so this cannot move a shell anywhere it was not going. What it does do is
//! leave `ShellInfo.cwd` reporting `…\project.` for a shell standing in `…\project` — a cosmetic
//! discrepancy. Rewriting the echoed value to the resolved form was rejected: the rewrite would
//! have to reproduce `CreateFileW`'s name normalisation to be correct, and a *partial* rewrite
//! (lexical only) would produce a third string that matches neither what was asked for nor where
//! the shell is. Reporting exactly what the caller asked for is the one answer that is never
//! surprising.

use cadre_fs::paths::{self, Flavor, PathKind};

/// Why a requested working directory was refused, **before** anything was spawned.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CwdRefusal {
    /// `.`, `..`, `sub`, `C:sub`, `\rooted`, `""` — anything whose meaning depends on the daemon's
    /// own process state.
    NotAbsolute,
    /// `\\?\…`, `\\.\…`, `\\server` without a share. The phrase is
    /// [`cadre_fs::paths::classify`]'s own, so the two refusals cannot drift apart in wording
    /// either.
    Unsupported(&'static str),
    /// A component that names a Windows device (`NUL`, `CON`, `COM1`, …).
    ReservedDevice,
    /// An absolute path with a `.` or `..` component: `C:\project\..\other`. The OS knows exactly
    /// where that is; the caller is told `C:\project\..\other` and the shell is in `C:\other`.
    Unresolved,
}

impl CwdRefusal {
    /// What the caller is told.
    ///
    /// Composed from the refusal but **never from the path**: the string a client sent is echoed
    /// back into a daemon log and into a UI, and a refusal is the one reply that is emitted before
    /// any authorization has bounded what is in it. The bound on `cwd` itself is
    /// `ShellOpen.cwd`'s 4096-character schema limit; that bounds allocation, not what belongs in
    /// a message.
    #[must_use]
    pub fn message(self) -> String {
        match self {
            Self::NotAbsolute => {
                "a terminal's cwd must be an absolute path: a relative one would resolve against \
                 this daemon's own working directory, which is not what you would be told it is"
                    .to_string()
            }
            Self::Unsupported(why) => format!("this terminal's cwd cannot be used: {why}"),
            Self::ReservedDevice => "a terminal's cwd cannot name a Windows device".to_string(),
            Self::Unresolved => {
                "a terminal's cwd must already be resolved: a `.` or `..` in it names one \
                 directory and reads as another"
                    .to_string()
            }
        }
    }
}

/// Is this client-supplied working directory one the daemon can honour *and* report honestly?
///
/// # Errors
///
/// See [`CwdRefusal`]. Every one of them is decided before a process is created, which is what
/// makes the refusal legible: the alternative is `could not start a terminal: The directory name
/// is invalid. (os error 267)`, which says nothing about which of six spellings was the problem.
///
/// Applied only to a **client-supplied** `cwd`. A project path or the daemon's configured default
/// is daemon-derived and already absolute; running them through this would turn a
/// misconfiguration into a refusal the caller cannot act on, and the caller is not who would have
/// made the mistake.
pub fn check_cwd(flavor: Flavor, cwd: &str) -> Result<(), CwdRefusal> {
    match paths::classify(flavor, cwd) {
        PathKind::Absolute => {}
        PathKind::Relative => return Err(CwdRefusal::NotAbsolute),
        PathKind::Unsupported(why) => return Err(CwdRefusal::Unsupported(why)),
    }
    // The OS refuses these too (measured: os error 267 for `NUL` and for `…\NUL`), so this is
    // legibility rather than a hole being closed — said plainly, because a check whose value is
    // overstated is a check nobody dares delete when it stops earning its place. It is kept for
    // two reasons that survive that admission: which names map to devices depends on the Windows
    // build and on what hardware is present, so "the OS refuses it" is a claim about this machine;
    // and a refusal here costs no rate-limit token, while a failed spawn does (see
    // `ShellManager::open`, which records the attempt *before* spawning).
    if paths::has_reserved_device_component(flavor, cwd) {
        return Err(CwdRefusal::ReservedDevice);
    }
    /*
     * An absolute path may still be *unresolved*, and that is a bigger version of the same defect
     * `.` is: `C:\project\..\other` is unambiguous to the OS — the child lands in `C:\other` — while
     * `ShellInfo.cwd` reports `C:\project\..\other` to every viewer and to the panel title. The
     * caller is told about a directory the shell is not in, and unlike the trailing-dot case below
     * it can be an entirely different tree.
     *
     * Refused rather than rewritten, deliberately. Rewriting to the lexically resolved form would
     * be *nearly* right — `cadre_fs::paths::lexical_resolve` clamps `..` at the root exactly as
     * `path.resolve` and the kernel do — but "nearly" is the problem: it would still not account for
     * the trailing dot/space stripping measured in the module header, so the reported string would
     * match neither what was asked for nor where the shell is. Refusing costs a real client
     * nothing: every cwd a client has comes from `fs.roots`, `fs.listDir` or a project path, and
     * all three are already resolved.
     */
    let (_, body) = cwd.split_at(match flavor {
        // Skip a `C:` or `\\server\share` prefix so a drive letter is never read as a component.
        Flavor::Windows => usize::from(cwd.as_bytes().get(1) == Some(&b':')) * 2,
        Flavor::Posix => 0,
    });
    if body
        .split(['\\', '/'])
        .any(|segment| segment == "." || segment == "..")
    {
        return Err(CwdRefusal::Unresolved);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_absolute_path_is_accepted_on_both_flavors() {
        assert_eq!(check_cwd(Flavor::Windows, r"C:\srv\project"), Ok(()));
        assert_eq!(
            check_cwd(Flavor::Windows, r"\\server\share\project"),
            Ok(())
        );
        assert_eq!(check_cwd(Flavor::Posix, "/srv/project"), Ok(()));
    }

    #[test]
    fn dot_and_dotdot_are_refused_because_both_runtimes_bind_them_to_the_daemons_own_directory() {
        // The measured hole. `examples/cwd-probe.rs`: `.` spawned in the daemon's cwd and `..` in
        // its parent, on Rust and on Node alike — while `ShellInfo.cwd` would have reported "."
        // to every viewer.
        for spelling in [".", ".."] {
            assert_eq!(
                check_cwd(Flavor::Windows, spelling),
                Err(CwdRefusal::NotAbsolute)
            );
            assert_eq!(
                check_cwd(Flavor::Posix, spelling),
                Err(CwdRefusal::NotAbsolute)
            );
        }
    }

    #[test]
    fn a_rooted_path_with_no_drive_is_refused_which_is_a_change_from_the_typescript() {
        // Measured: both runtimes spawn a shell in `C:\Windows` for `\Windows`, taking the drive
        // from the daemon's process state. Refusing it is the one behaviour a client can observe
        // that the TypeScript would have allowed, and it is recorded here rather than in a commit
        // message for that reason.
        assert_eq!(
            check_cwd(Flavor::Windows, r"\Windows"),
            Err(CwdRefusal::NotAbsolute)
        );
        // …and on POSIX the identical string is an ordinary absolute path, which is why the flavor
        // is a parameter rather than a `cfg!`.
        assert_eq!(check_cwd(Flavor::Posix, "/Windows"), Ok(()));
    }

    #[test]
    fn a_drive_relative_path_is_refused_even_though_the_os_already_refuses_it() {
        // `C:sub` names a location relative to the process's *per-drive* current directory. The OS
        // happens to say 267 today; the refusal is here so the reply names the reason.
        assert_eq!(
            check_cwd(Flavor::Windows, "C:sub"),
            Err(CwdRefusal::NotAbsolute)
        );
    }

    #[test]
    fn a_verbatim_path_is_refused_because_the_two_runtimes_disagree_about_where_it_opens() {
        // Measured in isolation: Node spawns and the child lands in `C:\Windows`; Rust spawns and
        // the child lands in the directory named. There is no answer to echo that is true of both.
        let refusal = check_cwd(Flavor::Windows, r"\\?\C:\srv\project");
        assert!(
            matches!(refusal, Err(CwdRefusal::Unsupported(_))),
            "got {refusal:?}"
        );
        assert!(matches!(
            check_cwd(Flavor::Windows, r"\\.\PhysicalDrive0"),
            Err(CwdRefusal::Unsupported(_))
        ));
    }

    #[test]
    fn a_unc_path_missing_its_share_is_refused_rather_than_read_as_a_server_name() {
        assert!(matches!(
            check_cwd(Flavor::Windows, r"\\server"),
            Err(CwdRefusal::Unsupported(_))
        ));
    }

    #[test]
    fn a_device_name_anywhere_in_the_path_is_refused() {
        for spelling in [
            r"C:\srv\NUL",
            r"C:\srv\nul\sub",
            r"C:\srv\COM1",
            r"C:\srv\NUL.txt",
        ] {
            assert_eq!(
                check_cwd(Flavor::Windows, spelling),
                Err(CwdRefusal::ReservedDevice),
                "{spelling} was accepted"
            );
        }
        // On POSIX `NUL` is an ordinary directory name and refusing it would break a real user.
        assert_eq!(check_cwd(Flavor::Posix, "/srv/NUL"), Ok(()));
    }

    #[test]
    fn an_empty_cwd_is_refused_rather_than_meaning_the_daemons_own_directory() {
        // `ShellOpen.cwd` is `min(1)` in the schema, so this is unreachable through a parsed
        // command — but `check_cwd` is public, and "the schema happens to stop it" is a property of
        // a different file.
        assert_eq!(check_cwd(Flavor::Windows, ""), Err(CwdRefusal::NotAbsolute));
        assert_eq!(check_cwd(Flavor::Posix, ""), Err(CwdRefusal::NotAbsolute));
    }

    #[test]
    fn an_absolute_path_that_still_contains_a_dot_component_is_refused() {
        // `C:\project\..\other` opens the shell in `C:\other` and reports `C:\project\..\other`.
        // The OS is not confused; the person reading the panel title is.
        for spelling in [r"C:\project\..\other", r"C:\project\.\sub", r"C:\a\b\.."] {
            assert_eq!(
                check_cwd(Flavor::Windows, spelling),
                Err(CwdRefusal::Unresolved),
                "{spelling} was accepted"
            );
        }
        assert_eq!(
            check_cwd(Flavor::Posix, "/srv/project/../other"),
            Err(CwdRefusal::Unresolved)
        );
        // A drive letter is a prefix, not a component, and a file whose *name* merely begins with a
        // dot is an ordinary name that must keep working.
        assert_eq!(check_cwd(Flavor::Windows, r"C:\project\.git"), Ok(()));
        assert_eq!(check_cwd(Flavor::Posix, "/srv/.config/app"), Ok(()));
        assert_eq!(check_cwd(Flavor::Windows, r"\\server\share\..x"), Ok(()));
    }

    #[test]
    fn a_trailing_dot_or_space_is_allowed_through_and_this_is_the_documented_gap() {
        // Both runtimes strip them and land in the same real directory, so nothing moves. What
        // remains is `ShellInfo.cwd` reporting a name one character longer than the one the shell
        // is standing in. Pinned so that a future decision to normalise is a deliberate change
        // rather than a silent one.
        assert_eq!(check_cwd(Flavor::Windows, r"C:\srv\project."), Ok(()));
        assert_eq!(check_cwd(Flavor::Windows, "C:\\srv\\project "), Ok(()));
    }

    #[test]
    fn no_refusal_message_contains_the_path_that_was_refused() {
        // A refusal is emitted before authorization has bounded anything, and it is echoed into a
        // log and a UI. The same rule the authorizer's fixed messages follow.
        for refusal in [
            CwdRefusal::NotAbsolute,
            CwdRefusal::Unsupported("verbatim and device paths are not accepted"),
            CwdRefusal::ReservedDevice,
            CwdRefusal::Unresolved,
        ] {
            let message = refusal.message();
            assert!(!message.contains("C:"), "{message}");
            assert!(!message.contains('/'), "{message}");
        }
    }
}
