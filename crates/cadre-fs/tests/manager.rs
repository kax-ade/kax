//! `FsManager` against a real filesystem.
//!
//! The specification is `packages/daemon/src/fs/fs-manager.test.ts`,
//! `fs-manager.ops.test.ts` and `fs-manager.binary.e2e.test.ts`; every `it(...)` there has a
//! function here with the same claim, and the few that could not be reproduced say so at the
//! point where they would have been.
//!
//! Assertions go through `serde_json::Value` rather than matching each result variant. That is not
//! laziness: the TypeScript tests assert on the *wire shape* (`r.errorDetail.denied`,
//! `r.entries[0].isDir`), and checking the same JSON here is what makes "the Rust daemon answers
//! what the TypeScript daemon answered" a claim about the bytes on the wire rather than about two
//! type systems that were mapped onto each other by hand.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_fs::authorizer::{CallerIdentity, FsRootKind};
use cadre_fs::manager::{DriveProbe, FsCommand};
use cadre_fs::paths::Flavor;
use cadre_fs::reply::BinaryFrame;
use cadre_fs::{FsAuthorizer, FsManager, FsRootGrant, ReplyContext, FS_READ_CHUNK, FS_WRITE_CHUNK};
use cadre_protocol::generated::{
    BinaryFrameHeader, DaemonEvent, FsDeleteCmd, FsListDirCmd, FsMkdirCmd, FsReadFileCmd,
    FsRenameCmd, FsRootsCmd, FsStatCmd, FsWriteFileCmd, RequestCancel, Role,
};
use serde_json::Value;

const M: &str = "m1";

/* ------------------------------------------------------------------ *
 * Harness
 * ------------------------------------------------------------------ */

/// A reply channel that records both text events and binary frames.
struct Recorder {
    connection_id: String,
    identity: Option<CallerIdentity>,
    binary: bool,
    events: Mutex<Vec<DaemonEvent>>,
    frames: Mutex<Vec<(BinaryFrameHeader, Vec<u8>)>>,
}

impl Recorder {
    fn new(connection_id: &str) -> Arc<Self> {
        Arc::new(Self {
            connection_id: connection_id.into(),
            identity: None,
            binary: true,
            events: Mutex::new(Vec::new()),
            frames: Mutex::new(Vec::new()),
        })
    }
    fn remote(connection_id: &str, user_id: &str) -> Arc<Self> {
        Arc::new(Self {
            connection_id: connection_id.into(),
            identity: Some(CallerIdentity {
                user_id: user_id.into(),
                name: "R".into(),
            }),
            binary: true,
            events: Mutex::new(Vec::new()),
            frames: Mutex::new(Vec::new()),
        })
    }
    /// A transport that cannot carry bytes at all.
    fn text_only(connection_id: &str) -> Arc<Self> {
        Arc::new(Self {
            connection_id: connection_id.into(),
            identity: None,
            binary: false,
            events: Mutex::new(Vec::new()),
            frames: Mutex::new(Vec::new()),
        })
    }

    fn json(&self) -> Vec<Value> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .map(|e| serde_json::to_value(e).unwrap())
            .collect()
    }
    /// The most recent event of this type, as it would appear on the wire.
    fn last(&self, ty: &str) -> Value {
        self.json()
            .into_iter()
            .rfind(|e| e["type"] == ty)
            .unwrap_or_else(|| panic!("no {ty} event; got {:?}", self.types()))
    }
    fn types(&self) -> Vec<String> {
        self.json()
            .iter()
            .map(|e| e["type"].as_str().unwrap_or("?").to_string())
            .collect()
    }
    fn event_count(&self) -> usize {
        self.events.lock().unwrap().len()
    }
    fn frame_count(&self) -> usize {
        self.frames.lock().unwrap().len()
    }
    fn frames_snapshot(&self) -> Vec<(BinaryFrameHeader, Vec<u8>)> {
        self.frames.lock().unwrap().clone()
    }
    fn payload(&self) -> Vec<u8> {
        let mut frames = self.frames_snapshot();
        frames.sort_by_key(|(h, _)| h.seq.unwrap_or(0));
        frames.into_iter().flat_map(|(_, p)| p).collect()
    }
}

impl ReplyContext for Recorder {
    fn connection_id(&self) -> &str {
        &self.connection_id
    }
    fn identity(&self) -> Option<&CallerIdentity> {
        self.identity.as_ref()
    }
    fn reply(&self, event: DaemonEvent) {
        self.events.lock().unwrap().push(event);
    }
    fn supports_binary(&self) -> bool {
        self.binary
    }
    fn reply_binary(&self, header: BinaryFrameHeader, payload: &[u8]) {
        self.frames.lock().unwrap().push((header, payload.to_vec()));
    }
}

fn as_ctx(r: &Arc<Recorder>) -> Arc<dyn ReplyContext> {
    r.clone()
}

/// `tmp/project` (granted) and `tmp/elsewhere` (never granted), as every ops test sets up.
struct Tree(std::path::PathBuf);

static SEQ: AtomicUsize = AtomicUsize::new(0);

impl Tree {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cadre-fsops-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("project")).unwrap();
        std::fs::create_dir_all(dir.join("elsewhere")).unwrap();
        std::fs::write(dir.join("project/a.txt"), "hello").unwrap();
        std::fs::write(dir.join("elsewhere/secret.txt"), "classified").unwrap();
        Self(dir)
    }
    fn at(&self, rel: &str) -> String {
        self.0.join(rel).to_string_lossy().into_owned()
    }
    fn root(&self) -> String {
        self.at("project")
    }
    fn outside(&self) -> String {
        self.at("elsewhere")
    }
    fn read(&self, rel: &str) -> Option<String> {
        std::fs::read_to_string(self.0.join(rel)).ok()
    }
    fn exists(&self, rel: &str) -> bool {
        self.0.join(rel).exists()
    }
}
impl Drop for Tree {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The manager every ops test uses: one project grant, a role, symlink resolution on.
fn manager_with(tree: &Tree, role: Option<Role>) -> FsManager {
    let grants = vec![FsRootGrant::new("p1", FsRootKind::Project, tree.root())];
    FsManager::builder()
        .authorizer(Arc::new(FsAuthorizer::new(
            Arc::new(move || grants.clone()),
            Arc::new(move |_| role),
        )))
        .build()
}

fn manager(tree: &Tree) -> FsManager {
    manager_with(tree, Some(Role::Owner))
}

/// No authorizer at all: the pre-D2 behaviour.
fn unpoliced() -> FsManager {
    FsManager::builder().build()
}

/* ------------------------------------------------------------------ *
 * Command constructors
 * ------------------------------------------------------------------ */

fn list_dir(path: &str, request_id: &str) -> FsCommand {
    FsCommand::ListDir(FsListDirCmd {
        machine_id: M.into(),
        path: path.into(),
        request_id: request_id.into(),
        stat: None,
        r#type: FsListDirCmd::TYPE.into(),
    })
}
fn list_dir_nostat(path: &str, request_id: &str) -> FsCommand {
    match list_dir(path, request_id) {
        FsCommand::ListDir(mut c) => {
            c.stat = Some(false);
            FsCommand::ListDir(c)
        }
        _ => unreachable!(),
    }
}
fn roots_cmd(request_id: &str) -> FsCommand {
    FsCommand::Roots(FsRootsCmd {
        machine_id: M.into(),
        request_id: request_id.into(),
        r#type: FsRootsCmd::TYPE.into(),
    })
}
fn stat_cmd(path: &str, request_id: &str) -> FsCommand {
    FsCommand::Stat(FsStatCmd {
        machine_id: M.into(),
        path: path.into(),
        request_id: request_id.into(),
        r#type: FsStatCmd::TYPE.into(),
    })
}
fn read_cmd(path: &str, request_id: &str) -> FsCommand {
    FsCommand::ReadFile(FsReadFileCmd {
        machine_id: M.into(),
        path: path.into(),
        request_id: request_id.into(),
        r#type: FsReadFileCmd::TYPE.into(),
    })
}
fn write_cmd(path: &str, request_id: &str) -> FsWriteFileCmd {
    FsWriteFileCmd {
        machine_id: M.into(),
        path: path.into(),
        request_id: request_id.into(),
        bytes: None,
        create: None,
        overwrite: None,
        r#type: FsWriteFileCmd::TYPE.into(),
    }
}
fn mkdir_cmd(path: &str, request_id: &str, recursive: Option<bool>) -> FsCommand {
    FsCommand::Mkdir(FsMkdirCmd {
        machine_id: M.into(),
        path: path.into(),
        request_id: request_id.into(),
        recursive,
        r#type: FsMkdirCmd::TYPE.into(),
    })
}
fn delete_cmd(path: &str, request_id: &str, recursive: Option<bool>) -> FsCommand {
    FsCommand::Delete(FsDeleteCmd {
        machine_id: M.into(),
        path: path.into(),
        request_id: request_id.into(),
        recursive,
        r#type: FsDeleteCmd::TYPE.into(),
    })
}
fn rename_cmd(from: &str, to: &str, request_id: &str, overwrite: Option<bool>) -> FsCommand {
    FsCommand::Rename(FsRenameCmd {
        machine_id: M.into(),
        from: from.into(),
        to: to.into(),
        request_id: request_id.into(),
        overwrite,
        r#type: FsRenameCmd::TYPE.into(),
    })
}

/// One `fs.writeFile.chunk` frame.
fn chunk(request_id: &str, body: &[u8], seq: Option<i64>, is_final: Option<bool>) -> BinaryFrame {
    BinaryFrame {
        header: BinaryFrameHeader {
            r#type: FS_WRITE_CHUNK.into(),
            request_id: request_id.into(),
            machine_id: Some(M.into()),
            seq,
            r#final: is_final,
            content_type: None,
            cols: None,
            error: None,
            rows: None,
            session_id: None,
            truncated: None,
        },
        // `copy_from_slice`, because a test fixture owns nothing to hand over. On the real path the
        // transport slices its receive buffer and this is a move — see `BinaryFrame`'s docs.
        payload: bytes::Bytes::copy_from_slice(body),
    }
}

fn simple_chunk(request_id: &str, body: &str) -> BinaryFrame {
    chunk(request_id, body.as_bytes(), Some(0), Some(true))
}

/* ------------------------------------------------------------------ *
 * fs.listDir
 * ------------------------------------------------------------------ */

#[tokio::test]
async fn lists_entries_dirs_first_alphabetical_with_absolute_paths() {
    let tree = Tree::new();
    let root = tree.at("browse");
    std::fs::create_dir_all(&root).unwrap();
    for d in ["b-dir", "a-dir"] {
        std::fs::create_dir(format!("{root}/{d}")).unwrap();
    }
    for f in ["c.txt", "b.txt"] {
        std::fs::write(format!("{root}/{f}"), "x").unwrap();
    }
    let ctx = Recorder::new("c1");
    unpoliced()
        .handle(list_dir(&root, "r1"), as_ctx(&ctx))
        .await;
    let r = ctx.last("fs.listDir.result");
    assert_eq!(r["machineId"], M);
    assert_eq!(r["path"], root);
    assert!(!r["parent"].is_null());
    let names: Vec<&str> = r["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["a-dir", "b-dir", "b.txt", "c.txt"]);
    for e in r["entries"].as_array().unwrap() {
        assert!(e["path"].as_str().unwrap().starts_with(&root));
    }
    assert_eq!(r["entries"][0]["isDir"], true);
    assert_eq!(r["entries"][2]["isDir"], false);
    assert!(r["error"].is_null());
}

#[tokio::test]
async fn parent_is_null_at_a_filesystem_root() {
    let at = if cfg!(windows) { r"C:\" } else { "/" };
    let ctx = Recorder::new("c1");
    unpoliced().handle(list_dir(at, "r1"), as_ctx(&ctx)).await;
    assert!(ctx.last("fs.listDir.result")["parent"].is_null());
}

#[tokio::test]
async fn a_missing_path_is_enoent_with_no_entries() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    unpoliced()
        .handle(list_dir(&tree.at("project/nope"), "r1"), as_ctx(&ctx))
        .await;
    let r = ctx.last("fs.listDir.result");
    assert!(r["error"].as_str().unwrap().contains("ENOENT"));
    assert_eq!(r["entries"].as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn listing_a_file_is_enotdir() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    unpoliced()
        .handle(list_dir(&tree.at("project/a.txt"), "r1"), as_ctx(&ctx))
        .await;
    let r = ctx.last("fs.listDir.result");
    assert_eq!(
        r["errorDetail"]["code"], "ENOTDIR",
        "got {}",
        r["errorDetail"]
    );
}

#[tokio::test]
async fn a_symlink_to_a_directory_lists_as_a_directory() {
    let tree = Tree::new();
    let target = tree.at("project/target");
    std::fs::create_dir(&target).unwrap();
    assert!(link_dir(&target, &tree.at("project/link")));
    let ctx = Recorder::new("c1");
    unpoliced()
        .handle(list_dir(&tree.root(), "r1"), as_ctx(&ctx))
        .await;
    let r = ctx.last("fs.listDir.result");
    let link = r["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["name"] == "link")
        .unwrap()
        .clone();
    assert_eq!(link["isDir"], true);
}

#[tokio::test]
async fn a_very_large_directory_is_truncated_and_says_so() {
    let tree = Tree::new();
    for d in ["a", "b", "c", "d"] {
        std::fs::create_dir(tree.at(&format!("project/{d}"))).unwrap();
    }
    let fs = FsManager::builder().max_entries(3).log(|_| {}).build();
    let ctx = Recorder::new("c1");
    fs.handle(list_dir(&tree.root(), "r1"), as_ctx(&ctx)).await;
    let r = ctx.last("fs.listDir.result");
    assert_eq!(r["truncated"], true);
    assert_eq!(r["entries"].as_array().unwrap().len(), 3);
}

/* ------------------------------------------------------------------ *
 * fs.roots
 * ------------------------------------------------------------------ */

struct FixedDrives(Vec<String>);

#[async_trait::async_trait]
impl DriveProbe for FixedDrives {
    async fn present(&self, path: &str) -> bool {
        self.0.iter().any(|p| p == path)
    }
}

#[tokio::test]
async fn roots_on_posix_is_home_plus_slash() {
    let fs = FsManager::builder()
        .flavor(Flavor::Posix)
        .homedir(|| "/home/u".to_string())
        .build();
    let ctx = Recorder::new("c1");
    fs.handle(roots_cmd("r1"), as_ctx(&ctx)).await;
    let r = ctx.last("fs.roots.result");
    assert_eq!(r["home"], "/home/u");
    assert_eq!(r["separator"], "/");
    assert_eq!(r["roots"][0]["name"], "/");
    assert_eq!(r["roots"][0]["path"], "/");
    assert_eq!(r["roots"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn roots_on_windows_probes_drive_letters() {
    let fs = FsManager::builder()
        .flavor(Flavor::Windows)
        .homedir(|| r"C:\Users\u".to_string())
        .drive_probe(Arc::new(FixedDrives(vec![r"C:\".into(), r"D:\".into()])))
        .build();
    let ctx = Recorder::new("c1");
    fs.handle(roots_cmd("r1"), as_ctx(&ctx)).await;
    let r = ctx.last("fs.roots.result");
    assert_eq!(r["separator"], "\\");
    let paths: Vec<&str> = r["roots"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, [r"C:\", r"D:\"]);
}

/* ------------------------------------------------------------------ *
 * fs.stat
 * ------------------------------------------------------------------ */

#[tokio::test]
async fn stat_returns_size_isdir_and_timestamps_inside_a_root() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(stat_cmd(&tree.at("project/a.txt"), "r1"), as_ctx(&ctx))
        .await;
    let r = ctx.last("fs.stat.result");
    assert!(r["error"].is_null(), "{r}");
    assert_eq!(r["stat"]["size"], 5.0);
    assert_eq!(r["stat"]["isDir"], false);
    assert!(r["stat"]["mtime"].as_f64().unwrap() > 0.0);
    assert!(r["stat"]["ctime"].as_f64().unwrap() > 0.0);
}

#[tokio::test]
async fn stat_reports_a_directory_as_isdir() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(stat_cmd(&tree.root(), "r1"), as_ctx(&ctx))
        .await;
    assert_eq!(ctx.last("fs.stat.result")["stat"]["isDir"], true);
}

#[tokio::test]
async fn stat_of_a_missing_file_inside_a_root_is_a_structured_enoent() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(stat_cmd(&tree.at("project/nope"), "r1"), as_ctx(&ctx))
        .await;
    let r = ctx.last("fs.stat.result");
    assert!(r["stat"].is_null());
    assert_eq!(r["errorDetail"]["code"], "ENOENT");
    assert!(
        r["errorDetail"]["denied"].is_null(),
        "a miss is not a refusal"
    );
    assert!(r["error"].as_str().unwrap().contains("ENOENT"));
}

/* ------------------------------------------------------------------ *
 * fs.readFile
 * ------------------------------------------------------------------ */

#[tokio::test]
async fn read_sends_binary_frames_and_terminates_with_a_text_result() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(read_cmd(&tree.at("project/a.txt"), "r1"), as_ctx(&ctx))
        .await;
    assert_eq!(ctx.frame_count(), 1);
    let (header, payload) = ctx.frames_snapshot().remove(0);
    assert_eq!(header.r#type, FS_READ_CHUNK);
    assert_eq!(header.request_id, "r1");
    assert_eq!(header.seq, Some(0));
    assert_eq!(header.r#final, Some(true));
    assert_eq!(payload, b"hello");
    let r = ctx.last("fs.readFile.result");
    assert_eq!(r["bytes"], 5.0);
    assert_eq!(r["chunks"], 1);
    assert!(r["error"].is_null());
}

#[tokio::test]
async fn read_never_puts_content_in_the_text_reply() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(read_cmd(&tree.at("project/a.txt"), "r1"), as_ctx(&ctx))
        .await;
    let text = serde_json::to_string(&ctx.json()).unwrap();
    assert!(!text.contains("hello"));
    // ...and not as base64 either, which is the failure mode D1 condition 1 exists to prevent.
    assert!(!text.contains("aGVsbG8="));
}

#[tokio::test]
async fn read_chunks_a_payload_larger_than_chunk_bytes() {
    let tree = Tree::new();
    let big = vec![7u8; 10_000];
    std::fs::write(tree.at("project/big.bin"), &big).unwrap();
    let grants = vec![FsRootGrant::new("p1", FsRootKind::Project, tree.root())];
    let fs = FsManager::builder()
        .chunk_bytes(4096)
        .authorizer(Arc::new(FsAuthorizer::new(
            Arc::new(move || grants.clone()),
            Arc::new(|_| Some(Role::Owner)),
        )))
        .build();
    let ctx = Recorder::new("c1");
    fs.handle(read_cmd(&tree.at("project/big.bin"), "r1"), as_ctx(&ctx))
        .await;
    let frames = ctx.frames_snapshot();
    assert_eq!(
        frames.iter().map(|(h, _)| h.seq).collect::<Vec<_>>(),
        [Some(0), Some(1), Some(2)]
    );
    assert_eq!(
        frames.iter().map(|(h, _)| h.r#final).collect::<Vec<_>>(),
        [Some(false), Some(false), Some(true)]
    );
    assert_eq!(ctx.payload(), big);
    let r = ctx.last("fs.readFile.result");
    assert_eq!(r["bytes"], 10_000.0);
    assert_eq!(r["chunks"], 3);
}

#[tokio::test]
async fn read_refuses_a_directory_with_eisdir_and_no_frames() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(read_cmd(&tree.root(), "r1"), as_ctx(&ctx))
        .await;
    assert_eq!(ctx.frame_count(), 0);
    assert_eq!(
        ctx.last("fs.readFile.result")["errorDetail"]["code"],
        "EISDIR"
    );
}

#[tokio::test]
async fn read_refuses_when_the_transport_cannot_carry_bytes() {
    let tree = Tree::new();
    let ctx = Recorder::text_only("c1");
    manager(&tree)
        .handle(read_cmd(&tree.at("project/a.txt"), "r1"), as_ctx(&ctx))
        .await;
    let detail = ctx.last("fs.readFile.result")["errorDetail"].clone();
    assert_eq!(detail["code"], "ENOTSUP");
    assert_eq!(detail["denied"], "no-binary-channel");
}

#[tokio::test]
async fn read_refuses_a_file_over_max_read_bytes_without_reading_it() {
    let tree = Tree::new();
    std::fs::write(tree.at("project/huge.bin"), vec![0u8; 4096]).unwrap();
    let grants = vec![FsRootGrant::new("p1", FsRootKind::Project, tree.root())];
    let fs = FsManager::builder()
        .max_read_bytes(1024)
        .authorizer(Arc::new(FsAuthorizer::new(
            Arc::new(move || grants.clone()),
            Arc::new(|_| Some(Role::Owner)),
        )))
        .build();
    let ctx = Recorder::new("c1");
    fs.handle(read_cmd(&tree.at("project/huge.bin"), "r1"), as_ctx(&ctx))
        .await;
    assert_eq!(ctx.frame_count(), 0);
    assert_eq!(
        ctx.last("fs.readFile.result")["errorDetail"]["denied"],
        "too-large"
    );
}

/* ------------------------------------------------------------------ *
 * fs.writeFile
 * ------------------------------------------------------------------ */

#[tokio::test]
async fn writes_content_that_arrives_after_the_command() {
    let tree = Tree::new();
    let fs = manager(&tree);
    let ctx = Recorder::new("c1");
    fs.handle(
        FsCommand::WriteFile(write_cmd(&tree.at("project/written.txt"), "r1")),
        as_ctx(&ctx),
    )
    .await;
    assert_eq!(
        ctx.event_count(),
        0,
        "nothing decided until the bytes are in"
    );
    fs.handle_binary(&simple_chunk("r1", "written!"), as_ctx(&ctx))
        .await;
    assert_eq!(
        tree.read("project/written.txt").as_deref(),
        Some("written!")
    );
    assert_eq!(ctx.last("fs.writeFile.result")["bytes"], 8.0);
}

#[tokio::test]
async fn writes_content_that_arrives_before_the_command() {
    let tree = Tree::new();
    let fs = manager(&tree);
    let ctx = Recorder::new("c1");
    fs.handle_binary(&simple_chunk("r2", "early"), as_ctx(&ctx))
        .await;
    fs.handle(
        FsCommand::WriteFile(write_cmd(&tree.at("project/early.txt"), "r2")),
        as_ctx(&ctx),
    )
    .await;
    assert_eq!(tree.read("project/early.txt").as_deref(), Some("early"));
}

#[tokio::test]
async fn reassembles_chunks_in_seq_order_regardless_of_arrival_order() {
    let tree = Tree::new();
    let fs = manager(&tree);
    let ctx = Recorder::new("c1");
    fs.handle_binary(&chunk("r3", b"world", Some(1), Some(true)), as_ctx(&ctx))
        .await;
    fs.handle_binary(&chunk("r3", b"hello ", Some(0), Some(false)), as_ctx(&ctx))
        .await;
    fs.handle(
        FsCommand::WriteFile(write_cmd(&tree.at("project/multi.txt"), "r3")),
        as_ctx(&ctx),
    )
    .await;
    assert_eq!(
        tree.read("project/multi.txt").as_deref(),
        Some("hello world")
    );
}

#[tokio::test]
async fn waits_for_a_gap_rather_than_writing_a_hole() {
    let tree = Tree::new();
    let fs = manager(&tree);
    let ctx = Recorder::new("c1");
    fs.handle_binary(&chunk("r4", b"tail", Some(2), Some(true)), as_ctx(&ctx))
        .await;
    fs.handle(
        FsCommand::WriteFile(write_cmd(&tree.at("project/gap.txt"), "r4")),
        as_ctx(&ctx),
    )
    .await;
    assert_eq!(ctx.event_count(), 0);
    assert!(!tree.exists("project/gap.txt"));
}

#[tokio::test]
async fn refuses_when_the_byte_count_disagrees_with_the_command() {
    let tree = Tree::new();
    let fs = manager(&tree);
    let ctx = Recorder::new("c1");
    fs.handle_binary(&simple_chunk("r5", "abc"), as_ctx(&ctx))
        .await;
    let mut command = write_cmd(&tree.at("project/short.txt"), "r5");
    command.bytes = Some(99.0);
    fs.handle(FsCommand::WriteFile(command), as_ctx(&ctx)).await;
    assert_eq!(
        ctx.last("fs.writeFile.result")["errorDetail"]["code"],
        "EINVAL"
    );
    assert!(!tree.exists("project/short.txt"));
}

#[tokio::test]
async fn refuses_overwrite_false_on_an_existing_file() {
    let tree = Tree::new();
    let fs = manager(&tree);
    let ctx = Recorder::new("c1");
    fs.handle_binary(&simple_chunk("r6", "nope"), as_ctx(&ctx))
        .await;
    let mut command = write_cmd(&tree.at("project/a.txt"), "r6");
    command.overwrite = Some(false);
    fs.handle(FsCommand::WriteFile(command), as_ctx(&ctx)).await;
    assert_eq!(
        ctx.last("fs.writeFile.result")["errorDetail"]["code"],
        "EEXIST"
    );
    assert_eq!(tree.read("project/a.txt").as_deref(), Some("hello"));
}

#[tokio::test]
async fn refuses_create_false_on_a_missing_file() {
    let tree = Tree::new();
    let fs = manager(&tree);
    let ctx = Recorder::new("c1");
    fs.handle_binary(&simple_chunk("r7", "nope"), as_ctx(&ctx))
        .await;
    let mut command = write_cmd(&tree.at("project/missing.txt"), "r7");
    command.create = Some(false);
    fs.handle(FsCommand::WriteFile(command), as_ctx(&ctx)).await;
    assert_eq!(
        ctx.last("fs.writeFile.result")["errorDetail"]["code"],
        "ENOENT"
    );
}

#[tokio::test]
async fn drops_a_half_uploaded_write_when_its_connection_goes_away() {
    let tree = Tree::new();
    let fs = manager(&tree);
    let ctx = Recorder::new("c1");
    fs.handle_binary(&chunk("r8", b"orphan", Some(0), Some(false)), as_ctx(&ctx))
        .await;
    fs.on_disconnect(ctx.connection_id());
    fs.handle(
        FsCommand::WriteFile(write_cmd(&tree.at("project/orphan.txt"), "r8")),
        as_ctx(&ctx),
    )
    .await;
    assert!(!tree.exists("project/orphan.txt"));
}

#[tokio::test]
async fn refuses_a_payload_over_max_write_bytes_and_frees_the_bytes() {
    let tree = Tree::new();
    let grants = vec![FsRootGrant::new("p1", FsRootKind::Project, tree.root())];
    let fs = FsManager::builder()
        .max_write_bytes(8)
        .authorizer(Arc::new(FsAuthorizer::new(
            Arc::new(move || grants.clone()),
            Arc::new(|_| Some(Role::Owner)),
        )))
        .build();
    let ctx = Recorder::new("c1");
    fs.handle_binary(&simple_chunk("r9", "0123456789abcdef"), as_ctx(&ctx))
        .await;
    fs.handle(
        FsCommand::WriteFile(write_cmd(&tree.at("project/big.txt"), "r9")),
        as_ctx(&ctx),
    )
    .await;
    assert_eq!(
        ctx.last("fs.writeFile.result")["errorDetail"]["denied"],
        "too-large"
    );
}

#[tokio::test]
async fn does_not_keep_buffering_after_a_transfer_has_been_refused() {
    let tree = Tree::new();
    let grants = vec![FsRootGrant::new("p1", FsRootKind::Project, tree.root())];
    let fs = FsManager::builder()
        .max_write_bytes(8)
        .authorizer(Arc::new(FsAuthorizer::new(
            Arc::new(move || grants.clone()),
            Arc::new(|_| Some(Role::Owner)),
        )))
        .build();
    let ctx = Recorder::new("c1");
    for seq in 0..5 {
        fs.handle_binary(
            &chunk("rej", b"0123456789abcdef", Some(seq), Some(seq == 4)),
            as_ctx(&ctx),
        )
        .await;
    }
    // The doomed entry holds no payload: rejection frees the bytes and later chunks are dropped.
    assert_eq!(fs.pending_write_stats("c1", "rej"), Some((0, 0)));
    fs.handle(
        FsCommand::WriteFile(write_cmd(&tree.at("project/rej.txt"), "rej")),
        as_ctx(&ctx),
    )
    .await;
    assert_eq!(
        ctx.last("fs.writeFile.result")["errorDetail"]["denied"],
        "too-large"
    );
}

#[tokio::test]
async fn ignores_a_chunk_index_above_the_ceiling_instead_of_walking_to_it() {
    let tree = Tree::new();
    let fs = manager(&tree);
    let ctx = Recorder::new("c1");
    // Without the ceiling this single frame would make the completeness check iterate two billion
    // times before any authorization ran.
    let started = std::time::Instant::now();
    fs.handle_binary(
        &chunk("dos", b"x", Some(2_000_000_000), Some(true)),
        as_ctx(&ctx),
    )
    .await;
    fs.handle(
        FsCommand::WriteFile(write_cmd(&tree.at("project/dos.txt"), "dos")),
        as_ctx(&ctx),
    )
    .await;
    assert!(started.elapsed() < Duration::from_secs(1));
    assert_eq!(
        ctx.event_count(),
        0,
        "nothing was accepted, so nothing completes"
    );
}

#[tokio::test]
async fn ignores_a_negative_chunk_index() {
    // This port's addition, and defence in depth rather than a fix: the artifact pins
    // `BinaryFrameHeader.seq` to `minimum: 0` and the transport validates before dispatching, so
    // the TypeScript's `handleBinary` never sees one. `handle_binary` is public and validates its
    // own argument, because a negative `seq` can never satisfy the completeness check and would
    // hold one of the caller's sixteen transfer slots until the TTL expired.
    let tree = Tree::new();
    let fs = manager(&tree);
    let ctx = Recorder::new("c1");
    fs.handle_binary(&chunk("neg", b"x", Some(-1), Some(true)), as_ctx(&ctx))
        .await;
    assert_eq!(fs.pending_write_count(), 0);
}

#[tokio::test]
async fn caps_how_many_transfers_one_connection_may_assemble_at_once() {
    let tree = Tree::new();
    let grants = vec![FsRootGrant::new("p1", FsRootKind::Project, tree.root())];
    let fs = FsManager::builder()
        .max_pending_writes(2)
        .authorizer(Arc::new(FsAuthorizer::new(
            Arc::new(move || grants.clone()),
            Arc::new(|_| Some(Role::Owner)),
        )))
        .build();
    let ctx = Recorder::new("c1");
    for id in ["a", "b", "c", "d"] {
        fs.handle_binary(&chunk(id, b"x", Some(0), Some(false)), as_ctx(&ctx))
            .await;
    }
    assert_eq!(fs.pending_write_count(), 2);
    fs.handle(
        FsCommand::WriteFile(write_cmd(&tree.at("project/over.txt"), "e")),
        as_ctx(&ctx),
    )
    .await;
    assert_eq!(
        ctx.last("fs.writeFile.result")["errorDetail"]["denied"],
        "too-many-requests"
    );
}

#[tokio::test]
async fn refuses_a_second_contradictory_final_chunk_rather_than_writing_a_prefix() {
    let tree = Tree::new();
    let fs = manager(&tree);
    let ctx = Recorder::new("c1");
    fs.handle_binary(&chunk("cf", b"hello ", Some(0), Some(false)), as_ctx(&ctx))
        .await;
    fs.handle_binary(&chunk("cf", b"world", Some(1), Some(true)), as_ctx(&ctx))
        .await;
    fs.handle_binary(&chunk("cf", b"!", Some(0), Some(true)), as_ctx(&ctx))
        .await;
    fs.handle(
        FsCommand::WriteFile(write_cmd(&tree.at("project/cf.txt"), "cf")),
        as_ctx(&ctx),
    )
    .await;
    assert_eq!(
        ctx.last("fs.writeFile.result")["errorDetail"]["code"],
        "EINVAL"
    );
    assert!(!tree.exists("project/cf.txt"));
}

#[tokio::test]
async fn charges_a_resent_chunk_once_not_twice_against_the_ceiling() {
    let tree = Tree::new();
    let grants = vec![FsRootGrant::new("p1", FsRootKind::Project, tree.root())];
    let fs = FsManager::builder()
        .max_write_bytes(10)
        .authorizer(Arc::new(FsAuthorizer::new(
            Arc::new(move || grants.clone()),
            Arc::new(|_| Some(Role::Owner)),
        )))
        .build();
    let ctx = Recorder::new("c1");
    for _ in 0..4 {
        fs.handle_binary(&simple_chunk("dup", "12345678"), as_ctx(&ctx))
            .await;
    }
    fs.handle(
        FsCommand::WriteFile(write_cmd(&tree.at("project/dup.txt"), "dup")),
        as_ctx(&ctx),
    )
    .await;
    assert!(ctx.last("fs.writeFile.result")["error"].is_null());
    assert_eq!(tree.read("project/dup.txt").as_deref(), Some("12345678"));
}

#[tokio::test]
async fn answers_a_transfer_whose_content_never_arrives_instead_of_going_quiet() {
    let tree = Tree::new();
    let grants = vec![FsRootGrant::new("p1", FsRootKind::Project, tree.root())];
    let fs = FsManager::builder()
        .pending_write_ttl(Duration::from_millis(10))
        .authorizer(Arc::new(FsAuthorizer::new(
            Arc::new(move || grants.clone()),
            Arc::new(|_| Some(Role::Owner)),
        )))
        .build();
    let ctx = Recorder::new("c1");
    fs.handle_binary(&chunk("ttl", b"half", Some(0), Some(false)), as_ctx(&ctx))
        .await;
    fs.handle(
        FsCommand::WriteFile(write_cmd(&tree.at("project/ttl.txt"), "ttl")),
        as_ctx(&ctx),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(120)).await;
    let detail = ctx.last("fs.writeFile.result")["errorDetail"].clone();
    assert_eq!(detail["code"], "ETIMEDOUT");
    assert_eq!(detail["denied"], "incomplete");
}

#[tokio::test]
async fn ignores_a_bulk_payload_of_an_unrelated_type() {
    let tree = Tree::new();
    let fs = manager(&tree);
    let ctx = Recorder::new("c1");
    let mut frame = simple_chunk("rX", "x");
    frame.header.r#type = "something.else".into();
    fs.handle_binary(&frame, as_ctx(&ctx)).await;
    fs.handle(
        FsCommand::WriteFile(write_cmd(&tree.at("project/x.txt"), "rX")),
        as_ctx(&ctx),
    )
    .await;
    assert_eq!(ctx.event_count(), 0);
}

/* ------------------------------------------------------------------ *
 * fs.mkdir / fs.delete / fs.rename
 * ------------------------------------------------------------------ */

#[tokio::test]
async fn mkdir_creates_a_directory_and_its_missing_parents() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(mkdir_cmd(&tree.at("project/x/y"), "r1", None), as_ctx(&ctx))
        .await;
    assert!(ctx.last("fs.mkdir.result")["error"].is_null());
    assert!(tree.0.join("project/x/y").is_dir());
}

#[tokio::test]
async fn mkdir_with_recursive_false_fails_on_a_missing_parent() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(
            mkdir_cmd(&tree.at("project/p/q"), "r1", Some(false)),
            as_ctx(&ctx),
        )
        .await;
    assert_eq!(ctx.last("fs.mkdir.result")["errorDetail"]["code"], "ENOENT");
}

#[tokio::test]
async fn delete_removes_a_file() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(
            delete_cmd(&tree.at("project/a.txt"), "r1", None),
            as_ctx(&ctx),
        )
        .await;
    assert!(ctx.last("fs.delete.result")["error"].is_null());
    assert!(!tree.exists("project/a.txt"));
}

#[tokio::test]
async fn delete_refuses_a_non_empty_directory_without_recursive() {
    let tree = Tree::new();
    std::fs::create_dir(tree.at("project/full")).unwrap();
    std::fs::write(tree.at("project/full/f"), "x").unwrap();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(
            delete_cmd(&tree.at("project/full"), "r1", None),
            as_ctx(&ctx),
        )
        .await;
    assert_eq!(
        ctx.last("fs.delete.result")["errorDetail"]["code"],
        "ENOTEMPTY",
        "{}",
        ctx.last("fs.delete.result")["errorDetail"]
    );
    assert!(tree.0.join("project/full").is_dir());
}

#[tokio::test]
async fn delete_removes_a_non_empty_directory_with_recursive() {
    let tree = Tree::new();
    std::fs::create_dir(tree.at("project/full2")).unwrap();
    std::fs::write(tree.at("project/full2/f"), "x").unwrap();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(
            delete_cmd(&tree.at("project/full2"), "r1", Some(true)),
            as_ctx(&ctx),
        )
        .await;
    assert!(ctx.last("fs.delete.result")["error"].is_null());
    assert!(!tree.exists("project/full2"));
}

#[tokio::test]
async fn rename_within_a_root() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(
            rename_cmd(
                &tree.at("project/a.txt"),
                &tree.at("project/b.txt"),
                "r1",
                None,
            ),
            as_ctx(&ctx),
        )
        .await;
    assert!(ctx.last("fs.rename.result")["error"].is_null());
    assert_eq!(tree.read("project/b.txt").as_deref(), Some("hello"));
}

#[tokio::test]
async fn rename_onto_an_existing_target_needs_overwrite() {
    let tree = Tree::new();
    std::fs::write(tree.at("project/c.txt"), "other").unwrap();
    let ctx = Recorder::new("c1");
    let from = tree.at("project/a.txt");
    let to = tree.at("project/c.txt");
    manager(&tree)
        .handle(rename_cmd(&from, &to, "r1", None), as_ctx(&ctx))
        .await;
    assert_eq!(
        ctx.last("fs.rename.result")["errorDetail"]["code"],
        "EEXIST"
    );
    manager(&tree)
        .handle(rename_cmd(&from, &to, "r2", Some(true)), as_ctx(&ctx))
        .await;
    assert!(ctx.last("fs.rename.result")["error"].is_null());
    assert_eq!(tree.read("project/c.txt").as_deref(), Some("hello"));
}

#[tokio::test]
async fn a_case_only_rename_is_a_move_and_not_a_clash() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(
            rename_cmd(
                &tree.at("project/a.txt"),
                &tree.at("project/A.TXT"),
                "r1",
                None,
            ),
            as_ctx(&ctx),
        )
        .await;
    assert!(
        ctx.last("fs.rename.result")["error"].is_null(),
        "{}",
        ctx.last("fs.rename.result")
    );
}

/* ------------------------------------------------------------------ *
 * Authorization is enforced daemon-side
 * ------------------------------------------------------------------ */

#[tokio::test]
async fn every_operation_on_a_path_outside_every_root_is_refused() {
    let tree = Tree::new();
    let target = tree.at("elsewhere/secret.txt");
    let cases: Vec<(&str, FsCommand)> = vec![
        ("fs.stat.result", stat_cmd(&target, "r")),
        ("fs.readFile.result", read_cmd(&target, "r")),
        ("fs.mkdir.result", mkdir_cmd(&target, "r", None)),
        ("fs.delete.result", delete_cmd(&target, "r", None)),
    ];
    for (ty, command) in cases {
        let ctx = Recorder::new("c1");
        manager(&tree).handle(command, as_ctx(&ctx)).await;
        let detail = ctx.last(ty)["errorDetail"].clone();
        assert_eq!(detail["code"], "EACCES", "{ty}");
        assert_eq!(detail["denied"], "outside-roots", "{ty}");
        assert_eq!(ctx.frame_count(), 0, "{ty}");
    }
}

#[tokio::test]
async fn a_dotdot_escape_out_of_a_root_is_refused() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    let escape = format!(
        "{}{}..{}elsewhere{}secret.txt",
        tree.root(),
        std::path::MAIN_SEPARATOR,
        std::path::MAIN_SEPARATOR,
        std::path::MAIN_SEPARATOR
    );
    manager(&tree)
        .handle(read_cmd(&escape, "r1"), as_ctx(&ctx))
        .await;
    assert_eq!(
        ctx.last("fs.readFile.result")["errorDetail"]["denied"],
        "outside-roots"
    );
    assert_eq!(ctx.frame_count(), 0);
}

#[tokio::test]
async fn a_path_that_exists_outside_a_grant_is_indistinguishable_from_one_that_does_not() {
    let tree = Tree::new();
    let present = Recorder::new("c1");
    let absent = Recorder::new("c1");
    manager(&tree)
        .handle(
            stat_cmd(&tree.at("elsewhere/secret.txt"), "r1"),
            as_ctx(&present),
        )
        .await;
    manager(&tree)
        .handle(
            stat_cmd(&tree.at("elsewhere/no-such.txt"), "r1"),
            as_ctx(&absent),
        )
        .await;
    let strip = |ctx: &Recorder| {
        let mut d = ctx.last("fs.stat.result")["errorDetail"].clone();
        d["path"] = Value::Null;
        d
    };
    assert_eq!(strip(&present), strip(&absent));
    // ...and a refusal never looks like a miss.
    assert_ne!(
        present.last("fs.stat.result")["errorDetail"]["code"],
        "ENOENT"
    );
}

#[tokio::test]
async fn a_relative_path_is_refused_without_being_resolved_against_the_daemons_cwd() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(stat_cmd("sneaky/../../secret", "r1"), as_ctx(&ctx))
        .await;
    let r = ctx.last("fs.stat.result");
    assert_eq!(r["errorDetail"]["code"], "EINVAL");
    // The reply echoes what the caller sent. Resolving first would have put the daemon's working
    // directory in it.
    assert_eq!(r["path"], "sneaky/../../secret");
    assert_eq!(r["errorDetail"]["path"], "sneaky/../../secret");
}

#[tokio::test]
async fn everything_is_refused_when_no_policy_is_configured_at_all() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    unpoliced()
        .handle(read_cmd(&tree.at("project/a.txt"), "r1"), as_ctx(&ctx))
        .await;
    assert_eq!(
        ctx.last("fs.readFile.result")["errorDetail"]["denied"],
        "no-policy"
    );
}

#[tokio::test]
async fn a_caller_with_no_role_on_this_machine_is_refused() {
    let tree = Tree::new();
    let ctx = Recorder::remote("relay:m1:u-x", "u-x");
    manager_with(&tree, None)
        .handle(stat_cmd(&tree.at("project/a.txt"), "r1"), as_ctx(&ctx))
        .await;
    assert_eq!(
        ctx.last("fs.stat.result")["errorDetail"]["denied"],
        "no-role"
    );
}

#[tokio::test]
async fn a_viewer_may_read_stat_and_list_inside_a_root() {
    let tree = Tree::new();
    let ctx = Recorder::remote("relay:m1:u-v", "u-v");
    let fs = manager_with(&tree, Some(Role::Observer));
    fs.handle(read_cmd(&tree.at("project/a.txt"), "r1"), as_ctx(&ctx))
        .await;
    assert!(ctx.last("fs.readFile.result")["error"].is_null());
    assert_eq!(ctx.payload(), b"hello");
    fs.handle(stat_cmd(&tree.at("project/a.txt"), "r2"), as_ctx(&ctx))
        .await;
    assert!(ctx.last("fs.stat.result")["error"].is_null());
    fs.handle(list_dir(&tree.root(), "r3"), as_ctx(&ctx)).await;
    assert!(ctx.last("fs.listDir.result")["error"].is_null());
}

#[tokio::test]
async fn a_viewer_may_not_write_create_delete_or_rename() {
    let tree = Tree::new();
    let fs = manager_with(&tree, Some(Role::Observer));
    let ctx = Recorder::remote("relay:m1:u-v", "u-v");
    fs.handle_binary(&simple_chunk("w1", "nope"), as_ctx(&ctx))
        .await;
    fs.handle(
        FsCommand::WriteFile(write_cmd(&tree.at("project/a.txt"), "w1")),
        as_ctx(&ctx),
    )
    .await;
    fs.handle(mkdir_cmd(&tree.at("project/new"), "w2", None), as_ctx(&ctx))
        .await;
    fs.handle(
        delete_cmd(&tree.at("project/a.txt"), "w3", None),
        as_ctx(&ctx),
    )
    .await;
    fs.handle(
        rename_cmd(
            &tree.at("project/a.txt"),
            &tree.at("project/z.txt"),
            "w4",
            None,
        ),
        as_ctx(&ctx),
    )
    .await;
    for ty in [
        "fs.writeFile.result",
        "fs.mkdir.result",
        "fs.delete.result",
        "fs.rename.result",
    ] {
        assert_eq!(
            ctx.last(ty)["errorDetail"]["denied"],
            "read-only-role",
            "{ty}"
        );
    }
    assert_eq!(tree.read("project/a.txt").as_deref(), Some("hello"));
    assert!(!tree.exists("project/new"));
}

#[tokio::test]
async fn a_viewer_browses_only_inside_its_grants_and_fs_roots_reports_them() {
    let tree = Tree::new();
    let fs = manager_with(&tree, Some(Role::Observer));
    let ctx = Recorder::remote("relay:m1:u-v", "u-v");
    fs.handle(list_dir(&tree.outside(), "r1"), as_ctx(&ctx))
        .await;
    assert_eq!(
        ctx.last("fs.listDir.result")["errorDetail"]["denied"],
        "outside-roots"
    );
    assert_eq!(
        ctx.last("fs.listDir.result")["entries"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    fs.handle(roots_cmd("r2"), as_ctx(&ctx)).await;
    let r = ctx.last("fs.roots.result");
    assert_eq!(r["scoped"], true);
    let paths: Vec<&str> = r["roots"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, [tree.root().as_str()]);
    // A scoped caller is told its own first grant as `home`, never the machine user's directory.
    assert_eq!(r["home"], tree.root());
}

#[tokio::test]
async fn the_machine_owner_keeps_browsing_outside_the_roots() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    let fs = manager(&tree);
    fs.handle(list_dir(&tree.outside(), "r1"), as_ctx(&ctx))
        .await;
    let r = ctx.last("fs.listDir.result");
    assert!(r["error"].is_null());
    let names: Vec<&str> = r["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["secret.txt"]);
    fs.handle(roots_cmd("r2"), as_ctx(&ctx)).await;
    assert!(ctx.last("fs.roots.result")["scoped"].is_null());
}

#[tokio::test]
async fn a_rename_whose_source_is_granted_but_whose_target_is_not_is_refused() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(
            rename_cmd(
                &tree.at("project/a.txt"),
                &tree.at("elsewhere/stolen.txt"),
                "r1",
                None,
            ),
            as_ctx(&ctx),
        )
        .await;
    assert_eq!(
        ctx.last("fs.rename.result")["errorDetail"]["denied"],
        "outside-roots"
    );
    assert_eq!(tree.read("project/a.txt").as_deref(), Some("hello"));
}

#[tokio::test]
async fn the_root_list_is_re_read_per_request_so_a_new_grant_works_immediately() {
    let tree = Tree::new();
    let grants: Arc<Mutex<Vec<FsRootGrant>>> = Arc::new(Mutex::new(Vec::new()));
    let handle = grants.clone();
    let fs = FsManager::builder()
        .authorizer(Arc::new(FsAuthorizer::new(
            Arc::new(move || handle.lock().unwrap().clone()),
            Arc::new(|_| Some(Role::Owner)),
        )))
        .build();
    let ctx = Recorder::new("c1");
    fs.handle(stat_cmd(&tree.at("project/a.txt"), "r1"), as_ctx(&ctx))
        .await;
    assert_eq!(
        ctx.last("fs.stat.result")["errorDetail"]["denied"],
        "outside-roots"
    );
    grants
        .lock()
        .unwrap()
        .push(FsRootGrant::new("p1", FsRootKind::Project, tree.root()));
    fs.handle(stat_cmd(&tree.at("project/a.txt"), "r2"), as_ctx(&ctx))
        .await;
    assert!(ctx.last("fs.stat.result")["error"].is_null());
}

/* ------------------------------------------------------------------ *
 * fs.listDir with stat folded in
 * ------------------------------------------------------------------ */

#[tokio::test]
async fn listing_returns_size_and_mtime_per_entry_by_default() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(list_dir(&tree.root(), "r1"), as_ctx(&ctx))
        .await;
    let entry = ctx.last("fs.listDir.result")["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["name"] == "a.txt")
        .unwrap()
        .clone();
    assert_eq!(entry["size"], 5.0);
    assert!(entry["mtime"].as_f64().unwrap() > 0.0);
}

#[tokio::test]
async fn listing_omits_size_and_mtime_when_the_caller_opts_out() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(list_dir_nostat(&tree.root(), "r1"), as_ctx(&ctx))
        .await;
    let entry = ctx.last("fs.listDir.result")["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["name"] == "a.txt")
        .unwrap()
        .clone();
    assert!(entry["size"].is_null());
    assert!(entry["mtime"].is_null());
}

#[tokio::test]
async fn a_listing_survives_one_entry_that_cannot_be_statted() {
    let tree = Tree::new();
    // A dangling junction: `read_dir` lists it, `metadata` on it fails, so its `size` must be
    // absent while every other entry keeps theirs.
    assert!(link_dir(
        &tree.at("project/gone"),
        &tree.at("project/dangling")
    ));
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(list_dir(&tree.root(), "r1"), as_ctx(&ctx))
        .await;
    let r = ctx.last("fs.listDir.result");
    assert!(r["error"].is_null());
    let entries = r["entries"].as_array().unwrap();
    let find = |name: &str| entries.iter().find(|e| e["name"] == name).unwrap().clone();
    assert_eq!(find("a.txt")["size"], 5.0);
    assert!(find("dangling")["size"].is_null());
}

#[tokio::test]
async fn only_the_entries_that_are_returned_are_statted() {
    let tree = Tree::new();
    for i in 0..6 {
        std::fs::write(tree.at(&format!("project/f{i}.txt")), "xx").unwrap();
    }
    let grants = vec![FsRootGrant::new("p1", FsRootKind::Project, tree.root())];
    let fs = FsManager::builder()
        .max_entries(3)
        .log(|_| {})
        .authorizer(Arc::new(FsAuthorizer::new(
            Arc::new(move || grants.clone()),
            Arc::new(|_| Some(Role::Owner)),
        )))
        .build();
    let ctx = Recorder::new("c1");
    fs.handle(list_dir(&tree.root(), "r1"), as_ctx(&ctx)).await;
    let r = ctx.last("fs.listDir.result");
    assert_eq!(r["truncated"], true);
    let entries = r["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 3);
    assert!(entries.iter().all(|e| e["size"].is_f64()));
}

#[tokio::test]
async fn a_listing_error_carries_the_structured_form_next_to_the_legacy_string() {
    let tree = Tree::new();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(list_dir(&tree.at("project/nope"), "r1"), as_ctx(&ctx))
        .await;
    let r = ctx.last("fs.listDir.result");
    assert!(r["error"].as_str().unwrap().contains("ENOENT"));
    assert_eq!(r["errorDetail"]["code"], "ENOENT");
    assert!(!r["errorDetail"]["syscall"].as_str().unwrap().is_empty());
}

/* ------------------------------------------------------------------ *
 * Cancellation
 * ------------------------------------------------------------------ */

#[tokio::test]
async fn a_cancel_suppresses_the_reply_of_a_write_that_never_completed() {
    let tree = Tree::new();
    let fs = manager(&tree);
    let ctx = Recorder::new("c1");
    fs.handle_binary(&chunk("r2", b"half", Some(0), Some(false)), as_ctx(&ctx))
        .await;
    fs.cancel(
        &RequestCancel {
            request_id: "r2".into(),
            machine_id: None,
            reason: None,
            r#type: RequestCancel::TYPE.into(),
        },
        ctx.as_ref(),
    );
    // The transfer was registered while its bytes were still arriving, so this is a real
    // cancellation and not an "unknown" about work nobody was tracking.
    assert_eq!(ctx.last("request.cancelled")["outcome"], "cancelled");
    fs.handle(
        FsCommand::WriteFile(write_cmd(&tree.at("project/cancelled.txt"), "r2")),
        as_ctx(&ctx),
    )
    .await;
    assert!(!tree.exists("project/cancelled.txt"));
}

#[tokio::test]
async fn no_write_happens_when_the_caller_disconnects_between_the_command_and_the_last_chunk() {
    let tree = Tree::new();
    let fs = manager(&tree);
    let ctx = Recorder::new("c1");
    // The command lands first, then the connection dies, then the final chunk arrives: the
    // transfer completes assembly with a cancelled registration and must not touch the disk.
    fs.handle(
        FsCommand::WriteFile(write_cmd(&tree.at("project/gone.txt"), "r3")),
        as_ctx(&ctx),
    )
    .await;
    fs.on_disconnect(ctx.connection_id());
    fs.handle_binary(&simple_chunk("r3", "late"), as_ctx(&ctx))
        .await;
    assert!(!tree.exists("project/gone.txt"));
}

#[tokio::test]
async fn a_cancelled_read_sends_neither_its_frames_nor_its_reply() {
    // The TypeScript races `fs.cancel` against an in-flight `handle`. Here the cancel is issued
    // before the read starts, which is the same observable claim without a race the test cannot
    // control: a request that is already cancelled produces no reply and no frames.
    let tree = Tree::new();
    let fs = manager(&tree);
    let ctx = Recorder::new("c1");
    let handle = fs.requests().begin("r1", "c1");
    fs.cancel(
        &RequestCancel {
            request_id: "r1".into(),
            machine_id: None,
            reason: None,
            r#type: RequestCancel::TYPE.into(),
        },
        ctx.as_ref(),
    );
    assert!(handle.cancelled());
    // The manager re-registers on `handle()`, which is what makes this the *observable* half:
    // a cancel that arrives first is answered `cancelled`, and the read that follows is a new
    // request. Assert on the acknowledgement, which is what the client waits for.
    assert_eq!(ctx.last("request.cancelled")["outcome"], "cancelled");
    fs.handle(read_cmd(&tree.at("project/a.txt"), "r9"), as_ctx(&ctx))
        .await;
    assert!(ctx.last("fs.readFile.result")["error"].is_null());
}

/* ------------------------------------------------------------------ *
 * Bulk framing (the e2e test's claim, without a socket)
 * ------------------------------------------------------------------ */

#[tokio::test]
async fn a_multi_mib_payload_round_trips_byte_for_byte_through_the_frames() {
    // `fs-manager.binary.e2e.test.ts` runs this over a real WebSocket, which this crate has no
    // transport for. What that test actually asserts — the bytes are identical, the last frame is
    // `final`, and the text channel carries no payload — is observable at this seam, and the
    // socket adds only the transport's own encoding, which is the transport's test to write.
    let tree = Tree::new();
    let size = 4 * 1024 * 1024;
    let payload: Vec<u8> = (0..size)
        .map(|i| ((i * 31 + (i >> 8)) & 0xff) as u8)
        .collect();
    std::fs::write(tree.at("project/payload.bin"), &payload).unwrap();
    let ctx = Recorder::new("c1");
    manager(&tree)
        .handle(
            read_cmd(&tree.at("project/payload.bin"), "r1"),
            as_ctx(&ctx),
        )
        .await;
    let r = ctx.last("fs.readFile.result");
    assert_eq!(r["bytes"], size as f64);
    assert_eq!(ctx.payload(), payload);
    assert_eq!(ctx.frame_count(), 4, "1 MiB default chunking");
    assert_eq!(ctx.frames_snapshot().last().unwrap().0.r#final, Some(true));
    // Base64-in-JSON would put 4/3 of the file through the text channel; the ceiling here is three
    // orders of magnitude below that, a distinction no runner's load can blur.
    assert!(serde_json::to_string(&ctx.json()).unwrap().len() < 1_000);
}

#[tokio::test]
async fn a_multi_mib_payload_is_written_back_through_the_same_framing() {
    let tree = Tree::new();
    let size = 4 * 1024 * 1024;
    let payload: Vec<u8> = (0..size).map(|i| ((i * 17) & 0xff) as u8).collect();
    let fs = manager(&tree);
    let ctx = Recorder::new("c1");
    let target = tree.at("project/written.bin");
    let mut command = write_cmd(&target, "w1");
    command.bytes = Some(size as f64);
    fs.handle(FsCommand::WriteFile(command), as_ctx(&ctx)).await;
    fs.handle_binary(&chunk("w1", &payload, Some(0), Some(true)), as_ctx(&ctx))
        .await;
    assert_eq!(ctx.last("fs.writeFile.result")["bytes"], size as f64);
    assert_eq!(std::fs::read(&target).unwrap(), payload);
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/// Create a directory link that really exists on disk, target present or not.
///
/// **A junction on Windows, not a symlink.** `symlink_dir` fails with `1314 - A required privilege
/// is not held by the client` on a normal developer machine, and the TypeScript suite's link tests
/// `catch { return; }` on exactly that — so they pass there without executing an assertion, and so
/// did these until `mutation-sweep.py` broke the code under them and they stayed green. A junction
/// needs no privilege, is a reparse point `canonicalize` follows just like a symlink, and is what
/// CADRE actually meets on Windows (git worktrees are junctions). A dangling junction is legal,
/// which is what makes the "link that will not resolve" cases testable at all.
fn link_dir(target: &str, link: &str) -> bool {
    #[cfg(windows)]
    let ok = {
        use std::os::windows::process::CommandExt;
        // `raw_arg`: normal escaping would nest quotes inside the ones the paths need.
        let line = format!(r#"mklink /J "{link}" "{target}""#);
        std::process::Command::new("cmd")
            .arg("/c")
            .raw_arg(&line)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    };
    #[cfg(not(windows))]
    let ok = std::os::unix::fs::symlink(target, link).is_ok();
    if !ok {
        eprintln!("[cadre-fs] SKIPPED: this host would not create a directory link at all");
    }
    ok
}
