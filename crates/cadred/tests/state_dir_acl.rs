//! The owner-only ACL the daemon puts on its state directory on Windows (#755).
//!
//! Acceptance in the issue is stated as *"`icacls %USERPROFILE%\.cadre` shows only the owner (and
//! SYSTEM)"*, so this asserts it three ways: through `icacls`, through the descriptor read back
//! with `GetNamedSecurityInfoW`, and on a file that existed *before* the ACL was applied — which is
//! what makes the claim about the live directory rather than about a fresh one.
//!
//! **Compiles and is linted everywhere; runs only on Windows.** The Windows CI job is what
//! executes it. It lives in `tests/` rather than beside the code because it runs `icacls`, and
//! `cadred/tests/no_console_flash.rs` rightly refuses a production source file that spawns without
//! hiding its console.

#![cfg(windows)]

use cadre_daemon_support::owner_only::{
    aces, apply_owner_only_acl, dacl_sddl, desired_dacl_sddl, is_protected, trustees,
};

/// A state dir that did not exist, and a file inside it that did.
fn a_state_dir() -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("state");
    std::fs::create_dir(&root).expect("root");
    // Adopted first, as the daemon's start does: hardening refuses an unmarked folder (#882).
    cadred::paths::ensure_state_dir(&root).expect("state dir");
    std::fs::write(root.join("cadre.db"), "").expect("db");
    (dir, root)
}

#[test]
fn the_state_dir_is_owner_and_system_only_with_inheritance_off() {
    let (_temp, root) = a_state_dir();

    assert!(
        apply_owner_only_acl(&root).expect("apply"),
        "the first apply must change it"
    );

    let sddl = dacl_sddl(&root).expect("read dacl");
    assert!(is_protected(&sddl), "inheritance is still on: {sddl}");
    let who = trustees(&sddl);
    assert_eq!(who.len(), 2, "expected exactly two trustees: {sddl}");
    assert!(who.iter().any(|t| t == "SY"), "SYSTEM is missing: {sddl}");
    // Exactly the two ACEs asked for, compared through the same renderer: the current user may
    // come back as its SID or as a well-known alias (`LA` for a runner's built-in administrator),
    // and either way it must be *this* user, not some other two-letter group such as `BA`.
    let desired = desired_dacl_sddl().expect("desired");
    assert_eq!(
        aces(&sddl),
        aces(&desired),
        "applied {sddl}, asked for {desired}"
    );

    // A file that existed before the ACL inherits exactly the same two, and nothing else.
    assert_eq!(
        trustees(&dacl_sddl(&root.join("cadre.db")).expect("child")),
        who
    );

    // And the command the acceptance box names.
    let out = std::process::Command::new("icacls")
        .arg(&root)
        .output()
        .expect("icacls");
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let lines: Vec<&str> = text.lines().filter(|line| line.contains(":(")).collect();
    assert_eq!(lines.len(), 2, "{text}");
    assert!(lines.iter().any(|line| line.contains("SYSTEM")), "{text}");
    assert!(
        !text.contains("BUILTIN\\Users") && !text.contains("Everyone"),
        "{text}"
    );
}

/// A second start finds the ACL already right, and says so: propagating it walks the whole tree,
/// `worktrees/` included, which is not something to redo on every boot.
#[test]
fn a_second_apply_is_a_no_op() {
    let (_temp, root) = a_state_dir();
    assert!(apply_owner_only_acl(&root).expect("apply"));
    assert!(!apply_owner_only_acl(&root).expect("re-apply"));
}

/// The daemon's own entry point, on a directory a user might already have: whatever
/// `%USERPROFILE%` granted it is replaced, not added to.
#[test]
fn hardening_replaces_an_inherited_acl() {
    let (_temp, root) = a_state_dir();
    let before = dacl_sddl(&root).expect("read dacl");
    let report = cadred::harden::harden_state_dir_with(&root, &|_| true);
    assert!(report.errors.is_empty(), "{:?}", report.errors);
    assert!(report.acl_applied, "nothing was applied to {before}");
    assert!(is_protected(&dacl_sddl(&root).expect("read dacl")));
}
