//! Built-in kernel services mounted on the [`crate::bus::ServiceBus`].
//!
//! - `cadre.fs` (`read`, `write`, `stat`, `list`): strictly confined inside the call's authorized
//!   workspace root after canonicalization (refusing `..` traversal and symlink escapes).
//! - `cadre.kv` (`get`, `set`, `delete`, `list`): per-plugin isolated key-value store persisted
//!   atomically under `<state_dir>/plugin-kv/<plugin_id>.json`.
//! - `cadre.tools` (`list`): exposes the dynamic tool registry backed by [`crate::scope::PluginScope`].

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::bus::{BusCall, BusError, BusResponse, ServiceHandler};
use crate::scope::PluginScope;

/// Maximum bytes `cadre.fs` `read` or `write` admits in one call (matches IPC blob ceiling).
pub const KERNEL_FS_MAX_BYTES: usize = 20 * 1024 * 1024;

/// Built-in workspace-fenced filesystem service (`cadre.fs`).
#[derive(Clone, Debug, Default)]
pub struct KernelFsService;

#[async_trait]
impl ServiceHandler for KernelFsService {
    async fn handle(&self, call: BusCall) -> Result<BusResponse, BusError> {
        if call.workspace.trim().is_empty() {
            return Err(BusError::new(
                "MISSING_WORKSPACE",
                "cadre.fs requires an authorized workspace root",
            ));
        }
        let root = std::fs::canonicalize(&call.workspace).map_err(|err| {
            BusError::new("INVALID_WORKSPACE", format!("workspace unavailable: {err}"))
        })?;
        match call.method.as_str() {
            "read" => {
                let rel = require_string(&call.params, "path")?;
                let target = resolve_existing_inside(&root, rel)?;
                let meta = std::fs::metadata(&target)
                    .map_err(|err| BusError::new("IO_ERROR", format!("stat failed: {err}")))?;
                if meta.len() as usize > KERNEL_FS_MAX_BYTES {
                    return Err(BusError::new(
                        "FILE_TOO_LARGE",
                        format!("file exceeds {KERNEL_FS_MAX_BYTES} byte limit"),
                    ));
                }
                let bytes = std::fs::read(&target)
                    .map_err(|err| BusError::new("IO_ERROR", format!("read failed: {err}")))?;
                Ok(BusResponse::with_blob(
                    json!({ "bytes": bytes.len() }),
                    bytes,
                ))
            }
            "write" => {
                if !call.can_write {
                    return Err(BusError::forbidden("cadre.fs write requires write access"));
                }
                if call.blob.len() > KERNEL_FS_MAX_BYTES {
                    return Err(BusError::new(
                        "FILE_TOO_LARGE",
                        format!("payload exceeds {KERNEL_FS_MAX_BYTES} byte limit"),
                    ));
                }
                let rel = require_string(&call.params, "path")?;
                let target = prepare_writable_inside(&root, rel)?;
                write_no_symlink(&target, &call.blob)?;
                Ok(BusResponse::json(json!({ "written": call.blob.len() })))
            }
            "stat" => {
                let rel = require_string(&call.params, "path")?;
                let target = resolve_existing_inside(&root, rel)?;
                let meta = std::fs::metadata(&target)
                    .map_err(|err| BusError::new("IO_ERROR", format!("stat failed: {err}")))?;
                Ok(BusResponse::json(json!({
                    "isFile": meta.is_file(),
                    "isDir": meta.is_dir(),
                    "len": meta.len(),
                })))
            }
            "list" => {
                let rel = call
                    .params
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or(".");
                let target = if rel == "." || rel.is_empty() {
                    root.clone()
                } else {
                    resolve_existing_inside(&root, rel)?
                };
                let mut entries = Vec::new();
                let rd = std::fs::read_dir(&target)
                    .map_err(|err| BusError::new("IO_ERROR", format!("readdir failed: {err}")))?;
                for entry in rd.flatten() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
                    entries.push(json!({ "name": name, "isDir": is_dir }));
                }
                Ok(BusResponse::json(json!({ "entries": entries })))
            }
            other => Err(BusError::new(
                "UNKNOWN_METHOD",
                format!("cadre.fs has no method `{other}`"),
            )),
        }
    }
}

fn validate_relative_path(rel: &str) -> Result<PathBuf, BusError> {
    let path = Path::new(rel);
    if path.is_absolute() {
        return Err(BusError::forbidden(
            "cadre.fs paths must be relative to the workspace root",
        ));
    }
    let mut clean = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Normal(seg) => clean.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(BusError::forbidden(
                    "cadre.fs path traversal outside workspace root is forbidden",
                ));
            }
        }
    }
    Ok(clean)
}

fn resolve_existing_inside(root: &Path, rel: &str) -> Result<PathBuf, BusError> {
    let clean = validate_relative_path(rel)?;
    let joined = root.join(clean);
    let canon = std::fs::canonicalize(&joined)
        .map_err(|err| BusError::new("NOT_FOUND", format!("path unavailable: {err}")))?;
    if !canon.starts_with(root) {
        return Err(BusError::forbidden("path resolves outside workspace root"));
    }
    Ok(canon)
}

fn prepare_writable_inside(root: &Path, rel: &str) -> Result<PathBuf, BusError> {
    let clean = validate_relative_path(rel)?;
    let parts: Vec<std::ffi::OsString> = clean
        .components()
        .filter_map(|c| match c {
            Component::Normal(seg) => Some(seg.to_os_string()),
            _ => None,
        })
        .collect();
    if parts.is_empty() {
        return Err(BusError::new("INVALID_PARAMS", "path must not be empty"));
    }
    let (file_name, parent_parts) = parts.split_last().expect("non-empty");

    // Walk and create parent segments one by one, checking `symlink_metadata` BEFORE stepping into
    // or creating anything so a symlink in any existing ancestor is refused before traversal.
    let mut cur = root.to_path_buf();
    for seg in parent_parts {
        cur.push(seg);
        match std::fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(BusError::forbidden(
                        "cadre.fs refuses writing through symlinked directories",
                    ));
                }
                if !meta.is_dir() {
                    return Err(BusError::new(
                        "IO_ERROR",
                        "parent path component is not a directory",
                    ));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(&cur)
                    .map_err(|err| BusError::new("IO_ERROR", format!("mkdir failed: {err}")))?;
            }
            Err(err) => {
                return Err(BusError::new("IO_ERROR", format!("stat failed: {err}")));
            }
        }
        let canon = std::fs::canonicalize(&cur)
            .map_err(|err| BusError::new("IO_ERROR", format!("canonicalize failed: {err}")))?;
        if !canon.starts_with(root) {
            return Err(BusError::forbidden(
                "target directory escapes workspace root",
            ));
        }
    }

    let target = cur.join(file_name);
    if let Ok(meta) = std::fs::symlink_metadata(&target) {
        if meta.file_type().is_symlink() {
            return Err(BusError::forbidden(
                "cadre.fs refuses overwriting symlink targets",
            ));
        }
        let canon = std::fs::canonicalize(&target)
            .map_err(|err| BusError::new("IO_ERROR", format!("canonicalize failed: {err}")))?;
        if !canon.starts_with(root) {
            return Err(BusError::forbidden("path resolves outside workspace root"));
        }
    }
    Ok(target)
}

fn write_no_symlink(target: &Path, bytes: &[u8]) -> Result<(), BusError> {
    use std::io::Write as _;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = opts
        .open(target)
        .map_err(|err| BusError::new("IO_ERROR", format!("open for write failed: {err}")))?;
    file.write_all(bytes)
        .map_err(|err| BusError::new("IO_ERROR", format!("write failed: {err}")))?;
    Ok(())
}

/// Built-in per-plugin isolated KV store (`cadre.kv`).
#[derive(Clone)]
pub struct KernelKvService {
    dir: PathBuf,
    lock: Arc<Mutex<()>>,
}

impl KernelKvService {
    #[must_use]
    pub fn new(state_dir: &Path) -> Self {
        Self {
            dir: state_dir.join("plugin-kv"),
            lock: Arc::new(Mutex::new(())),
        }
    }

    fn store_path(&self, plugin_id: &str) -> Result<PathBuf, BusError> {
        if plugin_id.is_empty()
            || !plugin_id
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '.')
            || plugin_id.contains("..")
        {
            return Err(BusError::forbidden("invalid plugin id for cadre.kv"));
        }
        Ok(self.dir.join(format!("{plugin_id}.json")))
    }

    fn load_map(&self, path: &Path) -> BTreeMap<String, Value> {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    fn save_map(&self, path: &Path, map: &BTreeMap<String, Value>) -> Result<(), BusError> {
        std::fs::create_dir_all(&self.dir)
            .map_err(|err| BusError::new("IO_ERROR", format!("mkdir kv dir failed: {err}")))?;
        let bytes = serde_json::to_vec_pretty(map)
            .map_err(|err| BusError::new("IO_ERROR", format!("serialize kv failed: {err}")))?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, bytes)
            .map_err(|err| BusError::new("IO_ERROR", format!("write kv failed: {err}")))?;
        std::fs::rename(&tmp, path)
            .map_err(|err| BusError::new("IO_ERROR", format!("commit kv failed: {err}")))?;
        Ok(())
    }
}

#[async_trait]
impl ServiceHandler for KernelKvService {
    async fn handle(&self, call: BusCall) -> Result<BusResponse, BusError> {
        let owner = call.caller_plugin.as_deref().unwrap_or("cadre.kernel");
        let path = self.store_path(owner)?;
        let _guard = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match call.method.as_str() {
            "get" => {
                let key = require_string(&call.params, "key")?;
                let map = self.load_map(&path);
                match map.get(key) {
                    Some(v) => Ok(BusResponse::json(json!({ "found": true, "value": v }))),
                    None => Ok(BusResponse::json(json!({ "found": false }))),
                }
            }
            "set" => {
                let key = require_string(&call.params, "key")?;
                let value = call.params.get("value").cloned().unwrap_or(Value::Null);
                let mut map = self.load_map(&path);
                map.insert(key.to_owned(), value);
                self.save_map(&path, &map)?;
                Ok(BusResponse::json(json!({ "ok": true })))
            }
            "delete" => {
                let key = require_string(&call.params, "key")?;
                let mut map = self.load_map(&path);
                let removed = map.remove(key).is_some();
                self.save_map(&path, &map)?;
                Ok(BusResponse::json(json!({ "removed": removed })))
            }
            "list" => {
                let map = self.load_map(&path);
                let keys: Vec<String> = map.keys().cloned().collect();
                Ok(BusResponse::json(json!({ "keys": keys })))
            }
            other => Err(BusError::new(
                "UNKNOWN_METHOD",
                format!("cadre.kv has no method `{other}`"),
            )),
        }
    }
}

/// One dynamically registered plugin agent tool managed by [`KernelToolsService`].
#[derive(Clone, Debug, PartialEq)]
pub struct DynamicToolEntry {
    pub plugin_id: String,
    pub name: String,
    pub method: String,
    pub description: String,
    pub input_schema: Value,
}

/// Built-in dynamic tool registry (`cadre.tools`) backed by [`PluginScope`] LIFO cleanup.
#[derive(Clone, Default)]
pub struct KernelToolsService {
    tools: Arc<Mutex<BTreeMap<String, DynamicToolEntry>>>,
}

impl KernelToolsService {
    /// Register a tool bound to `scope`: automatically removed when `scope.dispose()` runs.
    pub fn register_scoped(&self, scope: &PluginScope, entry: DynamicToolEntry) {
        let key = format!("{}:{}", entry.plugin_id, entry.name);
        self.tools
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(key.clone(), entry);
        let tools = Arc::clone(&self.tools);
        scope.on_dispose(move || {
            tools
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&key);
        });
    }

    #[must_use]
    pub fn snapshot(&self) -> Vec<DynamicToolEntry> {
        self.tools
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .cloned()
            .collect()
    }
}

#[async_trait]
impl ServiceHandler for KernelToolsService {
    async fn handle(&self, call: BusCall) -> Result<BusResponse, BusError> {
        match call.method.as_str() {
            "list" => {
                let list: Vec<Value> = self
                    .snapshot()
                    .into_iter()
                    .map(|t| {
                        json!({
                            "pluginId": t.plugin_id,
                            "name": t.name,
                            "method": t.method,
                            "description": t.description,
                            "inputSchema": t.input_schema,
                        })
                    })
                    .collect();
                Ok(BusResponse::json(json!({ "tools": list })))
            }
            other => Err(BusError::new(
                "UNKNOWN_METHOD",
                format!("cadre.tools has no method `{other}`"),
            )),
        }
    }
}

fn require_string<'a>(params: &'a Value, field: &str) -> Result<&'a str, BusError> {
    params
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| BusError::new("INVALID_PARAMS", format!("missing string field `{field}`")))
}
