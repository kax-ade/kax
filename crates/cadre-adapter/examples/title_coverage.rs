//! What fraction of the transcripts on this machine get a title, and from which tier.
//!
//! Issue #436 turns on a claim about real data — that Claude ships a title for most conversations
//! and Codex ships none — so the claim is re-measurable rather than a sentence in a commit message.
//! The companion to `cadre-daemon-support/examples/mirror_footprint.rs`, and read-only like it.
//!
//! ```sh
//! cargo run --release -p cadre-adapter --example title_coverage
//! ```
//!
//! Roots default to `~/.claude/projects` and `~/.codex/sessions`; pass paths to override.

use std::path::{Path, PathBuf};
use std::time::Instant;

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let home = dirs_home();
    let roots: Vec<PathBuf> = if args.is_empty() {
        vec![
            home.join(".claude").join("projects"),
            home.join(".codex").join("sessions"),
        ]
    } else {
        args.iter().map(PathBuf::from).collect()
    };

    for root in roots {
        let claude = root.to_string_lossy().contains(".claude");
        let mut files = Vec::new();
        collect(&root, &mut files);
        // Only what discovery would adopt: `locate` refuses subagent transcripts, non-interactive
        // rollouts and files whose opening records are not written yet, so counting the raw walk
        // would flatter the vendor tier by measuring files nothing ever lists.
        let started = Instant::now();
        let (mut located, mut vendor, mut prompt, mut none) = (0u32, 0u32, 0u32, 0u32);
        for path in &files {
            let is_session = if claude {
                cadre_adapter::claude_tail::locate_claude(path)
                    .await
                    .is_some()
            } else {
                cadre_adapter::codex_tail::locate_codex(path)
                    .await
                    .is_some()
            };
            if !is_session {
                continue;
            }
            located += 1;
            if claude {
                // The two tiers separately, so "how many did the vendor name" is answerable.
                match cadre_adapter::claude_tail::claude_title(path).await {
                    None => none += 1,
                    Some(_) => {
                        // Re-asked with the tail window alone: a title that survives it came from
                        // the vendor, and one that does not came from the first prompt.
                        if vendor_titled(path).await {
                            vendor += 1;
                        } else {
                            prompt += 1;
                        }
                    }
                }
            } else {
                match cadre_adapter::codex_tail::codex_title(path).await {
                    None => none += 1,
                    Some(_) => prompt += 1,
                }
            }
        }
        let pct = |n: u32| {
            if located == 0 {
                0.0
            } else {
                f64::from(n) * 100.0 / f64::from(located)
            }
        };
        println!("{}", root.display());
        println!("  files walked      {}", files.len());
        println!("  located sessions  {located}");
        println!("  vendor title      {vendor} ({:.1}%)", pct(vendor));
        println!("  first prompt      {prompt} ({:.1}%)", pct(prompt));
        println!("  neither           {none} ({:.1}%)", pct(none));
        println!("  elapsed           {:?}", started.elapsed());
    }
}

/// Whether the file's tail window holds an `ai-title`. Duplicated from the private tier so the
/// example can attribute a title without widening the crate's surface for a measurement.
async fn vendor_titled(path: &Path) -> bool {
    for line in
        cadre_adapter::mirror::title::tail_lines(path, cadre_adapter::mirror::title::TAIL_BUDGET)
            .await
    {
        let Ok(record) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        if record.get("type") == Some(&serde_json::json!("ai-title")) {
            return true;
        }
    }
    false
}

fn collect(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect(&path, out);
        } else if path.extension().is_some_and(|e| e == "jsonl") {
            out.push(path);
        }
    }
}

fn dirs_home() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_default()
}
