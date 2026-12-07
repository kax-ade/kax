//! Measure [`MirrorDiscovery`] against this machine's real transcript corpus.
//!
//! `2026-08-06-rust-engine-port-evaluation.md` §3.4 attributed **425–460 MB of RSS** to mirror
//! discovery, and `2026-08-06-mirror-indexing-footprint-design.md` §2.1 refined that to
//! **417–425 MB**, all of it in the eager `adapter.start()` that read every fresh transcript at
//! offset 0. That call is gone from the TypeScript (design D1, shipped) and is gone from this port.
//! Nobody had measured the Rust side, so this is that measurement, and it is a *program* rather
//! than a paragraph so the next person can re-run it.
//!
//! ```text
//! cargo run --release -p cadre-daemon-support --example mirror_footprint
//! ```
//!
//! Release, always: the whole point of the port is footprint, and a debug build measures the
//! wrong thing (`crates/Cargo.toml` says so too).
//!
//! It runs against `~/.claude/projects` and `~/.codex/sessions` **read-only** — `MirrorDiscovery`
//! never writes to a vendor root — with a manager that records counts and a locator that is the
//! bounded 64 KiB first-line read `@cadre/adapter` performs.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Instant;

use cadre_daemon_support::mirror::{
    DeferredMirror, MirrorAdapter, MirrorDiscovery, MirrorDiscoveryOptions, MirrorLocation,
    MirrorLocator, MirrorManager, MirrorSource, MirrorStartOptions, MirrorStatus, MirrorTuning,
};
use cadre_protocol::generated::Vendor;

struct CountingManager {
    registered: AtomicUsize,
}

#[async_trait::async_trait]
impl MirrorManager<()> for CountingManager {
    fn is_claimed(&self, _id: &str) -> bool {
        false
    }
    fn mark_modified(&self, _session_id: &str, _modified_at: &str) {}
    fn mark_status(&self, _session_id: &str, _status: MirrorStatus) {}
    fn mark_title(&self, _session_id: &str, _title: Option<&str>) {}
    fn register_deferred_mirror(&self, _mirror: DeferredMirror<()>) {
        self.registered.fetch_add(1, Ordering::Relaxed);
    }
    async fn drop_mirror(&self, _session_id: &str) {}
    async fn refresh_liveness(&self) {}
}

/// The adapter is never called — that is the property under measurement — so it only has to exist.
struct NeverStarts;

#[async_trait::async_trait]
impl MirrorAdapter<()> for NeverStarts {
    async fn start(&self, _options: MirrorStartOptions) -> Result<(), String> {
        panic!("discovery started a tailer; the whole 417 MB is back");
    }
}

/// `locateClaude` / `locateCodex`, reduced to what they cost: **at most 64 KiB**, one JSON line.
struct FirstLineLocator {
    vendor: Vendor,
}

#[async_trait::async_trait]
impl MirrorLocator for FirstLineLocator {
    async fn locate(&self, path: &Path) -> Option<MirrorLocation> {
        use tokio::io::AsyncReadExt as _;
        let mut file = tokio::fs::File::open(path).await.ok()?;
        let mut buffer = vec![0u8; 64 * 1024];
        let read = file.read(&mut buffer).await.ok()?;
        let text = String::from_utf8_lossy(&buffer[..read]);
        let first = text.lines().next()?;
        let value: serde_json::Value = serde_json::from_str(first).ok()?;
        let (session_id, cwd) = match self.vendor {
            Vendor::Claude => (
                path.file_stem()?.to_str()?.to_string(),
                value.get("cwd")?.as_str()?.to_string(),
            ),
            Vendor::Codex => {
                let payload = value.get("payload")?;
                (
                    payload.get("id")?.as_str()?.to_string(),
                    payload.get("cwd")?.as_str()?.to_string(),
                )
            }
            // An ACP vendor writes no transcript to walk, so it contributes nothing to this
            // footprint measurement — see D12.
            Vendor::Gemini => return None,
        };
        Some(MirrorLocation {
            vendor: self.vendor,
            resume_id: session_id.clone(),
            session_id,
            cwd,
            parent_session_id: None,
            parent_tool_call_id: None,
            subagent_path: None,
            spawn_source: None,
            spawn_source_detail: None,
        })
    }
}

fn source(vendor: Vendor, root: PathBuf) -> MirrorSource<()> {
    MirrorSource {
        vendor,
        roots: vec![root],
        index_watches: Vec::new(),
        locate: Arc::new(FirstLineLocator { vendor }),
        adapter: Arc::new(NeverStarts),
    }
}

fn corpus(root: &Path) -> (usize, u64) {
    fn walk(dir: &Path, files: &mut usize, bytes: &mut u64) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                walk(&entry.path(), files, bytes);
            } else if entry.path().extension().is_some_and(|ext| ext == "jsonl") {
                *files += 1;
                *bytes += entry.metadata().map(|m| m.len()).unwrap_or(0);
            }
        }
    }
    let (mut files, mut bytes) = (0, 0);
    walk(root, &mut files, &mut bytes);
    (files, bytes)
}

#[tokio::main]
async fn main() {
    let home = cadre_daemon_support::home::home_dir();
    let claude_root = home.join(".claude").join("projects");
    let codex_root = home.join(".codex").join("sessions");

    let (claude_files, claude_bytes) = corpus(&claude_root);
    let (codex_files, codex_bytes) = corpus(&codex_root);
    println!(
        "corpus: {} files / {:.2} GB under {}\n        {} files / {:.2} GB under {}",
        claude_files,
        claude_bytes as f64 / 1e9,
        claude_root.display(),
        codex_files,
        codex_bytes as f64 / 1e9,
        codex_root.display(),
    );

    let baseline = rss_bytes();
    let manager = Arc::new(CountingManager {
        registered: AtomicUsize::new(0),
    });
    let discovery = Arc::new(MirrorDiscovery::new(MirrorDiscoveryOptions {
        manager: Arc::clone(&manager) as Arc<dyn MirrorManager<()>>,
        sources: vec![
            source(Vendor::Claude, claude_root),
            source(Vendor::Codex, codex_root),
        ],
        machine_id: "measure".into(),
        binding_id: None,
        // Nothing is published from a measurement run; see `MirrorDiscoveryOptions::publish_scope`.
        publish_scope: None,
        route: None,
        tuning: MirrorTuning::default(),
        now_ms: None,
    }));

    for pass in 1..=3 {
        let started = Instant::now();
        discovery.scan_once().await;
        println!(
            "pass {pass}: {:>7.1} ms   tracked {:>4}   listed {:>4}   RSS {:>7.1} MB (+{:.1} MB)",
            started.elapsed().as_secs_f64() * 1000.0,
            discovery.tracked_len(),
            manager.registered.load(Ordering::Relaxed),
            rss_bytes() as f64 / 1e6,
            (rss_bytes().saturating_sub(baseline)) as f64 / 1e6,
        );
    }
    println!(
        "baseline RSS before the first scan: {:.1} MB",
        baseline as f64 / 1e6
    );
}

#[cfg(windows)]
fn rss_bytes() -> usize {
    use windows_sys::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcess;
    // SAFETY: the struct is zeroed and its size is passed as the API requires.
    unsafe {
        let mut counters: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
        counters.cb = u32::try_from(std::mem::size_of::<PROCESS_MEMORY_COUNTERS>()).unwrap();
        if GetProcessMemoryInfo(GetCurrentProcess(), &raw mut counters, counters.cb) == 0 {
            return 0;
        }
        counters.WorkingSetSize
    }
}

#[cfg(not(windows))]
fn rss_bytes() -> usize {
    // `/proc/self/statm` field 2 is the resident set in pages. macOS has no equivalent file and
    // would need `task_info`; this example is a Windows/Linux measurement tool and says so rather
    // than reporting a fabricated number.
    std::fs::read_to_string("/proc/self/statm")
        .ok()
        .and_then(|raw| raw.split_whitespace().nth(1)?.parse::<usize>().ok())
        .map_or(0, |pages| pages * 4096)
}
