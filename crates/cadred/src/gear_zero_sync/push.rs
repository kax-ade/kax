//! Source-only pushes share the durable import transfer with legacy uploads.
use super::*;

impl Router {
    pub(super) async fn legacy_ancestor(
        &self,
        dir: &Path,
        state: &State,
    ) -> Result<Option<PathBuf>> {
        let Some(operation) = &state.legacy_operation else {
            return Ok(None);
        };
        if !operation.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok(None);
        }
        let op = dir.join(operation);
        if !op.join("prepared.json").is_file()
            || !op.join("local").is_dir()
            || !op.join("manifest.json").is_file()
        {
            return Ok(None);
        }
        let Ok(manifest) = load::<Value>(&op.join("manifest.json")) else {
            return Ok(None);
        };
        let Some(binding) = &state.binding else {
            return Ok(None);
        };
        let Some(head) = binding["head"].as_str() else {
            return Ok(None);
        };
        if !matches!(head.len(), 40 | 64) || !head.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok(None);
        }
        let game = text(binding, "gameId")?;
        let confirmed = self
            .api(
                &state.server,
                "GET",
                &format!("/games/{game}/source?commitId={head}"),
                None,
                true,
            )
            .await;
        let confirmed = match confirmed {
            Ok(value) => value,
            Err(error) if error.code == "SOURCE_UNAVAILABLE" => return Ok(None),
            Err(error) => return Err(error),
        };
        if confirmed["head"] != head {
            return Ok(None);
        }
        let Ok(files) = super::download::validate_snapshot(&confirmed) else {
            return Ok(None);
        };
        let Ok(frozen) =
            project::scan(&op.join("merged"), &state.build, false, &state.source_paths)
        else {
            return Ok(None);
        };
        let Some(expected) = manifest["files"].as_array() else {
            return Ok(None);
        };
        if files.len() != frozen.len()
            || files.iter().any(|f| {
                !frozen.contains(f)
                    || !expected.iter().any(|e| {
                        e["kind"] == "source" && e["path"] == f.path && e["sha256"] == f.sha256
                    })
            })
        {
            return Ok(None);
        }
        // The old operation's pre-upload tree is the common ancestor between
        // edits made during that upload and its confirmed merged cloud result.
        Ok(Some(op.join("local")))
    }

    pub(super) fn selected_project(&self, workspace: &Path, server: &str) -> String {
        let path = self.dir(workspace, server).join("selected-project.json");
        load::<String>(&path)
            .ok()
            .filter(|p| project::contained(workspace, p).is_ok())
            .unwrap_or_else(|| ".".into())
    }

    pub(super) async fn prepare_push(
        &self,
        root: &Path,
        dir: &Path,
        op: &Path,
        state: &mut State,
    ) -> Result<bool> {
        if state.server_job.is_none()
            && state.last_push.as_ref().is_some_and(|p| {
                state.operation.is_some()
                    && p["operationId"] == json!(state.operation)
                    && p["head"].as_str() != state.head.as_deref()
            })
        {
            return Err(fail(
                "BASE_PENDING",
                "推送已确认，请先同步云端修改以恢复共同基线。",
            ));
        }
        // A retry must query the same operation with the exact same manifest.
        if op.join("manifest.json").exists() {
            let manifest: Value = load(&op.join("manifest.json"))?;
            if manifest["mode"] != "source" {
                return Err(fail("MANIFEST", "纯源码推送不能恢复打包任务。"));
            }
            state.build = serde_json::from_value(manifest["build"].clone())
                .map_err(|_| fail("MANIFEST", "推送快照元数据损坏。"))?;
            if op.join("source-paths.json").is_file() {
                state.source_paths = load(&op.join("source-paths.json"))?;
            }
            return Ok(true);
        }
        if let Some(build) = load::<project::Build>(&root.join(project::CONFIG))
            .ok()
            .filter(|b| project::check_build(b).is_ok())
        {
            state.build = build;
        }
        if let Some(binding) = &state.binding {
            let game = text(binding, "gameId")?;
            let cloud = self
                .api(&state.server, "GET", &format!("/games/{game}"), None, true)
                .await?;
            state.cloud_head = cloud["head"].as_str().map(str::to_owned);
            save(&dir.join("state.json"), state)?;
            if state.cloud_head != state.head {
                return Err(fail("source_changed", "云端有新修改，请先同步。"));
            }
            if cloud["busy"] == true {
                return Err(fail("game_busy", "云端任务进行中，请稍后重试。"));
            }
        }
        let base = dir.join(state.base_snapshot.as_deref().unwrap_or("base"));
        if state.head.is_some() && !base.is_dir() {
            return Err(fail("BASE_MISSING", "共同版本缺失，请先同步并处理冲突。"));
        }
        let merged = op.join("merged");
        if merged.exists() {
            std::fs::remove_dir_all(&merged).map_err(project::io)?;
        }
        let files = project::scan(root, &state.build, false, &state.source_paths)?;
        if files.is_empty() {
            return Err(fail("SOURCE_EMPTY", "项目没有可推送的源码文件。"));
        }
        project::copy_snapshot(root, &merged, &files)?;
        if state.head.is_some()
            && files == project::scan(&base, &state.build, false, &state.source_paths)?
        {
            state.phase = "ready".into();
            state.log.push("代码已同步，无需操作。".into());
            save(&dir.join("state.json"), state)?;
            return Ok(false);
        }
        let files: Vec<Value> = files.iter().map(|f| json!({"kind":"source","path":f.path,"sha256":f.sha256,"size":f.size,"mode":f.mode})).collect();
        save(&op.join("source-paths.json"), &state.source_paths)?;
        save(
            &op.join("manifest.json"),
            &json!({"mode":"source","operationId":state.operation,"expectedHead":state.head,"build":state.build,"presentation":state.presentation,"files":files}),
        )?;
        Ok(true)
    }
}

fn valid_head(value: &Value) -> Option<&str> {
    value["head"]
        .as_str()
        .filter(|head| matches!(head.len(), 40 | 64) && head.bytes().all(|b| b.is_ascii_hexdigit()))
}

pub(super) fn confirmed_receipt(state: &State) -> Option<&Value> {
    state.last_push.as_ref().filter(|receipt| {
        state.server_job.is_some()
            && state.operation.is_some()
            && receipt["jobId"] == json!(state.server_job)
            && receipt["operationId"] == json!(state.operation)
            && valid_head(receipt).is_some()
    })
}

pub(super) fn record_push(dir: &Path, state: &mut State, result: &Value) -> Result<String> {
    let head = valid_head(result)
        .ok_or_else(|| fail("SOURCE_RESPONSE", "云端提交标识无效，请重试查询原任务。"))?
        .to_owned();
    // Persist the remote receipt BEFORE any local bookkeeping can fail.
    if state.last_push.as_ref().is_none_or(|p| {
        p["jobId"] != json!(state.server_job) || p["operationId"] != json!(state.operation)
    }) {
        state.last_push = Some(
            json!({"head":head,"jobId":state.server_job,"operationId":state.operation,"completedAt":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs()}),
        );
    }
    if let Some(binding) = state.binding.as_mut() {
        binding["head"] = json!(head);
    }
    save(&dir.join("state.json"), state)?;
    Ok(head)
}

pub(super) fn finish_push(dir: &Path, op: &Path, state: &mut State, result: &Value) -> Result<()> {
    let head = record_push(dir, state, result)?;
    // The remote result is definitive. Local bookkeeping errors may require a
    // conservative pull, but must not trap the confirmed job in the queue.
    state.server_job = None;
    save(&dir.join("state.json"), state)?;
    let snapshot = op.join("merged");
    let manifest: Value = load(&op.join("manifest.json"))?;
    let files = project::scan(&snapshot, &state.build, false, &state.source_paths)?;
    let expected = manifest["files"]
        .as_array()
        .ok_or_else(|| fail("MANIFEST", "推送快照清单损坏。"))?;
    if files.len() != expected.len()
        || files.iter().any(|f| {
            !expected
                .iter()
                .any(|e| e["path"] == f.path && e["sha256"] == f.sha256 && e["mode"] == f.mode)
        })
    {
        return Err(fail(
            "SNAPSHOT_CHANGED",
            "推送已确认，但本地快照损坏，请先恢复同步基线。",
        ));
    }
    state.base_snapshot = Some(super::workflow::replace_base(
        dir,
        &snapshot,
        &state.build,
        &state.source_paths,
    )?);
    state.head = Some(head.clone());
    state.cloud_head = Some(head);
    state.server_job = None;
    state.phase = "ready".into();
    state.error = None;
    state.log.push("推送成功。".into());
    save(&dir.join("state.json"), state)
}
