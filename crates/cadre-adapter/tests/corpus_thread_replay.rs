//! A diagnostic, not a gate: replay this machine's real Claude transcripts through
//! [`ClaudeThread`] the way a *live tail* drives it, and report what the reader would never see.
//!
//! `#[ignore]` because it reads `~/.claude/projects`, which CI does not have. Run it with
//! `cargo test -p cadre-adapter --test corpus_thread_replay -- --ignored --nocapture`, or point
//! `CADRE_CORPUS` at another root.
//!
//! **Why streaming and batch are both measured.** The backfill window is resolved as one batch, so
//! pass 1 of `flush` can prune a branch before any of it reaches the wire. A live tail flushes each
//! poll's lines instead — usually one at a time — so the same file resolves through a different
//! sequence of states. If the two disagree, the mirror shows one thing to a reader who attaches
//! after the fact and a different thing to one who was watching.

use std::fs;
use std::path::{Path, PathBuf};

use cadre_adapter::claude_tail::{ClaudeThread, ThreadItem};

fn corpus_root() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("CADRE_CORPUS") {
        return Some(PathBuf::from(explicit));
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()?;
    Some(Path::new(&home).join(".claude").join("projects"))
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

/// Uuids the thread emitted, in order.
fn emitted_uuids(items: &[ThreadItem]) -> Vec<String> {
    items
        .iter()
        .filter_map(|item| match item {
            ThreadItem::Record { record, .. } => record
                .as_ref()
                .and_then(|r| r.get("uuid"))
                .and_then(|u| u.as_str())
                .map(str::to_string),
            ThreadItem::Marker { .. } => None,
        })
        .collect()
}

/// Every line flushed on its own, as a 250ms poll over a file someone is typing into does it.
fn replay_streaming(lines: &[String]) -> Vec<String> {
    let mut thread = ClaudeThread::default();
    let mut seen = Vec::new();
    for line in lines {
        thread.push(line.clone());
        seen.extend(emitted_uuids(&thread.flush()));
    }
    seen
}

/// The whole file as one batch, as the backfill window does it.
fn replay_batch(lines: &[String]) -> Vec<String> {
    let mut thread = ClaudeThread::default();
    for line in lines {
        thread.push(line.clone());
    }
    emitted_uuids(&thread.flush())
}

/// Uuids of records the file actually holds, in file order.
fn file_uuids(lines: &[String]) -> Vec<String> {
    lines
        .iter()
        .filter_map(|line| {
            serde_json::from_str::<serde_json::Value>(line)
                .ok()
                .filter(serde_json::Value::is_object)
                .and_then(|r| r.get("uuid").and_then(|u| u.as_str()).map(str::to_string))
        })
        .collect()
}

#[test]
#[ignore = "reads this machine's ~/.claude/projects"]
fn replay_the_corpus() {
    let Some(root) = corpus_root() else {
        eprintln!("no home directory; set CADRE_CORPUS");
        return;
    };
    let files = jsonl_files(&root);
    assert!(
        !files.is_empty(),
        "no .jsonl transcripts under {}",
        root.display()
    );

    let mut total_records = 0usize;
    let mut total_dropped_streaming = 0usize;
    let mut total_dropped_batch = 0usize;
    // Files where the reader would go silent: the last stretch of the file never reaches the wire.
    let mut dead_tails: Vec<(PathBuf, usize, usize)> = Vec::new();
    // Files where a live watcher and a late attacher disagree.
    let mut disagreements: Vec<(PathBuf, usize, usize)> = Vec::new();

    for path in &files {
        let Ok(text) = fs::read_to_string(path) else {
            continue;
        };
        let lines: Vec<String> = text
            .lines()
            .map(str::to_string)
            .filter(|l| !l.trim().is_empty())
            .collect();
        if lines.is_empty() {
            continue;
        }
        let present = file_uuids(&lines);
        if present.is_empty() {
            continue;
        }
        let streaming = replay_streaming(&lines);
        let batch = replay_batch(&lines);

        total_records += present.len();
        total_dropped_streaming += present.len().saturating_sub(streaming.len());
        total_dropped_batch += present.len().saturating_sub(batch.len());

        if streaming.len() != batch.len() {
            disagreements.push((path.clone(), streaming.len(), batch.len()));
        }

        // How many of the file's final records were dropped by the streaming replay? A live
        // reader watching this session sees nothing after that point, however much Claude writes.
        let emitted: std::collections::HashSet<&String> = streaming.iter().collect();
        let mut dead = 0usize;
        for uuid in present.iter().rev() {
            if emitted.contains(uuid) {
                break;
            }
            dead += 1;
        }
        if dead > 0 {
            dead_tails.push((path.clone(), dead, present.len()));
        }
    }

    dead_tails.sort_by_key(|(_, dead, _)| std::cmp::Reverse(*dead));

    println!("\n=== corpus: {} ===", root.display());
    println!("files                     {}", files.len());
    println!("records                   {total_records}");
    println!("dropped (streaming/live)  {total_dropped_streaming}");
    println!("dropped (batch/backfill)  {total_dropped_batch}");
    println!("files whose tail is dead  {}", dead_tails.len());
    println!("streaming vs batch differ {}", disagreements.len());

    println!("\n--- worst dead tails (a live reader stops here) ---");
    for (path, dead, total) in dead_tails.iter().take(25) {
        println!("{dead:>6} of {total:<6} {}", path.display());
    }

    println!("\n--- streaming/batch disagreements ---");
    for (path, streaming, batch) in disagreements.iter().take(25) {
        println!(
            "streaming {streaming:>6}  batch {batch:>6}  {}",
            path.display()
        );
    }
}
