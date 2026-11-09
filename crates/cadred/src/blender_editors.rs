//! Retained owner-authored Blender documents. Saves record evidence, never publish game assets.
use super::{error, hash, io, receipts, StudioResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};
const BLEND_LIMIT: usize = 64 * 1024 * 1024;
const WATCH_SECONDS: u64 = 12 * 60 * 60;
const MAX_EDITORS: usize = 16;
#[cfg(unix)]
const HELPER: &str = include_str!(concat!(env!("OUT_DIR"), "/blender-edit.py"));
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn string<'a>(p: &'a Value, key: &str, max: usize) -> StudioResult<&'a str> {
    p[key]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= max)
        .ok_or_else(|| error(format!("Missing or invalid {key}.")))
}
fn uuid(id: &str) -> StudioResult<()> {
    if uuid::Uuid::parse_str(id).is_ok_and(|v| v.to_string() == id) {
        Ok(())
    } else {
        Err(error("Invalid Blender editor identity."))
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Record {
    schema: u8,
    id: String,
    root: String,
    game_id: String,
    thing: String,
    source_path: String,
    source_version: String,
    created_at: u64,
    touched_at: u64,
    saved_at: Option<u64>,
    saved_version: String,
    revision: u64,
}
struct Inner {
    directory: PathBuf,
    enabled: AtomicBool,
    serial: Mutex<()>,
    settling: Mutex<std::collections::HashMap<String, String>>,
}
#[derive(Clone)]
pub struct Editors(Arc<Inner>);
impl Editors {
    pub fn new(state: PathBuf) -> Self {
        let this = Self(Arc::new(Inner {
            directory: state.join("blender-editors"),
            enabled: AtomicBool::new(false),
            serial: Mutex::new(()),
            settling: Mutex::new(Default::default()),
        }));
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let weak = Arc::downgrade(&this.0);
            runtime.spawn(async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                    let Some(inner) = weak.upgrade() else {
                        break;
                    };
                    let _ = tokio::task::spawn_blocking(move || Self(inner).poll()).await;
                }
            });
        }
        this
    }
    pub fn set_enabled(&self, enabled: bool) {
        let _guard = self.0.serial.lock().unwrap();
        self.0.enabled.store(enabled, Ordering::SeqCst);
        if !enabled {
            self.0.settling.lock().unwrap().clear();
        }
    }
    fn base(&self) -> StudioResult<PathBuf> {
        receipts::private_directory(&self.0.directory)
    }
    fn folder(&self, id: &str) -> StudioResult<PathBuf> {
        uuid(id)?;
        let path = self.base()?.join(id);
        let metadata = std::fs::symlink_metadata(&path).map_err(io)?;
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err(error(
                "The retained Blender editor directory was substituted.",
            ));
        }
        receipts::private_directory(&path)
    }
    fn ids(&self) -> StudioResult<Vec<String>> {
        let mut ids = Vec::new();
        for (i, entry) in std::fs::read_dir(self.base()?).map_err(io)?.enumerate() {
            if i >= MAX_EDITORS {
                return Err(error(
                    "Sixteen retained Blender editors are full; close Blender and explicitly forget an old editor.",
                ));
            }
            let entry = entry.map_err(io)?;
            let id = entry
                .file_name()
                .into_string()
                .map_err(|_| error("Invalid Blender editor storage entry."))?;
            uuid(&id)?;
            if !entry.file_type().map_err(io)?.is_dir() {
                return Err(error(
                    "Blender editor storage contains a substituted directory.",
                ));
            }
            ids.push(id);
        }
        Ok(ids)
    }
    fn record(&self, id: &str) -> StudioResult<Record> {
        let r: Record = serde_json::from_slice(&receipts::read(
            &self.folder(id)?.join("record.json"),
            16384,
        )?)
        .map_err(io)?;
        if r.schema != 1
            || r.id != id
            || r.root.len() > 256
            || r.game_id.is_empty()
            || r.game_id.len() > 160
            || r.thing.is_empty()
            || r.thing.len() > 80
            || r.source_path.len() > 4096
            || r.source_version.len() != 64
            || r.saved_version.len() != 64
            || r.created_at > now().saturating_add(60)
            || r.touched_at > now().saturating_add(60)
        {
            return Err(error(
                "Damaged Blender editor receipt; no document was opened or exported.",
            ));
        }
        Ok(r)
    }
    fn save(&self, r: &Record) -> StudioResult<()> {
        let dir = self.folder(&r.id)?;
        receipts::write(
            &dir,
            &dir.join("record.json"),
            &serde_json::to_vec(r).map_err(io)?,
        )
    }
    fn document(&self, id: &str) -> StudioResult<Vec<u8>> {
        let bytes = receipts::read(&self.folder(id)?.join("project.blend"), BLEND_LIMIT)?;
        if !bytes.starts_with(b"BLENDER") {
            return Err(error(
                "The retained document is not an uncompressed Blender file.",
            ));
        }
        Ok(bytes)
    }
    fn view(r: &Record) -> Value {
        json!({"id":r.id,"gameId":r.game_id,"thing":r.thing,"sourcePath":r.source_path,"sourceVersion":r.source_version,"createdAt":r.created_at,"touchedAt":r.touched_at,"watchUntil":r.touched_at.saturating_add(WATCH_SECONDS),"savedAt":r.saved_at,"savedVersion":r.saved_version,"revision":r.revision})
    }
    pub fn history(&self, root: &str, game: &str) -> StudioResult<Value> {
        let _guard = self.0.serial.lock().unwrap();
        let mut editors = Vec::new();
        for id in self.ids()? {
            let Ok(r) = self.record(&id) else {
                continue;
            };
            if r.root == root && (game.is_empty() || r.game_id == game) {
                let mut v = Self::view(&r);
                v["available"] = json!(self.document(&id).is_ok());
                editors.push(v);
            }
        }
        Ok(json!({"editors":editors}))
    }
    pub fn existing(&self, root: &str, p: &Value) -> StudioResult<Option<Value>> {
        let _guard = self.0.serial.lock().unwrap();
        let game = string(p, "expectedGameId", 160)?;
        let thing = string(p, "thing", 80)?;
        for id in self.ids()? {
            let Ok(mut r) = self.record(&id) else {
                continue;
            };
            if r.root == root && r.game_id == game && r.thing == thing {
                self.document(&id)?;
                r.touched_at = now();
                self.save(&r)?;
                return Ok(Some(Self::view(&r)));
            }
        }
        Ok(None)
    }
    pub fn reopen(&self, root: &str, p: &Value) -> StudioResult<Value> {
        let _guard = self.0.serial.lock().unwrap();
        let id = string(p, "id", 36)?;
        let mut r = self.record(id)?;
        if r.root != root || p["expectedGameId"].as_str() != Some(r.game_id.as_str()) {
            return Err(error(
                "This retained editor belongs to another workspace/game.",
            ));
        }
        self.document(id)?;
        r.touched_at = now();
        self.save(&r)?;
        Ok(Self::view(&r))
    }
    pub fn create(&self, root: &str, p: &Value, bytes: &[u8]) -> StudioResult<Value> {
        let _guard = self.0.serial.lock().unwrap();
        if self.ids()?.len() >= MAX_EDITORS {
            return Err(error(
                "Sixteen retained Blender editors are full. Explicitly forget an old editor first.",
            ));
        }
        if bytes.len() > BLEND_LIMIT || !bytes.starts_with(b"BLENDER") {
            return Err(error("Blender returned an invalid or oversized document."));
        }
        let source_version = string(p, "expectedVersion", 64)?.to_owned();
        if source_version.len() != 64 || !source_version.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(error("Invalid original model version."));
        }
        let r = Record {
            schema: 1,
            id: uuid::Uuid::new_v4().to_string(),
            root: root.into(),
            game_id: string(p, "expectedGameId", 160)?.into(),
            thing: string(p, "thing", 80)?.into(),
            source_path: string(p, "path", 4096)?.into(),
            source_version,
            created_at: now(),
            touched_at: now(),
            saved_at: None,
            saved_version: hash(bytes),
            revision: 0,
        };
        let folder = receipts::private_directory(&self.base()?.join(&r.id))?;
        receipts::write(&folder, &folder.join("project.blend"), bytes)?;
        self.save(&r)?;
        Ok(Self::view(&r))
    }
    pub fn path(&self, id: &str) -> StudioResult<PathBuf> {
        self.document(id)?;
        Ok(self.folder(id)?.join("project.blend"))
    }
    pub fn export_snapshot(&self, root: &str, p: &Value) -> StudioResult<(Vec<u8>, Value)> {
        let _guard = self.0.serial.lock().unwrap();
        let r = self.record(string(p, "id", 36)?)?;
        if r.root != root
            || string(p, "expectedGameId", 160)? != r.game_id
            || string(p, "thing", 80)? != r.thing
            || p["expectedSavedVersion"].as_str() != Some(r.saved_version.as_str())
            || p["path"].as_str() != Some(r.source_path.as_str())
            || p["expectedVersion"].as_str() != Some(r.source_version.as_str())
        {
            return Err(error(
                "The original Blender editor, saved revision or model selection changed. Refresh before exporting.",
            ));
        }
        let bytes = self.document(&r.id)?;
        if hash(&bytes) != r.saved_version {
            return Err(error(
                "Blender is saving or has a newer revision. Wait for the saved card and review it.",
            ));
        }
        Ok((bytes, Self::view(&r)))
    }
    pub fn storage(&self) -> StudioResult<Value> {
        let _guard = self.0.serial.lock().unwrap();
        let mut rows = Vec::new();
        for id in self.ids()? {
            let status = if self.record(&id).is_ok() {
                "retained-unverified"
            } else {
                "damaged-or-interrupted"
            };
            rows.push(json!({"id":id,"status":status}));
        }
        Ok(json!({"editors":rows,"limit":MAX_EDITORS}))
    }
    pub fn forget_stored(&self, p: &Value) -> StudioResult<Value> {
        let _guard = self.0.serial.lock().unwrap();
        self.remove(string(p, "id", 36)?)
    }
    fn remove(&self, id: &str) -> StudioResult<Value> {
        let folder = self.folder(id)?;
        let mut recognized = Vec::new();
        for (index, entry) in std::fs::read_dir(&folder).map_err(io)?.enumerate() {
            if index >= 8 {
                return Err(error(
                    "Inspect unexpected private editor files before cleanup.",
                ));
            }
            let entry = entry.map_err(io)?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            let pending = name
                .strip_prefix(".pending-")
                .and_then(|s| s.strip_suffix(".tmp"))
                .is_some_and(|s| uuid(s).is_ok());
            if !["project.blend", "record.json"].contains(&name.as_ref()) && !pending {
                return Err(error(
                    "Close Blender and inspect unexpected editor files before cleanup.",
                ));
            }
            recognized.push(entry.path());
        }
        // Only fixed private filenames or recognizable atomic-write leftovers, never recursion.
        for path in recognized {
            std::fs::remove_file(path).map_err(io)?;
        }
        std::fs::remove_dir(folder).map_err(io)?;
        self.0.settling.lock().unwrap().remove(id);
        Ok(json!({"forgotten":true}))
    }
    pub fn forget(&self, root: &str, p: &Value) -> StudioResult<Value> {
        let _guard = self.0.serial.lock().unwrap();
        let id = string(p, "id", 36)?;
        let r = self.record(id)?;
        if r.root != root || p["expectedGameId"].as_str() != Some(r.game_id.as_str()) {
            return Err(error(
                "This retained editor belongs to another workspace/game.",
            ));
        }
        self.remove(id)
    }
    pub fn poll(&self) -> StudioResult<()> {
        let _guard = self.0.serial.lock().unwrap();
        if !self.0.enabled.load(Ordering::SeqCst) {
            return Ok(());
        }
        let mut settling = self.0.settling.lock().unwrap();
        for id in self.ids()? {
            let Ok(mut r) = self.record(&id) else {
                settling.remove(&id);
                continue;
            };
            if now() > r.touched_at.saturating_add(WATCH_SECONDS) {
                settling.remove(&id);
                continue;
            }
            let Ok(bytes) = self.document(&id) else {
                settling.remove(&id);
                continue;
            };
            let digest = hash(&bytes);
            if digest == r.saved_version {
                settling.remove(&id);
                continue;
            }
            if settling.get(&id) != Some(&digest) {
                settling.insert(id, digest);
                continue;
            }
            r.saved_version = digest;
            r.revision = r.revision.saturating_add(1);
            r.saved_at = Some(now());
            r.touched_at = now();
            self.save(&r)?;
            settling.remove(&id);
        }
        Ok(())
    }
}
/// Fixed scripts run against private copies, never a live document or a frame-supplied script.
#[cfg(unix)]
pub async fn convert(
    engine: &Path,
    scratch: &Path,
    input: &[u8],
    export: bool,
    check: &(dyn Fn() -> StudioResult<()> + Send + Sync),
) -> StudioResult<(Vec<u8>, Value)> {
    if HELPER.is_empty() {
        return Err(error(
            "This daemon was built without its Blender editing helper.",
        ));
    }
    std::fs::write(
        scratch.join(if export { "input.blend" } else { "input.glb" }),
        input,
    )
    .map_err(io)?;
    std::fs::write(scratch.join("blender-edit.py"), HELPER).map_err(io)?;
    super::process(
        engine,
        scratch,
        &[
            "-b",
            "--factory-startup",
            "--disable-autoexec",
            "-noaudio",
            "--python-exit-code",
            "1",
            "--python",
            "blender-edit.py",
            "--",
            if export { "export" } else { "create" },
        ],
        60,
        check,
    )
    .await?;
    let bytes = receipts::read(
        &scratch.join(if export { "output.glb" } else { "output.blend" }),
        if export { super::LIMIT } else { BLEND_LIMIT },
    )?;
    if export {
        super::validate(&bytes)?;
    }
    let report =
        serde_json::from_slice(&receipts::read(&scratch.join("report.json"), 4096)?).map_err(io)?;
    check()?;
    Ok((bytes, report))
}
#[cfg(target_os = "macos")]
pub async fn open(engine: &Path, document: &Path) -> StudioResult<()> {
    let app = engine
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .filter(|p| p.extension().is_some_and(|e| e == "app"))
        .ok_or_else(|| {
            error("Choose Blender inside a Blender.app bundle to open its editing window.")
        })?;
    let status = tokio::time::timeout(
        std::time::Duration::from_secs(20),
        cadre_process::tokio_command("/usr/bin/open")
            .args(["-n", "-a"])
            .arg(app)
            .arg("--args")
            .args(["--factory-startup", "--disable-autoexec", "--python-expr", "import bpy; bpy.context.preferences.filepaths.save_version=0; bpy.context.preferences.view.show_splash=False"])
            .arg(document)
            .kill_on_drop(true)
            .status(),
    )
    .await
    .map_err(|_| error("Opening Blender exceeded twenty seconds."))?
    .map_err(io)?;
    if !status.success() {
        return Err(error(
            "Blender did not open. The retained editing document was kept.",
        ));
    }
    Ok(())
}
#[cfg(not(target_os = "macos"))]
pub async fn open(_: &Path, _: &Path) -> StudioResult<()> {
    Err(error("Blender editing currently requires a local Mac."))
}

#[cfg(not(unix))]
pub async fn convert(
    _: &Path,
    _: &Path,
    _: &[u8],
    _: bool,
    _: &(dyn Fn() -> StudioResult<()> + Send + Sync),
) -> StudioResult<(Vec<u8>, Value)> {
    Err(error("Blender editing currently requires a local Mac."))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn input() -> Value {
        json!({"expectedGameId":"game","thing":"crate","path":"assets/crate.glb","expectedVersion":"a".repeat(64)})
    }
    fn bytes(n: u8) -> Vec<u8> {
        let mut b = b"BLENDER-v450".to_vec();
        b.push(n);
        b
    }
    fn created() -> (tempfile::TempDir, Editors, Value) {
        let state = tempfile::tempdir().unwrap();
        let editors = Editors::new(state.path().into());
        editors.set_enabled(true);
        let row = editors.create("root-one", &input(), &bytes(0)).unwrap();
        (state, editors, row)
    }
    fn export(row: &Value) -> Value {
        let mut p = input();
        p["id"] = row["id"].clone();
        p["expectedSavedVersion"] = row["savedVersion"].clone();
        p
    }
    #[cfg(unix)]
    #[test]
    fn retained_helper_matches_checked_out_plugin_source() {
        let source = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../plugins/3d-previewer/blender-edit.py");
        if source.exists() {
            assert_eq!(HELPER, std::fs::read_to_string(source).unwrap());
        }
    }
    #[test]
    fn creation_and_reopen_retain_original_document_and_source() {
        let (_state, e, r) = created();
        let id = r["id"].as_str().unwrap();
        std::fs::write(e.path(id).unwrap(), bytes(1)).unwrap();
        let mut p = input();
        p["path"] = json!("assets/new.glb");
        p["expectedVersion"] = json!("b".repeat(64));
        let reopened = e.existing("root-one", &p).unwrap().unwrap();
        assert_eq!(reopened["id"], r["id"]);
        assert_eq!(reopened["sourcePath"], "assets/crate.glb");
        assert_eq!(e.document(id).unwrap(), bytes(1));
        assert!(e.existing("other-root", &p).unwrap().is_none());
    }
    #[test]
    fn recovery_discovery_is_workspace_bound_without_a_readable_game_model() {
        let (_state, e, _r) = created();
        let mut p = input();
        p["expectedGameId"] = json!("another-game");
        e.create("root-one", &p, &bytes(0)).unwrap();
        e.create("other-root", &input(), &bytes(0)).unwrap();
        assert_eq!(
            e.history("root-one", "").unwrap()["editors"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            e.history("root-one", "game").unwrap()["editors"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert!(e.history("no-root", "").unwrap()["editors"]
            .as_array()
            .unwrap()
            .is_empty());
    }
    #[test]
    fn reopen_requires_custody_but_does_not_read_the_game_model() {
        let (_state, e, r) = created();
        let p = json!({"id":r["id"],"expectedGameId":"game"});
        assert_eq!(
            e.reopen("root-one", &p).unwrap()["sourcePath"],
            "assets/crate.glb"
        );
        assert!(e.reopen("another-root", &p).is_err());
        assert!(e
            .reopen("root-one", &json!({"id":r["id"],"expectedGameId":"other"}))
            .is_err());
        std::fs::remove_file(e.path(r["id"].as_str().unwrap()).unwrap()).unwrap();
        assert!(e.reopen("root-one", &p).is_err());
    }
    #[test]
    fn atomic_save_needs_two_equal_byte_observations_and_restart_resumes_without_replay() {
        let (state, e, r) = created();
        let id = r["id"].as_str().unwrap();
        let doc = e.path(id).unwrap();
        let temp = doc.with_file_name("save.tmp");
        std::fs::write(&temp, bytes(1)).unwrap();
        std::fs::rename(temp, &doc).unwrap();
        e.poll().unwrap();
        assert_eq!(
            e.history("root-one", "game").unwrap()["editors"][0]["revision"],
            0
        );
        std::fs::write(&doc, bytes(2)).unwrap();
        e.poll().unwrap();
        assert_eq!(e.record(id).unwrap().revision, 0);
        e.poll().unwrap();
        assert_eq!(e.record(id).unwrap().revision, 1);
        e.poll().unwrap();
        assert_eq!(e.record(id).unwrap().revision, 1);
        std::fs::write(doc, bytes(3)).unwrap();
        drop(e);
        let restarted = Editors::new(state.path().into());
        restarted.set_enabled(true);
        restarted.poll().unwrap();
        assert_eq!(restarted.record(id).unwrap().revision, 1);
        restarted.poll().unwrap();
        assert_eq!(restarted.record(id).unwrap().revision, 2);
    }
    #[test]
    fn export_hashes_the_actual_snapshot_and_rejects_every_custody_mismatch() {
        let (_state, e, r) = created();
        let p = export(&r);
        assert_eq!(e.export_snapshot("root-one", &p).unwrap().0, bytes(0));
        assert!(e.export_snapshot("another-root", &p).is_err());
        for key in [
            "thing",
            "expectedGameId",
            "path",
            "expectedVersion",
            "expectedSavedVersion",
        ] {
            let mut changed = p.clone();
            changed[key] = json!("changed");
            assert!(e.export_snapshot("root-one", &changed).is_err(), "{key}");
        }
        std::fs::write(e.path(r["id"].as_str().unwrap()).unwrap(), bytes(1)).unwrap();
        assert!(e.export_snapshot("root-one", &p).is_err());
    }
    #[test]
    fn expired_watches_stay_inert_until_an_explicit_reopen() {
        let (_state, e, r) = created();
        let id = r["id"].as_str().unwrap();
        let mut record = e.record(id).unwrap();
        record.touched_at = now() - WATCH_SECONDS - 1;
        e.save(&record).unwrap();
        std::fs::write(e.path(id).unwrap(), bytes(1)).unwrap();
        e.poll().unwrap();
        e.poll().unwrap();
        assert_eq!(e.record(id).unwrap().revision, 0);
        e.existing("root-one", &input()).unwrap();
        e.poll().unwrap();
        e.poll().unwrap();
        assert_eq!(e.record(id).unwrap().revision, 1);
    }
    #[test]
    fn cleanup_is_scoped_explicit_and_preserves_unrecognized_files() {
        let (_state, e, r) = created();
        let id = r["id"].as_str().unwrap();
        let p = json!({"id":id,"expectedGameId":"game"});
        assert!(e.forget("another-root", &p).is_err());
        assert!(e
            .forget("root-one", &json!({"id":id,"expectedGameId":"other"}))
            .is_err());
        let unknown = e.folder(id).unwrap().join("project.blend1");
        std::fs::write(&unknown, b"owner backup").unwrap();
        assert!(e.forget("root-one", &p).is_err());
        assert!(e.path(id).is_ok());
        std::fs::remove_file(unknown).unwrap();
        e.forget("root-one", &p).unwrap();
        assert!(e.ids().unwrap().is_empty());
    }
    #[cfg(unix)]
    #[test]
    fn linked_documents_and_substituted_editor_directories_are_refused() {
        use std::os::unix::fs::symlink;
        let (state, e, r) = created();
        let id = r["id"].as_str().unwrap();
        let doc = e.path(id).unwrap();
        let outside = state.path().join("outside.blend");
        std::fs::write(&outside, bytes(1)).unwrap();
        std::fs::remove_file(&doc).unwrap();
        symlink(&outside, &doc).unwrap();
        assert!(e.document(id).is_err());
        assert_eq!(std::fs::read(&outside).unwrap(), bytes(1));
        std::fs::remove_file(&doc).unwrap();
        let folder = e.folder(id).unwrap();
        let moved = state.path().join("moved");
        std::fs::rename(&folder, &moved).unwrap();
        symlink(&moved, &folder).unwrap();
        assert!(e.record(id).is_err());
        assert!(e.ids().is_err());
    }
    #[test]
    fn unknown_editor_reads_do_not_allocate_storage() {
        let (_state, e, _r) = created();
        for _ in 0..20 {
            let id = uuid::Uuid::new_v4().to_string();
            assert!(e.record(&id).is_err());
            assert!(e.document(&id).is_err());
        }
        assert_eq!(e.ids().unwrap().len(), 1);
    }
    #[test]
    fn bounded_storage_never_evicts_an_edit_to_admit_another() {
        let (_state, e, r) = created();
        for n in 1..MAX_EDITORS {
            let mut p = input();
            p["thing"] = json!(format!("thing-{n}"));
            e.create("root-one", &p, &bytes(0)).unwrap();
        }
        assert!(e.create("root-one", &input(), &bytes(0)).is_err());
        assert_eq!(e.ids().unwrap().len(), MAX_EDITORS);
        assert!(e.path(r["id"].as_str().unwrap()).is_ok());
    }
}
