//! **Against the real Codex corpus on this machine**: every rollout under `~/.codex/sessions` (or
//! `CADRE_CODEX_CORPUS`), through the rollout normalizer, checking that the tool items a current
//! Codex persists come out as the tool events a live session draws.
//!
//! `#[ignore]`d for `corpus_thread_replay.rs`'s reason: it reads a person's own history, which CI
//! does not have. Run it after touching `codex_tail`:
//!
//! ```text
//! cargo test -p cadre-adapter --test corpus_codex_rollouts -- --ignored --nocapture
//! ```
//!
//! What it asserts, per rollout, is the property the "Edited N files" card and the diff stand on:
//! every `FileChange` item becomes **one `fileChange` call and one result on the same id**, carrying
//! `changes` as a list whose every element has a `path`, a `kind.type` and a string `diff`. And every
//! `web_search_call` that has an id is answered, so no search row is left running for ever.

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};

use cadre_adapter::codex_tail::normalize_codex_rollout;
use cadre_adapter::mirror::TranscriptNormalizeOptions;
use cadre_protocol::generated::EventKind;
use serde_json::Value;

fn corpus_root() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("CADRE_CODEX_CORPUS") {
        return Some(PathBuf::from(explicit));
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()?;
    Some(Path::new(&home).join(".codex").join("sessions"))
}

fn jsonl_files(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path.extension().is_some_and(|e| e == "jsonl") {
                out.push(path);
            }
        }
    }
    out.sort();
    out
}

#[test]
#[ignore = "reads the Codex rollouts on this machine; run with --ignored"]
fn every_persisted_file_change_becomes_a_paired_file_change_call() {
    let Some(root) = corpus_root() else {
        panic!("no home directory to find ~/.codex/sessions under");
    };
    let files = jsonl_files(&root);
    assert!(!files.is_empty(), "no rollouts under {}", root.display());

    let opts = TranscriptNormalizeOptions::default();
    let (mut items, mut calls, mut searches) = (0usize, 0usize, 0usize);
    let mut problems: Vec<String> = Vec::new();
    for file in &files {
        let Ok(text) = fs::read_to_string(file) else {
            continue;
        };
        // Every call, of every tool, queued under its id; a result answers the *earliest unanswered*
        // one — the rule the client's diff model and transcript pair by. So a result consumed by a
        // different tool's call under the same id shows up here as the edit left unanswered.
        //
        // A result may also arrive *before* its call: Codex writes a `WebSearch` item one line ahead
        // of its `web_search_call` (measured). `convert.ts` indexes every call before pairing for
        // exactly that case, so a result with no call yet is held for the call that follows.
        let mut unanswered: HashMap<String, VecDeque<Option<&'static str>>> = HashMap::new();
        let mut early: HashMap<String, usize> = HashMap::new();
        for line in text.lines() {
            if line.contains("\"FileChange\"") && line.contains("\"item_completed\"") {
                items += 1;
            }
            for event in normalize_codex_rollout(line, &opts) {
                let Some(id) = event.data.get("toolCallId").and_then(Value::as_str) else {
                    continue;
                };
                let id = id.to_string();
                match event.kind {
                    EventKind::ToolCall => {
                        let tracked = match event.data.get("name").and_then(Value::as_str) {
                            Some("fileChange") => {
                                calls += 1;
                                let changes = event.data["input"]["changes"]
                                    .as_array()
                                    .cloned()
                                    .unwrap_or_default();
                                let well_formed = !changes.is_empty()
                                    && changes.iter().all(|c| {
                                        c["path"].is_string()
                                            && c["kind"]["type"].is_string()
                                            && c["diff"].is_string()
                                    });
                                if !well_formed {
                                    problems.push(format!(
                                        "{}: malformed changes on {id}",
                                        file.display()
                                    ));
                                }
                                Some("fileChange")
                            }
                            Some("web_search") => {
                                searches += 1;
                                Some("web_search")
                            }
                            _ => None,
                        };
                        match early.get_mut(&id) {
                            Some(held) if *held > 0 => *held -= 1,
                            _ => unanswered.entry(id).or_default().push_back(tracked),
                        }
                    }
                    EventKind::ToolResult => match unanswered.get_mut(&id) {
                        Some(queue) if !queue.is_empty() => {
                            queue.pop_front();
                        }
                        _ => *early.entry(id).or_default() += 1,
                    },
                    _ => {}
                }
            }
        }
        for (id, queue) in unanswered {
            for tool in queue.into_iter().flatten() {
                problems.push(format!("{}: {tool} {id} is never answered", file.display()));
            }
        }
    }
    eprintln!(
        "{} rollouts: {items} FileChange items -> {calls} fileChange calls; {searches} web searches",
        files.len()
    );
    assert_eq!(
        items, calls,
        "every FileChange item must become exactly one fileChange call"
    );
    assert!(
        problems.is_empty(),
        "{} problem(s):\n{}",
        problems.len(),
        problems.join("\n")
    );
}
