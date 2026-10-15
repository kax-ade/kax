//! `fs.readFile` flow control (#995): a read streams against the connection's outbox, and one
//! connection's reads are capped.
//!
//! Every test here drives a consumer whose outbox the test controls — it reports a `buffered_bytes`
//! that rises with each frame and falls only when the test drains it — because "a large read never
//! buffers more than the bound" is a claim about what the daemon does *while the consumer is slow*,
//! and an instant consumer cannot show it.

use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use cadre_fs::authorizer::FsRootKind;
use cadre_fs::manager::FsCommand;
use cadre_fs::{FsAuthorizer, FsManager, FsManagerBuilder, FsRootGrant, ReplyContext};
use cadre_protocol::generated::{
    BinaryFrameHeader, DaemonEvent, FsReadFileCmd, RequestCancel, Role,
};
use serde_json::Value;

const KIB: usize = 1024;
const MIB: usize = 1024 * KIB;

/// A consumer with an outbox: frames add to it, and it drains only at the rate the test sets.
struct Slow {
    connection_id: String,
    buffered: AtomicU64,
    max_buffered: AtomicU64,
    /// Bytes drained per tick; 0 is a consumer that has stopped reading.
    drain_per_tick: AtomicU64,
    frames: Mutex<Vec<(BinaryFrameHeader, Vec<u8>)>>,
    events: Mutex<Vec<DaemonEvent>>,
    stop: AtomicBool,
}

impl Slow {
    /// Start a consumer and its drain task. `initial` pre-fills the outbox, as other traffic would.
    fn start(initial: u64, drain_per_tick: u64) -> Arc<Self> {
        let slow = Arc::new(Self {
            connection_id: "c1".into(),
            buffered: AtomicU64::new(initial),
            max_buffered: AtomicU64::new(initial),
            drain_per_tick: AtomicU64::new(drain_per_tick),
            frames: Mutex::new(Vec::new()),
            events: Mutex::new(Vec::new()),
            stop: AtomicBool::new(false),
        });
        // Weak, so the task does not keep the consumer alive and ends when the test drops it.
        let weak = Arc::downgrade(&slow);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(2)).await;
                let Some(drain) = weak.upgrade() else { return };
                if drain.stop.load(Ordering::SeqCst) {
                    return;
                }
                let n = drain.drain_per_tick.load(Ordering::SeqCst);
                let _ = drain
                    .buffered
                    .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |b| {
                        Some(b.saturating_sub(n))
                    });
            }
        });
        slow
    }
    fn drain_at(&self, per_tick: u64) {
        self.drain_per_tick.store(per_tick, Ordering::SeqCst);
    }
    fn results(&self) -> Vec<Value> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .map(|e| serde_json::to_value(e).unwrap())
            .filter(|e| e["type"] == "fs.readFile.result")
            .collect()
    }
    fn result_for(&self, request_id: &str) -> Option<Value> {
        self.results()
            .into_iter()
            .find(|r| r["requestId"] == request_id)
    }
    fn payload_for(&self, request_id: &str) -> Vec<u8> {
        let mut frames: Vec<_> = self
            .frames
            .lock()
            .unwrap()
            .iter()
            .filter(|(h, _)| h.request_id == request_id)
            .cloned()
            .collect();
        frames.sort_by_key(|(h, _)| h.seq.unwrap_or(0));
        frames.into_iter().flat_map(|(_, p)| p).collect()
    }
    fn frame_count(&self) -> usize {
        self.frames.lock().unwrap().len()
    }
}

impl Drop for Slow {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

impl ReplyContext for Slow {
    fn connection_id(&self) -> &str {
        &self.connection_id
    }
    fn reply(&self, event: DaemonEvent) {
        self.events.lock().unwrap().push(event);
    }
    fn supports_binary(&self) -> bool {
        true
    }
    fn reply_binary(&self, header: BinaryFrameHeader, payload: &[u8]) {
        let now = self
            .buffered
            .fetch_add(payload.len() as u64, Ordering::SeqCst)
            + payload.len() as u64;
        self.max_buffered.fetch_max(now, Ordering::SeqCst);
        self.frames.lock().unwrap().push((header, payload.to_vec()));
    }
    fn buffered_bytes(&self) -> Option<u64> {
        Some(self.buffered.load(Ordering::SeqCst))
    }
}

static SEQ: AtomicUsize = AtomicUsize::new(0);

struct Dir(std::path::PathBuf);
impl Dir {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cadre-fsflow-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
    fn at(&self, name: &str) -> String {
        self.0.join(name).to_string_lossy().into_owned()
    }
    fn write(&self, name: &str, bytes: &[u8]) -> String {
        std::fs::write(self.0.join(name), bytes).unwrap();
        self.at(name)
    }
}
impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn builder(dir: &Dir) -> FsManagerBuilder {
    let grants = vec![FsRootGrant::new(
        "p1",
        FsRootKind::Project,
        dir.0.to_string_lossy().into_owned(),
    )];
    FsManager::builder().authorizer(Arc::new(FsAuthorizer::new(
        Arc::new(move || grants.clone()),
        Arc::new(|_| Some(Role::Owner)),
    )))
}

fn read_cmd(path: &str, request_id: &str) -> FsCommand {
    FsCommand::ReadFile(FsReadFileCmd {
        machine_id: "m1".into(),
        path: path.into(),
        request_id: request_id.into(),
        r#type: FsReadFileCmd::TYPE.into(),
    })
}

fn pattern(len: usize, salt: usize) -> Vec<u8> {
    (0..len).map(|i| ((i * 31 + salt) & 0xff) as u8).collect()
}

/// Spawn a read so the test can act while it is paused.
fn spawn_read(
    fs: &FsManager,
    ctx: &Arc<Slow>,
    path: &str,
    request_id: &str,
) -> tokio::task::JoinHandle<()> {
    let fs = fs.clone();
    let ctx: Arc<dyn ReplyContext> = ctx.clone();
    let cmd = read_cmd(path, request_id);
    tokio::spawn(async move { fs.handle(cmd, ctx).await })
}

async fn until(what: &str, mut cond: impl FnMut() -> bool) {
    for _ in 0..1000 {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("timed out waiting for {what}");
}

#[tokio::test]
async fn a_large_read_against_a_slow_consumer_never_buffers_more_than_the_high_water_mark() {
    let dir = Dir::new();
    let content = pattern(8 * MIB, 1);
    let path = dir.write("big.bin", &content);
    let high = MIB as u64;
    let fs = builder(&dir)
        .chunk_bytes(128 * KIB)
        .read_high_water_bytes(high)
        .build();
    // 64 KiB every 2 ms: about 32 MiB/s, far slower than a file read.
    let ctx = Slow::start(0, 64 * KIB as u64);
    fs.handle(read_cmd(&path, "r1"), ctx.clone()).await;

    let r = ctx.result_for("r1").expect("a result");
    assert!(r["error"].is_null(), "{r}");
    assert_eq!(r["bytes"], (8 * MIB) as f64);
    assert_eq!(r["chunks"], 64);
    assert_eq!(ctx.payload_for("r1"), content);
    let max = ctx.max_buffered.load(Ordering::SeqCst);
    assert!(
        max <= high,
        "the outbox reached {max} bytes against a high-water mark of {high}"
    );
}

#[tokio::test]
async fn a_read_whose_consumer_stops_draining_gives_up_with_etimedout() {
    let dir = Dir::new();
    let path = dir.write("big.bin", &pattern(4 * MIB, 2));
    let high = 512 * KIB as u64;
    let fs = builder(&dir)
        .chunk_bytes(128 * KIB)
        .read_high_water_bytes(high)
        .read_stall_timeout(Duration::from_millis(200))
        .build();
    let ctx = Slow::start(0, 0);
    fs.handle(read_cmd(&path, "r1"), ctx.clone()).await;

    let r = ctx.result_for("r1").expect("a result");
    assert_eq!(r["errorDetail"]["code"], "ETIMEDOUT", "{r}");
    assert!(ctx.max_buffered.load(Ordering::SeqCst) <= high);
    assert_eq!(fs.read_slot_stats("c1"), (0, 0), "the slot is given back");
}

#[tokio::test]
async fn a_read_cancelled_while_paused_stops_sending_and_never_answers() {
    let dir = Dir::new();
    let path = dir.write("big.bin", &pattern(4 * MIB, 3));
    let fs = builder(&dir)
        .chunk_bytes(128 * KIB)
        .read_high_water_bytes(512 * KIB as u64)
        .build();
    let ctx = Slow::start(0, 0);
    let task = spawn_read(&fs, &ctx, &path, "r1");
    until("the read to fill the outbox", || ctx.frame_count() == 4).await;
    fs.cancel(
        &RequestCancel {
            request_id: "r1".into(),
            machine_id: None,
            reason: None,
            r#type: RequestCancel::TYPE.into(),
        },
        ctx.as_ref(),
    );
    ctx.drain_at(u64::MAX);
    task.await.unwrap();
    assert_eq!(ctx.frame_count(), 4, "no frame after the cancel");
    assert!(ctx.result_for("r1").is_none());
    assert_eq!(fs.read_slot_stats("c1"), (0, 0));
}

#[tokio::test]
async fn reads_beyond_the_cap_wait_in_line_and_beyond_the_line_are_refused() {
    let dir = Dir::new();
    let content = pattern(MIB, 4);
    let path = dir.write("f.bin", &content);
    let high = 256 * KIB as u64;
    let fs = builder(&dir)
        .chunk_bytes(64 * KIB)
        .read_high_water_bytes(high)
        .max_concurrent_reads(2)
        .max_queued_reads(1)
        .build();
    // The outbox starts over the mark and does not drain: every read that starts streaming pauses
    // on its first chunk and holds its slot.
    let ctx = Slow::start(high, 0);
    let a = spawn_read(&fs, &ctx, &path, "a");
    let b = spawn_read(&fs, &ctx, &path, "b");
    until("two reads streaming", || fs.read_slot_stats("c1") == (2, 0)).await;
    let c = spawn_read(&fs, &ctx, &path, "c");
    until("one read waiting", || fs.read_slot_stats("c1") == (2, 1)).await;
    // The line is full: refused at once, without opening the file.
    fs.handle(read_cmd(&path, "d"), ctx.clone()).await;
    let d = ctx.result_for("d").expect("the fourth read is answered");
    assert_eq!(d["errorDetail"]["denied"], "too-many-requests", "{d}");
    assert_eq!(
        ctx.frame_count(),
        0,
        "nothing was sent while the outbox was full"
    );

    ctx.drain_at(u64::MAX);
    for task in [a, b, c] {
        task.await.unwrap();
    }
    for id in ["a", "b", "c"] {
        let r = ctx.result_for(id).expect("answered");
        assert!(r["error"].is_null(), "{id}: {r}");
        assert_eq!(ctx.payload_for(id), content, "{id}");
    }
    assert_eq!(fs.read_slot_stats("c1"), (0, 0), "every slot is given back");
}

#[tokio::test]
async fn a_read_cancelled_while_waiting_for_a_slot_gives_its_place_back() {
    let dir = Dir::new();
    let path = dir.write("f.bin", &pattern(MIB, 5));
    let high = 256 * KIB as u64;
    let fs = builder(&dir)
        .chunk_bytes(64 * KIB)
        .read_high_water_bytes(high)
        .max_concurrent_reads(1)
        .max_queued_reads(1)
        .build();
    let ctx = Slow::start(high, 0);
    let a = spawn_read(&fs, &ctx, &path, "a");
    until("one read streaming", || fs.read_slot_stats("c1") == (1, 0)).await;
    let b = spawn_read(&fs, &ctx, &path, "b");
    until("one read waiting", || fs.read_slot_stats("c1") == (1, 1)).await;
    fs.cancel(
        &RequestCancel {
            request_id: "b".into(),
            machine_id: None,
            reason: None,
            r#type: RequestCancel::TYPE.into(),
        },
        ctx.as_ref(),
    );
    b.await.unwrap();
    assert_eq!(fs.read_slot_stats("c1"), (1, 0));
    assert!(ctx.result_for("b").is_none());
    ctx.drain_at(u64::MAX);
    a.await.unwrap();
    assert!(ctx.result_for("a").unwrap()["error"].is_null());
}

fn mtime_ms(path: &str) -> f64 {
    let t = std::fs::metadata(path).unwrap().modified().unwrap();
    t.duration_since(UNIX_EPOCH).unwrap().as_millis() as f64
}

/// Pause a read part-way, run `meddle` on the file, then let it finish.
async fn read_with_meddling(
    content: &[u8],
    meddle: impl FnOnce(&Dir, &str),
) -> (Dir, Arc<Slow>, String, f64) {
    let dir = Dir::new();
    let path = dir.write("f.bin", content);
    // An old, distinct mtime, so a replacement written now cannot share it by coincidence.
    let old = SystemTime::now() - Duration::from_secs(3600);
    std::fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(old)
        .unwrap();
    let mtime = mtime_ms(&path);
    let fs = builder(&dir)
        .chunk_bytes(64 * KIB)
        .read_high_water_bytes(256 * KIB as u64)
        .build();
    let ctx = Slow::start(0, 0);
    let task = spawn_read(&fs, &ctx, &path, "r1");
    until("the read to pause", || ctx.frame_count() == 4).await;
    meddle(&dir, &path);
    ctx.drain_at(u64::MAX);
    task.await.unwrap();
    (dir, ctx, path, mtime)
}

#[tokio::test]
async fn a_file_replaced_mid_stream_is_sent_whole_with_the_mtime_of_what_was_sent() {
    let original = pattern(MIB, 6);
    let (_dir, ctx, path, mtime) = read_with_meddling(&original, |dir, path| {
        // An editor's atomic save: write beside, rename over.
        let replacement = dir.write("f.bin.tmp", &pattern(2 * MIB, 7));
        std::fs::rename(replacement, path).unwrap();
    })
    .await;
    assert_ne!(mtime_ms(&path), mtime, "the path now names a newer file");
    let r = ctx.result_for("r1").unwrap();
    assert!(r["error"].is_null(), "{r}");
    assert_eq!(ctx.payload_for("r1"), original);
    assert_eq!(r["bytes"], original.len() as f64);
    assert_eq!(
        r["mtime"], mtime,
        "the mtime is the sent file's, not the path's"
    );
}

#[tokio::test]
async fn a_file_appended_to_mid_stream_is_refused_and_never_marked_final() {
    let (_dir, ctx, _path, _mtime) = read_with_meddling(&pattern(MIB, 8), |_, path| {
        use std::io::Write as _;
        let mut f = std::fs::File::options().append(true).open(path).unwrap();
        f.write_all(&pattern(512 * KIB, 9)).unwrap();
    })
    .await;
    let r = ctx.result_for("r1").unwrap();
    assert_eq!(r["errorDetail"]["code"], "EAGAIN", "{r}");
    // Refused before the last frame went out, so no frame claims the payload is whole.
    assert!(ctx
        .frames
        .lock()
        .unwrap()
        .iter()
        .all(|(h, _)| h.r#final == Some(false)));
    // Read to its opening length and no further: the appended bytes were never sent.
    assert!(ctx.payload_for("r1").len() < MIB);
}

#[tokio::test]
async fn a_file_overwritten_in_place_mid_stream_is_refused() {
    // Same length, new bytes: a length check alone would pass this, and part of what was sent
    // would be the old file and part the new one.
    let (_dir, ctx, _path, _mtime) = read_with_meddling(&pattern(MIB, 12), |_, path| {
        use std::io::{Seek as _, SeekFrom, Write as _};
        let mut f = std::fs::File::options().write(true).open(path).unwrap();
        f.seek(SeekFrom::Start(0)).unwrap();
        f.write_all(&pattern(MIB, 13)).unwrap();
    })
    .await;
    let r = ctx.result_for("r1").unwrap();
    assert_eq!(r["errorDetail"]["code"], "EAGAIN", "{r}");
}

#[tokio::test]
async fn a_file_truncated_mid_stream_is_refused_rather_than_reported_whole() {
    let (_dir, ctx, _path, _mtime) = read_with_meddling(&pattern(MIB, 10), |_, path| {
        std::fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_len(100 * KIB as u64)
            .unwrap();
    })
    .await;
    let r = ctx.result_for("r1").unwrap();
    assert_eq!(r["errorDetail"]["code"], "EAGAIN", "{r}");
}

#[tokio::test]
async fn a_connection_that_cannot_report_its_outbox_still_reads_unpaced() {
    // The default `buffered_bytes` is `None`: the relay path today. No pausing, no stall timeout.
    struct Blind(Mutex<Vec<DaemonEvent>>, AtomicUsize);
    impl ReplyContext for Blind {
        fn connection_id(&self) -> &str {
            "relay:m1:u1"
        }
        fn reply(&self, event: DaemonEvent) {
            self.0.lock().unwrap().push(event);
        }
        fn supports_binary(&self) -> bool {
            true
        }
        fn reply_binary(&self, _: BinaryFrameHeader, payload: &[u8]) {
            self.1.fetch_add(payload.len(), Ordering::SeqCst);
        }
    }
    let dir = Dir::new();
    let path = dir.write("f.bin", &pattern(2 * MIB, 11));
    let fs = builder(&dir)
        .chunk_bytes(64 * KIB)
        .read_high_water_bytes(1)
        .read_stall_timeout(Duration::from_millis(1))
        .build();
    let ctx = Arc::new(Blind(Mutex::new(Vec::new()), AtomicUsize::new(0)));
    fs.handle(read_cmd(&path, "r1"), ctx.clone()).await;
    assert_eq!(ctx.1.load(Ordering::SeqCst), 2 * MIB);
    let r = serde_json::to_value(&ctx.0.lock().unwrap()[0]).unwrap();
    assert!(r["error"].is_null(), "{r}");
}

#[tokio::test]
async fn a_read_waiting_for_a_slot_whose_task_is_aborted_leaves_the_line() {
    let dir = Dir::new();
    let path = dir.write("f.bin", &pattern(MIB, 14));
    let high = 256 * KIB as u64;
    let fs = builder(&dir)
        .chunk_bytes(64 * KIB)
        .read_high_water_bytes(high)
        .max_concurrent_reads(1)
        .max_queued_reads(1)
        .build();
    let ctx = Slow::start(high, 0);
    let a = spawn_read(&fs, &ctx, &path, "a");
    until("one read streaming", || fs.read_slot_stats("c1") == (1, 0)).await;
    let b = spawn_read(&fs, &ctx, &path, "b");
    until("one read waiting", || fs.read_slot_stats("c1") == (1, 1)).await;
    // Not a `request.cancel`: the task is dropped mid-wait, which runs no cancel path at all.
    b.abort();
    let _ = b.await;
    assert_eq!(
        fs.read_slot_stats("c1"),
        (1, 0),
        "the aborted read left the line"
    );
    ctx.drain_at(u64::MAX);
    a.await.unwrap();
    assert_eq!(fs.read_slot_stats("c1"), (0, 0));
}

#[tokio::test]
async fn a_read_behind_steady_traffic_streams_when_its_chunk_fits() {
    // Another producer holds the outbox at half the mark: the socket drains and the traffic
    // refills. The read's chunk fits beside it, so it must neither wait for an outbox that never
    // empties nor take the refilling for a consumer that stopped reading.
    let dir = Dir::new();
    let content = pattern(2 * MIB, 15);
    let path = dir.write("f.bin", &content);
    let high = MIB as u64;
    let fs = builder(&dir)
        .chunk_bytes(64 * KIB)
        .read_high_water_bytes(high)
        .read_stall_timeout(Duration::from_millis(300))
        .build();
    let ctx = Slow::start(high / 2, 64 * KIB as u64);
    let traffic = {
        let ctx = Arc::clone(&ctx);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(1)).await;
                let _ = ctx
                    .buffered
                    .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |b| {
                        Some(b.max(high / 2))
                    });
            }
        })
    };
    fs.handle(read_cmd(&path, "r1"), ctx.clone()).await;
    traffic.abort();
    let r = ctx.result_for("r1").unwrap();
    assert!(r["error"].is_null(), "{r}");
    assert_eq!(ctx.payload_for("r1"), content);
}

#[tokio::test]
async fn a_chunk_larger_than_the_mark_still_goes_out_once_the_outbox_is_empty() {
    let dir = Dir::new();
    let content = pattern(MIB, 16);
    let path = dir.write("f.bin", &content);
    let fs = builder(&dir)
        .chunk_bytes(256 * KIB)
        .read_high_water_bytes(64 * KIB as u64)
        .read_stall_timeout(Duration::from_millis(500))
        .build();
    let ctx = Slow::start(0, 64 * KIB as u64);
    fs.handle(read_cmd(&path, "r1"), ctx.clone()).await;
    let r = ctx.result_for("r1").unwrap();
    assert!(r["error"].is_null(), "{r}");
    assert_eq!(ctx.payload_for("r1"), content);
    // One oversized chunk at a time, onto an empty outbox, never two.
    assert!(ctx.max_buffered.load(Ordering::SeqCst) <= 256 * KIB as u64);
}

/// `/proc` files are regular files that `stat` as size 0 and still have content.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_regular_file_that_reports_no_length_is_read_to_eof() {
    let fs = FsManager::builder()
        .authorizer(Arc::new(FsAuthorizer::new(
            Arc::new(|| {
                vec![FsRootGrant::new(
                    "p1",
                    FsRootKind::Project,
                    "/proc".to_string(),
                )]
            }),
            Arc::new(|_| Some(Role::Owner)),
        )))
        .build();
    let ctx = Slow::start(0, u64::MAX);
    fs.handle(read_cmd("/proc/self/status", "r1"), ctx.clone())
        .await;
    let r = ctx.result_for("r1").unwrap();
    assert!(r["error"].is_null(), "{r}");
    assert!(String::from_utf8_lossy(&ctx.payload_for("r1")).contains("Pid:"));
}
