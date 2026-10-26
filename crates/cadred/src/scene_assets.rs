//! Saved Godot visuals, exported from a script-free private resource snapshot.
use crate::{
    asset_studio::{StudioAuthorizer, StudioError, StudioResult},
    godot_play::projects,
};
use cadre_fs::{is_relay_connection, requester_of, FsAccess, ReplyContext};
use cadre_protocol::generated::{PluginCall, Role};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

pub const PLUGIN_ID: &str = "cadre.3d-previewer";
/// The 3D Previewer's Godot helper, staged by `build.rs` from `plugins/`. **Empty** in a daemon
/// built without the private plugins submodule (#740), and a scene preview is then refused.
const HELPER: &str = include_str!(concat!(env!("OUT_DIR"), "/scene-assets.gd"));
const MAX_BYTES: usize = 128 * 1024 * 1024;
const METHODS: &[&str] = &[
    "scene.list",
    "scene.preview",
    "scene.cancel",
    "scene.groups",
    "scene.group.save",
];
#[derive(Clone)]
pub struct Router(Arc<Inner>);
struct Inner {
    authorizer: StudioAuthorizer,
    state: PathBuf,
    enabled: AtomicBool,
    generation: AtomicU64,
    #[allow(clippy::type_complexity)] // read in place; an alias would name a one-use type
    pending: Mutex<HashMap<String, (String, String, Arc<AtomicBool>)>>,
    serial: tokio::sync::Semaphore,
}
struct Cleanup(PathBuf);
impl Drop for Cleanup {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn error(message: impl Into<String>) -> StudioError {
    StudioError::recoverable("SCENE_ASSET", message.into())
}
fn io(e: impl std::fmt::Display) -> StudioError {
    error(e.to_string())
}
fn text<'a>(p: &'a Value, key: &str) -> StudioResult<&'a str> {
    p[key]
        .as_str()
        .filter(|v| !v.is_empty() && v.len() <= 4096)
        .ok_or_else(|| error(format!("Missing {key}")))
}
fn hash(bytes: &[u8]) -> String {
    crate::node_runtime::sha256_hex(bytes)
}
fn write(path: &Path, bytes: impl AsRef<[u8]>) -> StudioResult<()> {
    use std::io::Write;
    let temporary = path.with_file_name(format!(".{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(io)?;
        file.write_all(bytes.as_ref()).map_err(io)?;
        std::fs::rename(&temporary, path).map_err(io)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(temporary);
    }
    result
}

fn group_record(
    params: &Value,
    nodes: &Value,
    fingerprint: &str,
    previous: Option<&Value>,
) -> StudioResult<Value> {
    let mut group = json!({"name":text(params, "name")?,"nodes":nodes,"fingerprint":fingerprint});
    if let Some(category) = params
        .get("category")
        .or_else(|| previous.and_then(|g| g.get("category")))
    {
        if !category.as_str().is_some_and(|s| {
            matches!(
                s,
                "vegetation" | "props" | "architecture" | "terrain" | "unorganized"
            )
        }) {
            return Err(error("Invalid asset category"));
        }
        group["category"] = category.clone();
    }
    Ok(group)
}

fn read_json(path: &Path) -> StudioResult<Value> {
    let metadata = std::fs::symlink_metadata(path).map_err(io)?;
    if !metadata.is_file() || metadata.len() > 8 * 1024 * 1024 {
        return Err(error("Invalid scene metadata file"));
    }
    serde_json::from_slice(&std::fs::read(path).map_err(io)?).map_err(io)
}
fn directory(root: &Path, relative: &str) -> StudioResult<PathBuf> {
    // Check each existing component before creating a descendant (including .cadre symlinks).
    let root = root.canonicalize().map_err(io)?;
    let mut path = root.clone();
    for component in Path::new(relative).components() {
        if !matches!(component, std::path::Component::Normal(_)) {
            return Err(error("Invalid cache path"));
        }
        path.push(component);
        if !path.exists() {
            std::fs::create_dir(&path).map_err(io)?;
        }
        path = path.canonicalize().map_err(io)?;
        if !path.starts_with(&root) {
            return Err(error("Cache directory leaves the workspace"));
        }
    }
    Ok(path)
}

impl Router {
    pub fn new(authorizer: StudioAuthorizer, state: PathBuf) -> Self {
        Self(Arc::new(Inner {
            authorizer,
            state,
            enabled: AtomicBool::new(false),
            generation: AtomicU64::new(0),
            pending: Mutex::new(HashMap::new()),
            serial: tokio::sync::Semaphore::new(1),
        }))
    }
    fn admitted(&self, generation: u64, cancelled: &AtomicBool) -> StudioResult<()> {
        if cancelled.load(Ordering::SeqCst)
            || !self.0.enabled.load(Ordering::SeqCst)
            || generation != self.0.generation.load(Ordering::SeqCst)
        {
            Err(error("Scene task cancelled; refresh to retry"))
        } else {
            Ok(())
        }
    }
    async fn answer(
        &self,
        call: &PluginCall,
        ctx: &dyn ReplyContext,
        generation: u64,
        cancelled: Arc<AtomicBool>,
    ) -> StudioResult<Value> {
        self.admitted(generation, &cancelled)?;
        if is_relay_connection(ctx.connection_id()) || !cfg!(target_os = "macos") {
            return Err(error(
                "Godot scene assets currently require a local Mac connection",
            ));
        }
        if call.plugin_id != PLUGIN_ID
            || !matches!(
                call.contribution_id.as_str(),
                "cadre.3d-previewer.editor" | "cadre.3d-previewer.service"
            )
            || !METHODS.contains(&call.method.as_str())
        {
            return Err(error("Unknown scene operation"));
        }
        let instance = call
            .instance_id
            .as_deref()
            .filter(|v| !v.is_empty())
            .ok_or_else(|| error("Missing plugin tab identity"))?;
        let workspace = self
            .0
            .authorizer
            .resolve_context(&call.context, &requester_of(ctx), FsAccess::Write)
            .await?;
        if workspace.role != Role::Owner {
            return Err(error("Scene extraction requires the local workspace owner"));
        }
        let root = PathBuf::from(&workspace.root).canonicalize().map_err(io)?;
        let p = call.params.clone().unwrap_or_else(|| json!({}));
        if !p.is_object() {
            return Err(error("Invalid scene parameters"));
        }
        if call.method == "scene.cancel" {
            for (connection, tab, flag) in self.0.pending.lock().unwrap().values() {
                if connection == ctx.connection_id()
                    && tab == instance
                    && !Arc::ptr_eq(flag, &cancelled)
                {
                    flag.store(true, Ordering::SeqCst);
                }
            }
            return Ok(json!({"cancelled":true}));
        }
        let _permit = self.0.serial.acquire().await.map_err(io)?;
        self.admitted(generation, &cancelled)?;
        let current = self
            .0
            .authorizer
            .resolve_context(&call.context, &requester_of(ctx), FsAccess::Write)
            .await?;
        if current.role != Role::Owner
            || PathBuf::from(current.root).canonicalize().map_err(io)? != root
        {
            return Err(error("Workspace permission changed"));
        }
        if call.method == "scene.list" {
            let projects = projects::list_projects(&root)?;
            let mut scenes = Vec::new();
            for project in projects["projects"].as_array().unwrap() {
                let id = project["id"].as_str().unwrap();
                for mut scene in projects::list_scenes(&root, id)?["scenes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .cloned()
                {
                    scene["projectId"] = json!(id);
                    scenes.push(scene);
                    if scenes.len() > 200 {
                        break;
                    }
                }
                if scenes.len() > 200 {
                    break;
                }
            }
            let truncated = scenes.len() > 200;
            scenes.truncate(200);
            return Ok(json!({"scenes": scenes,"truncated":truncated}));
        }
        let project_id = text(&p, "projectId")?;
        let project = projects::project(&root, project_id)?;
        let scene = text(&p, "scene")?.trim_start_matches("res://");
        let scene_path = projects::contained(&project, scene)?;
        if scene_path.extension().and_then(|v| v.to_str()) != Some("tscn") {
            return Err(error(
                "Binary .scn scenes are listed but cannot yet be extracted; save as .tscn in Godot",
            ));
        }
        let storage = directory(&root, ".cadre/scene-assets")?;
        let source_key = hash(format!("{project_id}/{scene}").as_bytes());
        let group_file = storage.join(format!("groups-{source_key}.json"));
        let mut groups = if group_file.exists() {
            read_json(&group_file)?
        } else {
            json!([])
        };
        if call.method == "scene.groups" {
            return Ok(json!({"groups":groups}));
        }
        if HELPER.is_empty() {
            return Err(error(
                "This build has no 3D Previewer scene helper: it was built without the bundled plugins",
            ));
        }
        let mut snapshot = Snapshot::default();
        snapshot.add(&project, scene)?;
        let fingerprint = snapshot.fingerprint();
        if p.get("fingerprint")
            .is_some_and(|v| v.as_str() != Some(&fingerprint))
        {
            return Err(error(
                "Scene or dependency changed. Refresh and reselect the asset before continuing.",
            ));
        }
        let nodes = p.get("nodes").cloned().unwrap_or_else(|| json!([]));
        let nodes_array = nodes
            .as_array()
            .filter(|a| {
                a.len() <= 256
                    && a.iter()
                        .all(|v| v.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 4096))
            })
            .ok_or_else(|| error("Select at most 256 scene nodes"))?;
        if call.method == "scene.group.save" {
            text(&p, "fingerprint")?;
            let full_key = hash(format!("{}:{fingerprint}:[]", hash(HELPER.as_bytes())).as_bytes());
            let full_index = read_json(&storage.join(format!("cache/{full_key}/manifest.json")))?;
            if !nodes_array.iter().all(|path| {
                full_index["nodes"]
                    .as_array()
                    .is_some_and(|all| all.iter().any(|node| node["path"] == *path))
            }) {
                return Err(error(
                    "Group contains a missing node; refresh and select it again",
                ));
            }
            let name = text(&p, "name")?;
            if name.chars().count() > 80 || nodes_array.is_empty() {
                return Err(error("A group needs a short name and selected nodes"));
            }
            let list = groups
                .as_array_mut()
                .ok_or_else(|| error("Invalid saved groups"))?;
            if list.len() >= 100 && !list.iter().any(|g| g["name"].as_str() == Some(name)) {
                return Err(error("This scene already has 100 groups"));
            }
            let group = group_record(
                &p,
                &nodes,
                &fingerprint,
                list.iter().find(|g| g["name"].as_str() == Some(name)),
            )?;
            list.retain(|g| g["name"].as_str() != Some(name));
            list.push(group);
            if serde_json::to_vec(&groups).map_err(io)?.len() > 24 * 1024 {
                return Err(error(
                    "Saved groups exceed 24 KiB; select fewer nodes or use a parent node",
                ));
            }
            let temporary = storage.join(format!("{}.tmp", uuid::Uuid::new_v4()));
            write(&temporary, serde_json::to_vec(&groups).map_err(io)?)?;
            std::fs::rename(temporary, group_file).map_err(io)?;
            return Ok(json!({"groups":groups}));
        }
        let key = hash(format!("{}:{fingerprint}:{nodes}", hash(HELPER.as_bytes())).as_bytes());
        let relative = format!(".cadre/scene-assets/cache/{key}");
        let cache = directory(&root, &relative)?;
        if !cache.join("manifest.json").exists() || !cache.join("preview.glb").exists() {
            let jobs = directory(&root, ".cadre/scene-assets/jobs")?;
            let job = jobs.join(uuid::Uuid::new_v4().to_string());
            std::fs::create_dir(&job).map_err(io)?;
            let _cleanup = Cleanup(job.clone());
            snapshot.save(&job)?;
            write(
                &job.join("project.godot"),
                "config_version=5\n[rendering]\nrenderer/rendering_method=\"gl_compatibility\"\n",
            )?;
            write(&job.join("scene-assets.gd"), HELPER)?;
            write(
                &job.join("request.json"),
                serde_json::to_vec(&json!({"scene":scene,"nodes":nodes,"output":job}))
                    .map_err(io)?,
            )?;
            let config = crate::paths::read_plugin_config(&self.0.state, "cadre.godot-play");
            let (engine, _) =
                projects::engine(config.get("godotPath").and_then(Value::as_str)).await?;
            // Only the private project is imported; original scripts, autoloads and editor plugins never enter it.
            self.run(
                &engine,
                &job,
                &["--editor", "--import"],
                generation,
                &cancelled,
            )
            .await?;
            self.run(
                &engine,
                &job,
                &["--script", "res://scene-assets.gd", "--", "request.json"],
                generation,
                &cancelled,
            )
            .await?;
            self.admitted(generation, &cancelled)?;
            let current = self
                .0
                .authorizer
                .resolve_context(&call.context, &requester_of(ctx), FsAccess::Write)
                .await?;
            if current.role != Role::Owner
                || PathBuf::from(current.root).canonicalize().map_err(io)? != root
            {
                return Err(error("Workspace permission changed during extraction"));
            }
            let glb = std::fs::read(job.join("preview.glb")).map_err(io)?;
            if glb.len() > 32 * 1024 * 1024 {
                return Err(error(
                    "Scene preview exceeds 32 MiB; select a smaller asset",
                ));
            }
            let manifest = std::fs::read(job.join("manifest.json")).map_err(io)?;
            write(&cache.join("preview.glb"), glb)?;
            write(&cache.join("manifest.json"), manifest)?;
        }
        let manifest = read_json(&cache.join("manifest.json"))?;
        let all = manifest["nodes"]
            .as_array()
            .ok_or_else(|| error("Invalid scene index"))?;
        let offset = p.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
        let mut page = Vec::new();
        let mut bytes = 0;
        for node in all.iter().skip(offset).take(60) {
            let size = serde_json::to_vec(node).map_err(io)?.len();
            if bytes + size > 24 * 1024 {
                break;
            }
            bytes += size;
            page.push(node.clone());
        }
        if page.is_empty() && offset < all.len() {
            return Err(error("A scene node exceeds the preview metadata limit"));
        }
        let next = offset.saturating_add(page.len());
        let answer = json!({"file":format!("{relative}/preview.glb"),"fingerprint":fingerprint,"nodes":page,"total":all.len(),"next":if next<all.len(){Some(next)}else{None},"warnings":manifest["warnings"].as_array().map(|w|w.iter().take(20).collect::<Vec<_>>()),"groups":groups,"scripts":snapshot.scripts.iter().take(20).collect::<Vec<_>>()});
        // Leave room for the bridge envelope under its 64 KiB JSON ceiling.
        if serde_json::to_vec(&answer).map_err(io)?.len() > 60 * 1024 {
            return Err(error(
                "Scene metadata exceeds the preview limit; use a smaller source scene",
            ));
        }
        Ok(answer)
    }
    async fn run(
        &self,
        engine: &Path,
        job: &Path,
        args: &[&str],
        generation: u64,
        cancelled: &AtomicBool,
    ) -> StudioResult<()> {
        let log_path = job.join("worker.log");
        let log = std::fs::File::create(&log_path).map_err(io)?;
        let mut child = tokio::process::Command::new(engine)
            .args(["--headless", "--path"])
            .arg(job)
            .args(args)
            .current_dir(job)
            .stdin(std::process::Stdio::null())
            .stdout(log.try_clone().map_err(io)?)
            .stderr(log)
            .kill_on_drop(true)
            .spawn()
            .map_err(io)?;
        let deadline = std::time::Instant::now() + Duration::from_secs(60);
        loop {
            if let Err(e) = self.admitted(generation, cancelled) {
                let _ = child.kill().await;
                return Err(e);
            }
            if std::time::Instant::now() > deadline
                || std::fs::metadata(&log_path).is_ok_and(|m| m.len() > 2 * 1024 * 1024)
            {
                let _ = child.kill().await;
                return Err(error(
                    "Godot scene extraction exceeded its time or output limit",
                ));
            }
            if let Some(status) = child.try_wait().map_err(io)? {
                if status.success() {
                    return Ok(());
                }
                let output = std::fs::read_to_string(&log_path).unwrap_or_default();
                return Err(error(format!(
                    "Godot could not extract this scene: {}",
                    output
                        .chars()
                        .rev()
                        .take(2000)
                        .collect::<String>()
                        .chars()
                        .rev()
                        .collect::<String>()
                )));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}

impl crate::plugins::ServicePlugin for Router {
    fn generation(&self) -> u64 {
        self.0.generation.load(Ordering::SeqCst)
    }
    fn set_enabled(&self, enabled: bool) {
        if self.0.enabled.swap(enabled, Ordering::SeqCst) != enabled {
            self.0.generation.fetch_add(1, Ordering::SeqCst);
        }
    }
    fn on_disconnect(&self, id: &str) {
        for (connection, _, flag) in self.0.pending.lock().unwrap().values() {
            if connection == id {
                flag.store(true, Ordering::SeqCst);
            }
        }
    }
    fn handle_authorized(
        &self,
        call: PluginCall,
        ctx: Arc<dyn ReplyContext>,
        generation: u64,
    ) -> futures::future::BoxFuture<'static, ()> {
        let router = self.clone();
        let id = uuid::Uuid::new_v4().to_string();
        let flag = Arc::new(AtomicBool::new(false));
        self.0.pending.lock().unwrap().insert(
            id.clone(),
            (
                ctx.connection_id().into(),
                call.instance_id.clone().unwrap_or_default(),
                flag.clone(),
            ),
        );
        Box::pin(async move {
            let result = router.answer(&call, ctx.as_ref(), generation, flag).await;
            router.0.pending.lock().unwrap().remove(&id);
            crate::asset_studio::router::reply(ctx.as_ref(), &call, result);
        })
    }
    fn refuse(&self, ctx: &dyn ReplyContext, call: &PluginCall, message: &str) {
        crate::asset_studio::router::reply_unroutable(ctx, call, message);
    }
}

/// No scripts or project settings cross into the importer. Godot handles the actual resource format.
#[derive(Default)]
struct Snapshot {
    files: BTreeMap<String, Vec<u8>>,
    scripts: Vec<String>,
    total: usize,
}
fn field(line: &str, key: &str) -> Option<String> {
    let tail = line.split_once(&format!("{key}="))?.1;
    let mut stream = serde_json::Deserializer::from_str(tail).into_iter::<String>();
    stream.next()?.ok()
}
impl Snapshot {
    fn add(&mut self, root: &Path, relative: &str) -> StudioResult<()> {
        let relative = relative.strip_prefix("res://").unwrap_or(relative);
        if self.files.contains_key(relative) {
            return Ok(());
        }
        if self.files.len() > 2000 {
            return Err(error("Scene has too many dependencies"));
        }
        let path = projects::contained(root, relative)?;
        let size = std::fs::metadata(&path).map_err(io)?.len();
        if size > 32 * 1024 * 1024 || self.total.saturating_add(size as usize) > MAX_BYTES {
            return Err(error("Scene dependencies exceed the extraction budget"));
        }
        let bytes = std::fs::read(&path).map_err(io)?;
        self.total += bytes.len();
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        self.files.insert(relative.into(), vec![]); // Break resource cycles.
        let result = match ext {
            "tscn" | "tres" => {
                let source = String::from_utf8(bytes).map_err(io)?;
                let mut scripts = Vec::new();
                let mut lines = Vec::new();
                for line in source.lines() {
                    if line.trim_start().starts_with("[ext_resource ") {
                        let dependency = field(line, "path")
                            .ok_or_else(|| error("Resource has no readable path"))?;
                        if matches!(
                            Path::new(&dependency).extension().and_then(|e| e.to_str()),
                            Some("gd" | "cs" | "gdextension")
                        ) || field(line, "type").is_some_and(|t| t.contains("Script"))
                        {
                            if let Some(id) = field(line, "id") {
                                scripts.push(id);
                            }
                            self.scripts.push(dependency);
                            continue;
                        }
                        self.add(root, &dependency)?;
                    }
                    if line.trim_start().starts_with("script =") || line.contains("script/source") {
                        continue;
                    }
                    if line.contains("type=\"GDScript\"") || line.contains("type=\"CSharpScript\"")
                    {
                        return Err(error(
                            "Embedded scripts must be externalized before scene extraction",
                        ));
                    }
                    lines.push(line.to_owned());
                }
                let mut sanitized = lines.join("\n");
                for id in scripts {
                    sanitized = sanitized
                        .replace(&format!("ExtResource(\"{id}\")"), "null")
                        .replace(&format!("ExtResource( \"{id}\" )"), "null");
                }
                sanitized.into_bytes()
            }
            "glb" | "gltf" => {
                let document: Value = if ext == "gltf" {
                    serde_json::from_slice(&bytes).map_err(io)?
                } else {
                    if bytes.len() < 20 {
                        return Err(error("Invalid GLB"));
                    }
                    let length = u32::from_le_bytes(bytes[12..16].try_into().unwrap()) as usize;
                    serde_json::from_slice(
                        bytes
                            .get(20..20 + length)
                            .ok_or_else(|| error("Invalid GLB JSON"))?,
                    )
                    .map_err(io)?
                };
                for list in ["buffers", "images"] {
                    for entry in document[list].as_array().into_iter().flatten() {
                        if let Some(uri) = entry["uri"].as_str().filter(|u| !u.starts_with("data:"))
                        {
                            let parent = Path::new(relative).parent().unwrap_or(Path::new(""));
                            if uri.contains(':') || uri.starts_with('/') || uri.contains('%') {
                                return Err(error(
                                    "Model uses an unsupported external resource URI",
                                ));
                            }
                            self.add(root, &parent.join(uri).to_string_lossy())?;
                        }
                    }
                }
                bytes
            }
            "png" | "jpg" | "jpeg" | "webp" | "svg" | "bin" => bytes,
            "gdshader" => {
                if bytes.windows(8).any(|w| w == b"#include") {
                    return Err(error(
                        "Shader includes are not supported by scene extraction",
                    ));
                }
                bytes
            }
            _ => return Err(error(format!("Unsupported scene dependency: {relative}"))),
        };
        self.files.insert(relative.into(), result);
        Ok(())
    }
    fn fingerprint(&self) -> String {
        let mut digest = Sha256::new();
        for (name, bytes) in &self.files {
            digest.update(name.as_bytes());
            digest.update([0]);
            digest.update(bytes);
        }
        crate::node_runtime::lower_hex(&digest.finalize())
    }
    fn save(&self, root: &Path) -> StudioResult<()> {
        for (name, bytes) in &self.files {
            let path = root.join(name);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).map_err(io)?;
            }
            write(&path, bytes)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The helper is staged from `plugins/` by `build.rs`. With the submodule checked out it must be
    /// the real script, byte for byte; it is empty only in a daemon built without the plugins, and
    /// never where `CADRE_REQUIRE_PLUGINS=1` (every CI workflow that fetches them) was set (#740).
    #[test]
    fn the_scene_helper_is_the_plugins_script_whenever_plugins_are_checked_out() {
        let source = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../plugins/3d-previewer/scene-assets.gd");
        match std::fs::read_to_string(&source) {
            Ok(script) => {
                assert!(
                    !HELPER.is_empty(),
                    "plugins/ is checked out, yet the helper is empty"
                );
                assert_eq!(HELPER, script, "the staged helper differs from plugins/");
            }
            Err(_) => {
                assert!(
                    std::env::var("CADRE_REQUIRE_PLUGINS").as_deref() != Ok("1"),
                    "plugins/ is required here and is missing"
                );
                assert!(
                    HELPER.is_empty(),
                    "no plugins/, yet a helper was compiled in"
                );
                eprintln!(
                    "[cadre] plugins/ is not checked out, so the scene helper is empty; \
                     with access, run: git submodule update --init plugins"
                );
            }
        }
    }
    #[test]
    fn group_categories_round_trip_without_breaking_legacy_groups() {
        let nodes = json!(["TreeTrunk", "TreeCanopy"]);
        let legacy = group_record(&json!({"name":"Tree"}), &nodes, "v1", None).unwrap();
        assert!(legacy.get("category").is_none());
        let saved = group_record(
            &json!({"name":"Tree", "category":"vegetation"}),
            &nodes,
            "v2",
            Some(&legacy),
        )
        .unwrap();
        assert_eq!(saved["category"], "vegetation");
        assert_eq!(saved["nodes"], nodes);
        assert_eq!(saved["fingerprint"], "v2");
        let updated = group_record(&json!({"name":"Tree"}), &nodes, "v3", Some(&saved)).unwrap();
        assert_eq!(updated["category"], "vegetation");
        assert!(group_record(
            &json!({"name":"Tree", "category":"unknown"}),
            &nodes,
            "v3",
            None
        )
        .is_err());
    }
    #[test]
    fn scene_snapshot_strips_scripts_fences_dependencies_and_changes_fingerprint() {
        let project = tempfile::tempdir().unwrap();
        std::fs::write(project.path().join("project.godot"), "config_version=5").unwrap();
        let source="[gd_scene format=3]\n[ext_resource type=\"Script\" path=\"res://danger.gd\" id=\"1\"]\n[node name=\"Chest\" type=\"Node3D\"]\nscript = ExtResource(\"1\")\n";
        std::fs::write(project.path().join("chest.tscn"), source).unwrap();
        let mut a = Snapshot::default();
        a.add(project.path(), "chest.tscn").unwrap();
        assert!(!String::from_utf8(a.files["chest.tscn"].clone())
            .unwrap()
            .contains("ExtResource"));
        assert_eq!(a.files.len(), 1);
        assert_eq!(a.scripts, vec!["res://danger.gd"]);
        std::fs::write(
            project.path().join("chest.tscn"),
            source.replace("Chest", "Tree"),
        )
        .unwrap();
        let mut b = Snapshot::default();
        b.add(project.path(), "chest.tscn").unwrap();
        assert_ne!(a.fingerprint(), b.fingerprint());
        assert!(b.add(project.path(), "../outside.tres").is_err());
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(
            outside.path().join("outside.tres"),
            "[gd_resource type=\"Resource\" format=3]",
        )
        .unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(
                outside.path().join("outside.tres"),
                project.path().join("escape.tres"),
            )
            .unwrap();
            assert!(b.add(project.path(), "escape.tres").is_err());
        }
    }
    #[test]
    #[cfg(unix)]
    fn cache_does_not_follow_an_external_cadre_directory() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), root.path().join(".cadre")).unwrap();
        assert!(directory(root.path(), ".cadre/scene-assets").is_err());
        assert!(!outside.path().join("scene-assets").exists());
    }
    #[test]
    #[cfg(unix)]
    fn cache_publication_replaces_symlink_without_modifying_its_target() {
        let cache = tempfile::tempdir().unwrap();
        let outside = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(outside.path(), b"original").unwrap();
        let leaf = cache.path().join("preview.glb");
        std::os::unix::fs::symlink(outside.path(), &leaf).unwrap();
        write(&leaf, b"preview").unwrap();
        assert_eq!(std::fs::read(outside.path()).unwrap(), b"original");
        assert_eq!(std::fs::read(&leaf).unwrap(), b"preview");
        assert!(!std::fs::symlink_metadata(leaf)
            .unwrap()
            .file_type()
            .is_symlink());
    }
    #[tokio::test]
    #[ignore = "requires local Godot; run explicitly with CADRE_SCENE_GODOT_BIN"]
    async fn real_godot_extracts_geometry_materials_and_original_paths_without_scripts() {
        // Run when explicitly exercising the local Godot integration; CI does not ship Godot.
        let engine = std::env::var("CADRE_SCENE_GODOT_BIN")
            .expect("Set CADRE_SCENE_GODOT_BIN to run this explicit integration test");
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("project.godot"), "config_version=5\n").unwrap();
        let source="[gd_scene format=3]\n[ext_resource type=\"Script\" path=\"res://danger.gd\" id=\"1\"]\n[sub_resource type=\"StandardMaterial3D\" id=\"mat\"]\nalbedo_color = Color(0.1,0.6,0.2,1)\n[sub_resource type=\"BoxMesh\" id=\"box\"]\n[node name=\"World\" type=\"Node3D\"]\nscript = ExtResource(\"1\")\n[node name=\"KeyChest\" type=\"StaticBody3D\" parent=\".\"]\n[node name=\"Lid\" type=\"MeshInstance3D\" parent=\"KeyChest\"]\nmesh = SubResource(\"box\")\nmaterial_override = SubResource(\"mat\")\n";
        std::fs::write(root.path().join("scene.tscn"), source).unwrap();
        std::fs::write(root.path().join("danger.gd"),"extends Node3D\nfunc _init():\n\tFileAccess.open(\"res://executed.txt\",FileAccess.WRITE).store_string(\"bad\")\n").unwrap();
        let mut snapshot = Snapshot::default();
        snapshot.add(root.path(), "scene.tscn").unwrap();
        let job = tempfile::tempdir().unwrap();
        snapshot.save(job.path()).unwrap();
        write(&job.path().join("project.godot"), "config_version=5\n").unwrap();
        write(&job.path().join("scene-assets.gd"), HELPER).unwrap();
        write(
            &job.path().join("request.json"),
            serde_json::to_vec(
                &json!({"scene":"scene.tscn","output":job.path(),"nodes":["KeyChest"]}),
            )
            .unwrap(),
        )
        .unwrap();
        let output = tokio::process::Command::new(engine)
            .args(["--headless", "--path"])
            .arg(job.path())
            .args(["--script", "res://scene-assets.gd", "--"])
            .arg(job.path().join("request.json"))
            .output()
            .await
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(!job.path().join("executed.txt").exists());
        assert!(!root.path().join("executed.txt").exists());
        let manifest = read_json(&job.path().join("manifest.json")).unwrap();
        assert!(manifest["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n["path"] == "KeyChest/Lid"));
        let glb = std::fs::read(job.path().join("preview.glb")).unwrap();
        let n = u32::from_le_bytes(glb[12..16].try_into().unwrap()) as usize;
        let json: Value = serde_json::from_slice(&glb[20..20 + n]).unwrap();
        assert_eq!(json["meshes"].as_array().unwrap().len(), 1);
        assert!(json["nodes"].as_array().unwrap().iter().any(|n| n["name"]
            .as_str()
            .is_some_and(|n| n.starts_with("CadreNode_"))));
        assert!(
            json["materials"][0]["pbrMetallicRoughness"]["baseColorFactor"][1]
                .as_f64()
                .unwrap()
                - json["materials"][0]["pbrMetallicRoughness"]["baseColorFactor"][0]
                    .as_f64()
                    .unwrap()
                > 0.2
        );
    }
}
