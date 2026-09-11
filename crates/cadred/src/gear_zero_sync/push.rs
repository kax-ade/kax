//! Source pushes freeze local files and reuse imports, without builds or local writeback.
use super::*;
use workflow::phase;

impl Router {
    pub(super) async fn push_source(
        &self,
        root: &Path,
        dir: &Path,
        state: &mut State,
    ) -> Result<()> {
        let op = operation_dir(dir, state)?;
        let manifest_path = op.join("manifest.json");
        if manifest_path.exists() {
            let manifest: Value = load(&manifest_path)?;
            if manifest["mode"] != "source" {
                return Err(fail("MANIFEST", "不能将旧试玩任务改为源码上传。"));
            }
            return self
                .transfer_manifest(root, dir, state, &op, manifest)
                .await;
        }
        ignore::require_upload(root)?;
        if state.scope.is_none() {
            state.build = load::<project::Build>(&root.join(project::CONFIG))
                .ok()
                .filter(|b| project::check_build(b).is_ok())
                .unwrap_or_else(|| State::new(root, state.server.clone()).build);
        }
        if let Some(binding) = &state.binding {
            let game = text(binding, "gameId")?;
            let cloud = self
                .api(&state.server, "GET", &format!("/games/{game}"), None, true)
                .await?;
            if cloud["head"].as_str() != state.head.as_deref() {
                return Err(fail(
                    "SOURCE_CHANGED",
                    "云端有新修改，请先拉取更新再上传源码。",
                ));
            }
            if cloud["busy"] == true {
                return Err(fail("GAME_BUSY", "云端任务进行中，请稍后重试。"));
            }
        }
        if !self.prepare_scope(root, dir, state).await? {
            phase(dir, state, "scope", "请确认本轮源码同步范围")?;
            return Ok(());
        }
        if state.scope.as_ref().is_some_and(|s| s.head != state.head) {
            return Err(fail(
                "SOURCE_CHANGED",
                "云端有新修改，请取消本轮并先拉取更新。",
            ));
        }
        let rules = state
            .scope
            .as_ref()
            .map(|s| s.rules.clone())
            .unwrap_or_default();
        rules.require_upload()?;
        let local_rules = state
            .scope
            .as_ref()
            .map(|s| s.local.clone())
            .unwrap_or_default();
        let base = dir.join(state.base_snapshot.as_deref().unwrap_or("base"));
        if state.head.is_some() && !base.is_dir() {
            return Err(fail(
                "BASE_MISSING",
                "共同版本缺失，请先恢复原同步记录或下载到新目录。",
            ));
        }
        phase(dir, state, "snapshot", "准备源码快照")?;
        let merged = op.join("merged");
        if merged.exists() {
            std::fs::remove_dir_all(&merged).map_err(project::io)?;
        }
        let files = project::scan_scoped(root, &state.build, false, &state.source_paths, &rules)?;
        project::copy_snapshot(root, &merged, &files)?;
        if ignore::Rules::read_fixed(root, &state.build, &state.source_paths, &local_rules)?
            != local_rules
        {
            return Err(fail(
                "IGNORE_CHANGED",
                "复制期间排除规则已变化，请取消并重新检查。",
            ));
        }
        rules.write(&merged)?;
        let files =
            project::scan_scoped(&merged, &state.build, false, &state.source_paths, &rules)?;
        if files.is_empty() {
            return Err(fail("SOURCE_EMPTY", "项目没有可上传的源码文件。"));
        }
        if state.head.is_some()
            && files
                == project::scan_scoped(&base, &state.build, false, &state.source_paths, &rules)?
            && state
                .scope
                .as_ref()
                .is_none_or(|s| s.excluded_paths.is_empty())
        {
            phase(dir, state, "ready", "源码没有变化，无需上传")?;
            return Ok(());
        }
        let files: Vec<Value> = files.iter().map(|f| json!({"kind":"source","path":f.path,"sha256":f.sha256,"size":f.size,"mode":f.mode})).collect();
        let mut manifest = json!({"mode":"source","operationId":state.operation,"expectedHead":state.head,"build":state.build,"presentation":state.presentation,"files":files});
        if let Some(scope) = &state.scope {
            manifest["sourceIgnore"] = scope.manifest();
        }
        save(&manifest_path, &manifest)?;
        self.transfer_manifest(root, dir, state, &op, manifest)
            .await
    }

    pub(super) fn finish_push(&self, dir: &Path, state: &mut State) -> Result<()> {
        let receipt = state
            .last_push
            .as_ref()
            .filter(|r| {
                r["jobId"] == json!(state.server_job) && r["operationId"] == json!(state.operation)
            })
            .ok_or_else(|| fail("SOURCE_RECEIPT", "请先查询并确认原源码上传任务。"))?;
        let head = text(receipt, "head")?.to_owned();
        let op = operation_dir(dir, state)?;
        let manifest: Value = load(&op.join("manifest.json"))?;
        let rules = state
            .scope
            .as_ref()
            .map(|s| s.rules.clone())
            .unwrap_or_default();
        let snapshot = op.join("merged");
        let files =
            project::scan_scoped(&snapshot, &state.build, false, &state.source_paths, &rules)?;
        let expected = manifest["files"]
            .as_array()
            .ok_or_else(|| fail("MANIFEST", "源码清单损坏。"))?;
        if manifest["mode"] != "source"
            || files.len() != expected.len()
            || files.iter().any(|f| {
                !expected.iter().any(|e| {
                    e["path"] == f.path
                        && e["sha256"] == f.sha256
                        && e["mode"] == f.mode
                        && e["size"] == f.size
                })
            })
        {
            return Err(fail(
                "SNAPSHOT_CHANGED",
                "云端已保存源码，但本地快照损坏，请恢复原快照再重试。",
            ));
        }
        state.base_snapshot = Some(workflow::replace_base(
            dir,
            &snapshot,
            &state.build,
            &state.source_paths,
            &rules,
        )?);
        state.head = Some(head.clone());
        state.cloud_head = Some(head);
        state.source_paths = files.into_iter().map(|f| f.path).collect();
        state.server_job = None;
        state.local_apply_status = None;
        state.error = None;
        phase(dir, state, "ready", "源码上传成功")
    }
}
