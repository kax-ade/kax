//! **Every process the daemon spawns must hide its console on Windows.**
//!
//! Without `CREATE_NO_WINDOW` (`0x0800_0000`) a GUI-launched daemon flashes a console window for
//! each spawn. That is not one visible glitch but a burst: `git` alone runs for detection, the
//! health probe, the default ref, every worktree list and every status poll, so a daemon restart
//! with one project registered flickers repeatedly. It was reported exactly that way -- "many cmd
//! windows flash for an instant" -- and the flag was already present in three places and missing
//! from the rest, which is how a property with no test decays.
//!
//! # Why a source scan rather than a behavioural test
//!
//! The flag cannot be read back. `std::process::Command` exposes no getter for its creation flags,
//! the child gives no way to ask whether it was given a console, and the visible symptom is a window
//! that appears and closes on a developer's screen. So the honest options were a test that asserts
//! nothing or one that reads the source, and this reads the source.
//!
//! It therefore proves a *coding convention*, not a behaviour: that no spawn site was added without
//! deciding about the console. That is the property that actually rotted.
//!
//! # The allow-list is the interesting part
//!
//! An entry is a claim that this spawn may show a console, with a reason. Anything not listed must
//! carry the flag. A file that stops spawning should lose its entry -- a stale allow-list is how
//! this kind of check quietly stops checking.

use std::fs;
use std::path::{Path, PathBuf};

/// Files that spawn without hiding a console, and why each is allowed to.
const ALLOWED: &[(&str, &str)] = &[
    (
        "cadred/src/blender_editors.rs",
        "the only process spawn is LaunchServices open in a #[cfg(target_os = \"macos\")] function; other hosts cannot spawn a Windows console",
    ),
    (
        "cadred/src/move_films/mod.rs",
        "Native move capture explicitly refuses non-macOS hosts before creating a job or process; its owned process groups run only on a Mac",
    ),
    (
        "cadred/src/gear_zero_assets.rs",
        "Assets rejects non-local and non-macOS callers before revealing a project file in Finder",
    ),
    (
        "cadred/src/gear_zero_api.rs",
        "Shared Gear Zero device login opens the system browser only after the local macOS gate",
    ),
    (
        "cadred/src/gear_zero_sync/mod.rs",
        "Gear Zero Sync rejects non-macOS callers before opening the system browser",
    ),
    (
        "cadred/src/gear_zero_sync/project.rs",
        "Gear Zero Sync rejects non-macOS callers before running snapshot Git commands",
    ),
    (
        "cadred/src/gear_zero_sync/workflow.rs",
        "Gear Zero Sync rejects non-macOS callers before starting local builds",
    ),
    (
        "cadre-adapter/src/pty/shell.rs",
        "a pty *is* a terminal: ConPTY owns the console here, and CREATE_NO_WINDOW on the child \
         would be a claim about a window this code does not create",
    ),
    (
        "cadre-cli/src/autostart/mod.rs",
        "carries the flag on its Windows path already; the second spawn is the unix `launchctl` \
         branch, which has no console to hide",
    ),
    (
        "src-tauri/src/reveal.rs",
        "hands a path to `explorer.exe`/`open`/`xdg-open` -- GUI-subsystem programs that are \
         given no console to hide, and which the user asked for by clicking Reveal",
    ),
    (
        "cadre-shell/src/registry.rs",
        "carries the flag on the Windows `net` probe; the `kill`/`ps` spawns beside it are \
         #[cfg(not(windows))]",
    ),
    (
        "cadred/src/scene_assets.rs",
        "Scene extraction refuses non-macOS hosts before starting the script-free Godot worker",
    ),
    (
        "cadred/src/godot_play/projects.rs",
        "Godot Play refuses every operation with PLATFORM_UNSUPPORTED before probing an engine \
         on non-macOS hosts; this cannot spawn a Windows console",
    ),
    (
        "cadre-daemon-support/src/loopback_peer.rs",
        "the only spawns are `bash` in its #[cfg(test)] live tests, which are \
         #[cfg(any(target_os = \"linux\", target_os = \"macos\"))]; the shipped code spawns nothing",
    ),
    (
        "cadre-process/src/lib.rs",
        "the constructor every other spawn goes through (#1526); hiding the console is each \
         caller's decision, and this scan holds each caller to it",
    ),
    (
        "cadred/src/godot_play/runtime.rs",
        "Godot Play refuses every operation with PLATFORM_UNSUPPORTED before creating a run \
         on non-macOS hosts; these owned process groups only run on macOS",
    ),
    (
        "cadred/src/web_preview/hidden_playtest/runner.rs",
        "the web_preview module is #[cfg(target_os = \"macos\")]; it never compiles or spawns on Windows",
    ),
    (
        "cadred/src/web_preview/hidden_playtest/store.rs",
        "the web_preview module is #[cfg(target_os = \"macos\")], and the only spawn is /bin/cat in #[cfg(test)]",
    ),
    (
        "cadred/src/web_preview/values_file.rs",
        "the web_preview module is #[cfg(target_os = \"macos\")], and the only spawn is mkfifo in #[cfg(test)]",
    ),
    (
        "cadred/src/web_preview/pacing.rs",
        "the web_preview module is #[cfg(target_os = \"macos\")]; it never compiles or spawns on Windows",
    ),
    (
        "cadred/src/build_execution/checks.rs",
        "build_execution::checks is #[cfg(unix)]; it never compiles or spawns on Windows",
    ),
    (
        "cadre-cli/src/verbs/provider_accounts_verb.rs",
        "interactive CLI command (`cadre provider-accounts login`) that runs vendor login in the user's terminal",
    ),
];

/// Source roots to scan: shipped crate code only.
///
/// `examples/` and `src/bin/` are developer probes run from a console by hand, and `tests/`
/// obviously so -- none of them is the daemon. Test *modules* are excluded by file stem rather than
/// by directory, because several crates keep theirs as `src/…/tests.rs` or `src/live_tests.rs`
/// beside the code they exercise -- the first run of this check found exactly those two and nothing
/// else, which is the evidence that the rest of the tree is now covered.
fn is_shipped_source(path: &Path) -> bool {
    let text = path.to_string_lossy().replace('\\', "/");
    let stem = path
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_string();
    text.contains("/src/")
        && !text.contains("/tests/")
        && !text.contains("/examples/")
        && !text.contains("/src/bin/")
        && !stem.ends_with("tests")
        && text.ends_with(".rs")
}

fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        // `target*` holds build output, including vendored sources that are not ours to police.
        if path.is_dir() {
            let name = path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string();
            if name.starts_with("target") {
                continue;
            }
            walk(&path, out);
        } else if is_shipped_source(&path) {
            out.push(path);
        }
    }
}

/// How many times this line calls `Command::new` — on `Command` itself, not on something whose
/// name merely ends in it.
///
/// **A substring is not enough**, and the case that proved it is real: `cadre-acp` builds an ACP
/// `AvailableCommand::new(..)`, which contains `Command::new(` and spawns nothing at all. The file
/// was reported as an unguarded spawn site, and the only fixes available were to make the check
/// right or to put a lie in `ALLOWED` — an entry there is a claim that a spawn may show a console,
/// and a file with no spawn cannot make it.
///
/// A preceding identifier character disqualifies a match; `::`, whitespace and `(` do not, so
/// `std::process::Command::new(`, `process::Command::new(` and a bare `Command::new(` all count.
///
/// So do `cadre_process::command(` and `cadre_process::tokio_command(`, which is how the workspace
/// spells a spawn since #1526 (`crates/clippy.toml` refuses the two `Command::new`s). Without them
/// this scan would see almost nothing.
fn spawn_calls(line: &str) -> usize {
    [
        "Command::new(",
        "cadre_process::command(",
        "cadre_process::tokio_command(",
    ]
    .iter()
    .map(|call| {
        line.match_indices(call)
            .filter(|(at, _)| {
                line[..*at]
                    .chars()
                    .next_back()
                    .is_none_or(|previous| !previous.is_alphanumeric() && previous != '_')
            })
            .count()
    })
    .sum()
}

#[test]
fn the_scan_reads_a_real_spawn_and_not_a_type_whose_name_ends_in_command() {
    assert_eq!(spawn_calls("let mut c = Command::new(\"git\");"), 1);
    assert_eq!(spawn_calls("std::process::Command::new(\"git\")"), 1);
    assert_eq!(spawn_calls("tokio::process::Command::new(\"git\")"), 1);
    assert_eq!(spawn_calls("cadre_process::command(\"git\")"), 1);
    assert_eq!(spawn_calls("cadre_process::tokio_command(\"git\")"), 1);
    assert_eq!(spawn_calls("not_cadre_process::command(\"git\")"), 0);
    // The ACP type that prompted this, and its siblings.
    assert_eq!(spawn_calls("AvailableCommand::new(name, description)"), 0);
    assert_eq!(spawn_calls("let x = MyCommand::new();"), 0);
    assert_eq!(spawn_calls("nothing here"), 0);
}

#[test]
fn every_spawn_decides_about_the_console() {
    let crates = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("crates/ is cadred's parent")
        .to_path_buf();

    /*
        The desktop shell is scanned too, and leaving it out was a real gap: `src-tauri` is Rust the
        *app* runs, it shells out to the `cadre` binary on a timer, and a console flashing there
        looks identical to one flashing from the daemon. It happens to be correct already
        (`exec.rs` carries the flag and says why), which is exactly the state that rots unwatched.
    */
    let tauri = crates
        .parent()
        .expect("the repo root is crates/'s parent")
        .join("packages/client/src-tauri");

    let mut files = Vec::new();
    walk(&crates, &mut files);
    walk(&tauri, &mut files);
    assert!(
        files.len() > 50,
        "walked {} files -- the scan found nothing to check",
        files.len()
    );

    let mut offenders = Vec::new();
    let mut allowed_seen = Vec::new();
    let mut imports_the_constructor = Vec::new();

    for file in &files {
        let Ok(text) = fs::read_to_string(file) else {
            continue;
        };
        // `use cadre_process::command;` would let a spawn read as a bare `command(..)`, which
        // `spawn_calls` cannot tell from any other function. The qualified spelling is the rule.
        if text.lines().any(|line| {
            let trimmed = line.trim_start();
            trimmed.contains("use cadre_process") && !trimmed.starts_with("//")
        }) {
            imports_the_constructor.push(file.to_string_lossy().replace('\\', "/"));
        }
        // The doc-comment mention in `cadre-acp` is not a spawn; require the call shape.
        if !text.lines().any(|line| spawn_calls(line) > 0) {
            continue;
        }
        let relative = file
            .strip_prefix(&crates)
            .or_else(|_| file.strip_prefix(tauri.parent().unwrap_or(&tauri)))
            .unwrap_or(file)
            .to_string_lossy()
            .replace('\\', "/");
        // A doc comment quoting `Command::new` is not a spawn site.
        let spawns = text
            .lines()
            .filter(|line| spawn_calls(line) > 0 && !line.trim_start().starts_with("//!"))
            .count();
        if spawns == 0 {
            continue;
        }
        if let Some((name, _)) = ALLOWED.iter().find(|(name, _)| relative == *name) {
            allowed_seen.push((*name).to_string());
            continue;
        }
        /*
            A **call**, not the word. This first read `text.contains("creation_flags")`, and every
            one of these files explains the flag in a comment right beside it -- so deleting the
            call left the prose behind and the check went on passing. Caught by removing the flag
            from `cadre-vcs`'s git runner and watching this test stay green.
        */
        let sets_the_flag = text.lines().any(|line| {
            let trimmed = line.trim_start();
            line.contains("creation_flags(")
                && !trimmed.starts_with("//")
                && !trimmed.starts_with("*")
        });
        if !sets_the_flag {
            offenders.push(relative);
        }
    }

    assert!(
        imports_the_constructor.is_empty(),
        "these import from `cadre_process`, which hides their spawns from this scan:\n  {}\n\n\
         Call `cadre_process::command(..)` / `cadre_process::tokio_command(..)` qualified.",
        imports_the_constructor.join("\n  "),
    );

    assert!(
        offenders.is_empty(),
        "these spawn a process without hiding its console on Windows:\n  {}\n\n\
         Add `#[cfg(windows)] command.creation_flags(0x0800_0000);` (see `cadre-vcs/src/run.rs`), \
         or add the file to ALLOWED in this test with the reason it may show one.",
        offenders.join("\n  "),
    );

    let stale: Vec<&str> = ALLOWED
        .iter()
        .map(|(name, _)| *name)
        .filter(|name| !allowed_seen.contains(&(*name).to_string()))
        .collect();
    assert!(
        stale.is_empty(),
        "ALLOWED names files that no longer spawn anything: {stale:?}. \
         Remove them -- an allow-list nobody prunes is how this check stops checking.",
    );
}
