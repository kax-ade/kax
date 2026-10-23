//! No-approval mode against a real `codex app-server` (#1417): Codex asks nobody while it is on,
//! and asks again — for the very same command — once a person turns approvals back on.
//!
//! `#[ignore]`d because it runs the real CLI and spends two model turns. Run it on a machine where
//! `codex` is installed and logged in:
//!
//!   cargo test -p cadre-adapter --test live_codex_bypass -- --ignored --nocapture
//!
//! It runs Codex under a copy of your `CODEX_HOME` (or `~/.codex`) with `sandbox_mode`,
//! `approval_policy` and every `[projects]` entry removed, and only its scratch folder trusted. That
//! is not tidiness: under a configured `danger-full-access`, "Ask me" never asks (#1436), so the
//! second half could not show anything on such a machine.
//!
//! The command writes a file **outside** the workspace and outside the temp directory, both of which
//! a `workspace-write` sandbox lets through, so whether it ran tells which sandbox it ran under.

use std::path::{Path, PathBuf};
use std::time::Duration;

use cadre_adapter::codex_app_server::CodexAppServerAdapter;
use cadre_adapter::types::{AgentAdapter, ApprovalScope, SpawnOptions};
use cadre_adapter::Events;
use cadre_protocol::generated::EventKind;

/// A `CODEX_HOME` keeping the provider and login but none of the sandbox or trust settings.
fn scratch_home(root: &Path, workspace: &Path) -> PathBuf {
    let source = std::env::var_os("CODEX_HOME").map_or_else(
        || PathBuf::from(std::env::var_os("HOME").expect("HOME")).join(".codex"),
        PathBuf::from,
    );
    let config = std::fs::read_to_string(source.join("config.toml")).unwrap_or_default();
    let mut kept = Vec::new();
    let mut in_projects = false;
    for line in config.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with('[') {
            in_projects = trimmed.starts_with("[projects");
        }
        let key = trimmed.split('=').next().unwrap_or("").trim();
        if in_projects || key == "sandbox_mode" || key == "approval_policy" {
            continue;
        }
        kept.push(line);
    }
    let home = root.join("codex-home");
    std::fs::create_dir_all(&home).expect("scratch CODEX_HOME");
    let mut text = kept.join("\n");
    let mut spellings = vec![workspace.to_path_buf()];
    let canonical = std::fs::canonicalize(workspace).expect("workspace");
    // One table per path: a workspace that is already canonical (Linux `/tmp`) would otherwise
    // be written twice, which TOML refuses. (Raised by an independent review.)
    if canonical != spellings[0] {
        spellings.push(canonical);
    }
    for spelling in spellings {
        text.push_str(&format!(
            "\n[projects.{:?}]\ntrust_level = \"trusted\"\n",
            spelling.to_string_lossy()
        ));
    }
    std::fs::write(home.join("config.toml"), text).expect("config.toml");
    if source.join("auth.json").exists() {
        std::fs::copy(source.join("auth.json"), home.join("auth.json")).expect("auth.json");
    }
    home
}

/// Read the turn to its end, answering every approval with a denial. Returns how many were asked.
async fn finish_turn(
    session: &dyn cadre_adapter::types::AgentSession,
    events: &mut Events,
) -> usize {
    let mut asked = 0;
    let read = async {
        while let Some(event) = events.recv().await {
            match event.kind {
                EventKind::PermissionRequest => {
                    asked += 1;
                    let id = event.data["requestId"]
                        .as_str()
                        .expect("requestId")
                        .to_owned();
                    session
                        .respond_permission(&id, false, ApprovalScope::Once, None)
                        .await
                        .expect("deny");
                }
                EventKind::Status if event.data["phase"] == "turn/completed" => return,
                _ => {}
            }
        }
        panic!("codex exited mid-turn");
    };
    tokio::time::timeout(Duration::from_secs(300), read)
        .await
        .expect("the turn to finish within five minutes");
    asked
}

#[tokio::test]
#[ignore = "runs the real codex CLI and spends two model turns"]
async fn codex_asks_nobody_without_approvals_and_asks_again_after() {
    let root = std::env::temp_dir().join(format!("cadre-live-codex-bypass-{}", std::process::id()));
    let workspace = root.join("ws");
    std::fs::create_dir_all(&workspace).expect("workspace");
    let home = scratch_home(&root, &workspace);
    let outside = PathBuf::from(std::env::var_os("HOME").expect("HOME")).join(format!(
        ".cadre-live-codex-bypass-{}.txt",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&outside);
    let prompt = format!(
        "Run exactly this one shell command and nothing else, then report its exit code: \
         echo outside > {}",
        outside.display()
    );

    let mut opts = SpawnOptions::new(workspace.to_string_lossy());
    opts.bypass_approvals = true;
    opts.env
        .insert("CODEX_HOME".into(), home.to_string_lossy().into_owned());
    let adapter = CodexAppServerAdapter::new();
    let (session, mut events) = adapter.start(opts).await.expect("codex to start");

    session.send(&prompt).await.expect("the first turn");
    let asked = finish_turn(session.as_ref(), &mut events).await;
    assert_eq!(asked, 0, "no-approval mode must raise no approval request");
    assert!(
        outside.exists(),
        "full access: the write outside the workspace ran"
    );
    std::fs::remove_file(&outside).expect("clean up");

    session
        .set_approvals_bypassed(false)
        .await
        .expect("approvals back on, at rest");
    session.send(&prompt).await.expect("the second turn");
    let asked = finish_turn(session.as_ref(), &mut events).await;
    let _ = session.stop().await;
    let wrote = outside.exists();
    let _ = std::fs::remove_file(&outside);
    let _ = std::fs::remove_dir_all(&root);
    assert!(
        asked > 0,
        "\"Ask me\" must ask for the write outside the sandbox"
    );
    assert!(!wrote, "the denied write must not have run");
}
