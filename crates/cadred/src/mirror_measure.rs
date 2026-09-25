//! A stopwatch over the **real** locator, run by hand against a real vendor corpus.
//!
//! The twin of `cadre_daemon_support::mirror::measure`, which can only measure a proxy: that crate
//! does not depend on `cadre-adapter`, so it timed a fixed 256 KiB head read. `locate_claude` stops
//! at the first record carrying a `cwd`, which is usually far less — so the proxy overstates the
//! adopt phase, and this measures what the sweep actually pays.
//!
//! ```sh
//! cargo test -p cadred --lib -- --ignored --nocapture measure_locate
//! ```

use std::path::PathBuf;
use std::time::Instant;

use cadre_protocol::generated::Vendor;
use futures::stream::{self, StreamExt};

/// Every `.jsonl` under `root`, found with a plain synchronous walk — the walk itself is 23 ms and
/// is not what this measures.
fn collect_jsonl(root: &std::path::Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        match entry.file_type() {
            Ok(kind) if kind.is_dir() => collect_jsonl(&path, out),
            Ok(kind) if kind.is_file() => {
                if path.extension().is_some_and(|ext| ext == "jsonl") {
                    out.push(path);
                }
            }
            _ => {}
        }
    }
}

/// The vendor roots on this machine, paired with the vendor that owns each.
fn corpus() -> Vec<(Vendor, Vec<PathBuf>)> {
    let Some(home) = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
    else {
        return Vec::new();
    };
    [
        (Vendor::Claude, home.join(".claude/projects")),
        (Vendor::Codex, home.join(".codex/sessions")),
    ]
    .into_iter()
    .filter(|(_, root)| root.is_dir())
    .map(|(vendor, root)| {
        let mut paths = Vec::new();
        collect_jsonl(&root, &mut paths);
        (vendor, paths)
    })
    .collect()
}

async fn locate_one(vendor: Vendor, path: &std::path::Path) -> bool {
    match vendor {
        Vendor::Claude => cadre_adapter::claude_tail::locate_claude(path)
            .await
            .is_some(),
        Vendor::Codex => cadre_adapter::codex_tail::locate_codex(path)
            .await
            .is_some(),
        Vendor::Gemini => false,
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "measures a real vendor corpus; run by hand with --nocapture"]
async fn measure_locate_phase() {
    let corpus = corpus();
    assert!(!corpus.is_empty(), "no vendor roots on this machine");

    for (vendor, paths) in &corpus {
        println!("\n{vendor:?}: {} transcripts", paths.len());

        // Warm the cache so the sequential pass is not the only one paying for cold disk — the
        // mistake that made an earlier version of this harness report 28x.
        let mut adopted = 0usize;
        for path in paths {
            if locate_one(*vendor, path).await {
                adopted += 1;
            }
        }
        println!("  [warmup, not counted] {adopted} located");

        let start = Instant::now();
        for path in paths {
            locate_one(*vendor, path).await;
        }
        let base = start.elapsed().as_secs_f64() * 1000.0;
        println!("  sequential                 {base:>8.0}ms  1.00x");

        for limit in [8usize, 16, 32, 64] {
            let start = Instant::now();
            let done = stream::iter(paths.clone())
                .map(|path| {
                    let vendor = *vendor;
                    async move { locate_one(vendor, &path).await }
                })
                .buffer_unordered(limit)
                .filter(|found| {
                    let found = *found;
                    async move { found }
                })
                .count()
                .await;
            let ms = start.elapsed().as_secs_f64() * 1000.0;
            println!(
                "  buffer_unordered({limit:>3})      {ms:>8.0}ms  ({done} located)  {:.2}x",
                base / ms
            );
        }

        // The control: if this drifts from the first sequential number, the ratios above are noise.
        let start = Instant::now();
        for path in paths {
            locate_one(*vendor, path).await;
        }
        println!(
            "  sequential (control)       {:>8.0}ms  vs {base:.0}ms",
            start.elapsed().as_secs_f64() * 1000.0
        );
    }
    println!();
}
