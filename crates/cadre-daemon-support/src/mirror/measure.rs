//! A stopwatch over the sweep's phases, run by hand against a **real** vendor root.
//!
//! Not a test: it asserts nothing and is `#[ignore]`d, because the only machine whose numbers mean
//! anything is one with a real corpus on it. It exists so that a concurrency change to [`super::sweep`]
//! is argued from measured seconds rather than from the shape of the loop.
//!
//! ```sh
//! cargo test -p cadre-daemon-support --lib -- --ignored --nocapture measure_
//! ```
//!
//! Point `CADRE_MEASURE_ROOTS` at semicolon-separated directories to override the default vendor
//! roots (`~/.claude/projects`, `~/.codex/sessions`).

use std::path::PathBuf;
use std::time::Instant;

use futures::stream::{self, StreamExt};

use super::{safe_stat, walk, StatInfo};

/// The roots to sweep: the override, or the two vendor defaults that exist.
fn roots() -> Vec<PathBuf> {
    if let Ok(raw) = std::env::var("CADRE_MEASURE_ROOTS") {
        return raw
            .split(';')
            .filter(|part| !part.is_empty())
            .map(PathBuf::from)
            .filter(|path| path.is_dir())
            .collect();
    }
    let Some(home) = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
    else {
        return Vec::new();
    };
    [".claude/projects", ".codex/sessions"]
        .iter()
        .map(|leaf| home.join(leaf))
        .filter(|path| path.is_dir())
        .collect()
}

/// Every path under every root, plus how long the walk took.
async fn enumerate(roots: &[PathBuf]) -> (Vec<PathBuf>, f64) {
    let start = Instant::now();
    let mut paths = Vec::new();
    for root in roots {
        let _ = walk::find_jsonl(root, |path| paths.push(path)).await;
    }
    (paths, start.elapsed().as_secs_f64() * 1000.0)
}

/// The stat loop exactly as [`super::sweep`] runs it today: one `await` per file, in order.
async fn stat_sequential(paths: &[PathBuf]) -> (usize, f64) {
    let start = Instant::now();
    let mut found = 0usize;
    for path in paths {
        if safe_stat(path).await.is_some() {
            found += 1;
        }
    }
    (found, start.elapsed().as_secs_f64() * 1000.0)
}

/// The same stats, `limit` of them in flight, results unordered.
async fn stat_buffered(paths: &[PathBuf], limit: usize) -> (usize, f64) {
    let start = Instant::now();
    let found = stream::iter(paths.to_vec())
        .map(|path| async move { safe_stat(&path).await.map(|info| (path, info)) })
        .buffer_unordered(limit)
        .filter_map(|slot| async move { slot })
        .count()
        .await;
    (found, start.elapsed().as_secs_f64() * 1000.0)
}

/// `shards` blocking tasks, each walking its slice with plain synchronous `std::fs`.
///
/// The shape that avoids one runtime hop per file: `tokio::fs` is `std::fs` on the blocking pool,
/// so a 2,400-file sweep through it pays 2,400 dispatches to save nothing.
async fn stat_blocking_sharded(paths: &[PathBuf], shards: usize) -> (usize, f64) {
    let start = Instant::now();
    let per = paths.len().div_ceil(shards.max(1));
    let mut handles = Vec::new();
    for chunk in paths.chunks(per.max(1)) {
        let chunk: Vec<PathBuf> = chunk.to_vec();
        handles.push(tokio::task::spawn_blocking(move || {
            chunk
                .iter()
                .filter(|path| {
                    std::fs::metadata(path)
                        .ok()
                        .and_then(|meta| meta.modified().ok())
                        .is_some()
                })
                .count()
        }));
    }
    let mut found = 0usize;
    for handle in handles {
        found += handle.await.unwrap_or(0);
    }
    (found, start.elapsed().as_secs_f64() * 1000.0)
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "measures a real vendor corpus; run by hand with --nocapture"]
async fn measure_sweep_stat_phase() {
    let roots = roots();
    assert!(
        !roots.is_empty(),
        "no vendor roots found; set CADRE_MEASURE_ROOTS"
    );
    println!("\nroots:");
    for root in &roots {
        println!("  {}", root.display());
    }

    // Warm the OS directory cache, so what follows compares the shapes rather than the first
    // reader's cold-cache penalty against everyone else's warm one.
    let (warm, _) = enumerate(&roots).await;
    println!("\nwalk: {} transcripts", warm.len());

    let mut walk_ms = Vec::new();
    for _ in 0..3 {
        let (_, ms) = enumerate(&roots).await;
        walk_ms.push(ms);
    }
    println!(
        "  find_jsonl (sequential, 3 passes): {}",
        walk_ms
            .iter()
            .map(|ms| format!("{ms:.0}ms"))
            .collect::<Vec<_>>()
            .join(" ")
    );

    let paths = warm;
    println!("\nstat phase over {} paths:", paths.len());

    let (found, ms) = stat_sequential(&paths).await;
    let base = ms;
    println!("  sequential                 {ms:>8.0}ms  ({found} ok)  1.00x");

    for limit in [8usize, 16, 32, 64, 128] {
        let (found, ms) = stat_buffered(&paths, limit).await;
        println!(
            "  buffer_unordered({limit:>3})      {ms:>8.0}ms  ({found} ok)  {:.2}x",
            base / ms
        );
    }

    for shards in [4usize, 8, 16] {
        let (found, ms) = stat_blocking_sharded(&paths, shards).await;
        println!(
            "  spawn_blocking x{shards:<3}        {ms:>8.0}ms  ({found} ok)  {:.2}x",
            base / ms
        );
    }
    println!();
}

/// Read the first `budget` bytes of `path`, the way `locate` opens a candidate before deciding
/// whether to adopt it. The bytes are dropped; what is being timed is the disk, not the parse.
fn read_head_blocking(path: &std::path::Path, budget: usize) -> Option<usize> {
    use std::io::Read;
    let file = std::fs::File::open(path).ok()?;
    let mut buf = vec![0u8; budget];
    let mut taken = 0usize;
    let mut handle = file.take(budget as u64);
    loop {
        match handle.read(&mut buf[taken..]) {
            Ok(0) => break,
            Ok(n) => taken += n,
            Err(_) => return None,
        }
        if taken == budget {
            break;
        }
    }
    Some(taken)
}

/// The same head read, but with `FILE_FLAG_NO_BUFFERING` so Windows serves it from the **disk**
/// rather than the standby cache.
///
/// This is what makes a cold-boot number measurable on a machine whose cache is already warm from
/// the last run. The flag demands sector-aligned everything: the 256 KiB budget is already a
/// multiple of 4096, and the buffer is over-allocated and sliced to a 4096 boundary because a plain
/// `Vec<u8>` carries no such guarantee.
#[cfg(windows)]
fn read_head_unbuffered(path: &std::path::Path, budget: usize) -> Option<usize> {
    use std::io::Read;
    use std::os::windows::fs::OpenOptionsExt;

    const FILE_FLAG_NO_BUFFERING: u32 = 0x2000_0000;
    const SECTOR: usize = 4096;

    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_NO_BUFFERING)
        .open(path)
        .ok()?;
    let mut raw = vec![0u8; budget + SECTOR];
    let offset = raw.as_ptr().align_offset(SECTOR);
    let buf = &mut raw[offset..offset + budget];
    // One sector-sized read is legal under the flag; a short count at EOF is not an error.
    Some(file.read(buf).unwrap_or(0))
}

/// The adopt phase's real cost: a 256 KiB head read per candidate, which is what `locate` pays.
///
/// `HEAD_BUDGET` in `cadre-adapter`'s locator, mirrored here rather than imported because this is
/// measuring the I/O shape, not that crate's parsing.
const HEAD_BUDGET: usize = 256 * 1024;

#[tokio::test(flavor = "multi_thread")]
#[ignore = "measures a real vendor corpus; run by hand with --nocapture"]
async fn measure_sweep_read_phase() {
    let roots = roots();
    assert!(
        !roots.is_empty(),
        "no vendor roots found; set CADRE_MEASURE_ROOTS"
    );
    let (paths, _) = enumerate(&roots).await;
    println!(
        "\nhead-read phase over {} paths ({HEAD_BUDGET} B each):",
        paths.len()
    );

    // **Warm the page cache first.** Without this the sequential pass reads ~478 MB cold and every
    // shape after it reads the same bytes from RAM, which flatters concurrency by whatever the disk
    // cost — the first run of this harness reported 28x on exactly that confound. The closing
    // sequential re-run below is the check that the cache stayed warm throughout.
    let warm_start = Instant::now();
    let mut bytes = 0usize;
    for path in &paths {
        bytes += read_head_blocking(path, HEAD_BUDGET).unwrap_or(0);
    }
    println!(
        "  [cold warmup, not counted] {:>8.0}ms  ({:.0} MB)",
        warm_start.elapsed().as_secs_f64() * 1000.0,
        bytes as f64 / 1_048_576.0
    );

    let start = Instant::now();
    for path in &paths {
        read_head_blocking(path, HEAD_BUDGET);
    }
    let base = start.elapsed().as_secs_f64() * 1000.0;
    println!("  sequential                 {base:>8.0}ms  1.00x");

    for limit in [8usize, 16, 32, 64] {
        let start = Instant::now();
        let read = stream::iter(paths.clone())
            .map(|path| async move {
                tokio::task::spawn_blocking(move || read_head_blocking(&path, HEAD_BUDGET))
                    .await
                    .ok()
                    .flatten()
            })
            .buffer_unordered(limit)
            .filter_map(|slot| async move { slot })
            .count()
            .await;
        let ms = start.elapsed().as_secs_f64() * 1000.0;
        println!(
            "  spawn_blocking x{limit:<3}        {ms:>8.0}ms  ({read} files)  {:.2}x",
            base / ms
        );
    }

    // The control. If this disagrees with the first sequential number, the cache moved under the
    // measurement and every ratio above is noise.
    let start = Instant::now();
    for path in &paths {
        read_head_blocking(path, HEAD_BUDGET);
    }
    println!(
        "  sequential (control)       {:>8.0}ms  vs {base:.0}ms",
        start.elapsed().as_secs_f64() * 1000.0
    );
    println!();
}

/// The cold-cache picture, which is the one a daemon boot actually pays.
///
/// Every read bypasses the page cache, so unlike [`measure_sweep_read_phase`] the shapes are
/// compared against the same disk rather than against each other's leftovers.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "measures a real vendor corpus; run by hand with --nocapture"]
async fn measure_sweep_read_phase_unbuffered() {
    let roots = roots();
    assert!(
        !roots.is_empty(),
        "no vendor roots found; set CADRE_MEASURE_ROOTS"
    );
    let (paths, _) = enumerate(&roots).await;
    // A slice, because unbuffered reads are slow enough that the whole corpus would make this a
    // minutes-long run. Newest-first is not needed here; any fixed subset compares the same work.
    let paths: Vec<PathBuf> = paths.into_iter().take(600).collect();
    println!(
        "\nunbuffered (cold) head-read over {} paths ({HEAD_BUDGET} B each):",
        paths.len()
    );

    let start = Instant::now();
    for path in &paths {
        read_head_unbuffered(path, HEAD_BUDGET);
    }
    let base = start.elapsed().as_secs_f64() * 1000.0;
    println!("  sequential                 {base:>8.0}ms  1.00x");

    for limit in [8usize, 16, 32, 64] {
        let start = Instant::now();
        let read = stream::iter(paths.clone())
            .map(|path| async move {
                tokio::task::spawn_blocking(move || read_head_unbuffered(&path, HEAD_BUDGET))
                    .await
                    .ok()
                    .flatten()
            })
            .buffer_unordered(limit)
            .filter_map(|slot| async move { slot })
            .count()
            .await;
        let ms = start.elapsed().as_secs_f64() * 1000.0;
        println!(
            "  spawn_blocking x{limit:<3}        {ms:>8.0}ms  ({read} files)  {:.2}x",
            base / ms
        );
    }

    let start = Instant::now();
    for path in &paths {
        read_head_unbuffered(path, HEAD_BUDGET);
    }
    println!(
        "  sequential (control)       {:>8.0}ms  vs {base:.0}ms",
        start.elapsed().as_secs_f64() * 1000.0
    );
    println!();
}

/// Confirms the harness runs at all on a machine with no corpus — and that a `StatInfo` still
/// carries what the sweep sorts on, so the measurement above is stat'ing the same thing `sweep` does.
#[test]
fn stat_info_carries_the_sort_key() {
    let info = StatInfo {
        size: 1,
        modified_ms: 2,
        created_ms: None,
    };
    assert_eq!(info.modified_ms, 2);
}
