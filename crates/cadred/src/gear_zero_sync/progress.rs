use super::*;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileProgress {
    pub completed_files: u64,
    pub total_files: u64,
    pub completed_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudProgress {
    #[serde(flatten)]
    pub files: FileProgress,
    pub stage: String,
    pub started_at: String,
    pub stage_started_at: String,
    pub updated_at: String,
}

pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl Router {
    pub(super) async fn cancel_sync_task(
        &self,
        root: &Path,
        dir: &Path,
        server: &str,
    ) -> Result<State> {
        // Ask the server BEFORE aborting the local watcher. Once queued,
        // cancellation is refused and the original task must keep running.
        let state = self.state(root, dir, server)?;
        if let Some(job) = &state.server_job {
            self.api(server, "DELETE", &format!("/imports/{job}"), None, true)
                .await
                .map_err(|error| {
                    if error.code == "import_committing" {
                        fail(
                            "FINALIZING",
                            "云端已开始处理，将继续查询结果；可以离开同步页。",
                        )
                    } else {
                        error
                    }
                })?;
        }
        {
            let mut tasks = self.0.tasks.lock().unwrap();
            if tasks
                .get(dir)
                .is_some_and(|(operation, _, _)| Some(operation) != state.operation.as_ref())
            {
                return self.state(root, dir, server);
            }
            if tasks
                .get(dir)
                .is_some_and(|(operation, _, _)| Some(operation) == state.operation.as_ref())
            {
                if let Some((_, task, _)) = tasks.remove(dir) {
                    task.abort();
                }
            }
        }
        let lock = self.lock(dir);
        let _guard = lock.lock().await;
        let current = self.state(root, dir, server)?;
        if current.operation != state.operation || current.server_job != state.server_job {
            return Ok(current);
        }
        // A resume may have acquired the project lock after the first abort.
        // We now own the lock, so no replacement worker can start its workflow.
        {
            let mut tasks = self.0.tasks.lock().unwrap();
            if tasks
                .get(dir)
                .is_some_and(|(operation, _, _)| Some(operation) == current.operation.as_ref())
            {
                if let Some((_, task, _)) = tasks.remove(dir) {
                    task.abort();
                }
            }
        }
        let mut state = current;
        if let Some(request) = state
            .source_request
            .as_mut()
            .filter(|r| r.elapsed_ms.is_none())
        {
            request.elapsed_ms = Some(now_ms().saturating_sub(request.started_at));
            request.error_code = Some("CANCELLED".into());
        }
        state.phase = "cancelled".into();
        state.server_job = None;
        state.server_status = None;
        state.error = None;
        state.connection_error = None;
        save(&dir.join("state.json"), &state)?;
        Ok(state)
    }

    pub(super) async fn check_import(&self, dir: &Path, state: &mut State) -> Result<Value> {
        let job = state
            .server_job
            .as_deref()
            .ok_or_else(|| fail("TASK_MISSING", "没有云端任务。"))?;
        let result = self
            .api(&state.server, "GET", &format!("/imports/{job}"), None, true)
            .await?;
        self.record_import(dir, state, result)
    }

    fn record_import(&self, dir: &Path, state: &mut State, result: Value) -> Result<Value> {
        let status = text(&result, "status")?;
        // Do not mark a playable upload ready when the service only saved source.
        if status == "ready" && state.action == "push" {
            let manifest: Value = load(&operation_dir(dir, state)?.join("manifest.json"))?;
            if manifest["mode"] == "playable"
                && result["versionId"].as_str().is_none_or(str::is_empty)
            {
                return Err(fail(
                    "PLAYABLE_RESPONSE",
                    "云端已处理源码，但没有返回可试玩版本。这是服务端异常，请检查 Gear Zero 服务后重试查询原任务。",
                ));
            }
        }
        state.last_checked_at = Some(now_ms());
        state.query_failures = 0;
        state.next_query_at = Some(now_ms() + 3000);
        state.connection_error = None;
        state.server_status = Some(status.into());
        state.progress = serde_json::from_value(result["progress"].clone()).ok();
        if status == "ready" {
            // A successful cloud version is independent of the local common base.
            let head = text(&result, "head")?;
            if state.action == "push" {
                if !matches!(head.len(), 40 | 64) || !head.bytes().all(|c| c.is_ascii_hexdigit()) {
                    return Err(fail(
                        "SOURCE_RESPONSE",
                        "云端源码提交标识无效，请重试查询原任务。",
                    ));
                }
                state.last_push = Some(
                    json!({"head":head,"versionId":result["versionId"],"jobId":state.server_job,"operationId":state.operation,"completedAt":now_ms()}),
                );
                if let Some(binding) = state.binding.as_mut() {
                    if result["versionId"].is_string() {
                        binding["versionId"] = result["versionId"].clone();
                    }
                }
            } else {
                let version = text(&result, "versionId")?;
                if let Some(binding) = state.binding.as_mut() {
                    binding["versionId"] = json!(version);
                }
                if state.local_apply_status.is_none() {
                    state.local_apply_status = Some("pending".into());
                    state.error = None;
                }
            }
            if let Some(binding) = state.binding.as_mut() {
                binding["head"] = json!(head);
            }
        } else if matches!(status, "failed" | "cancelled") {
            state.phase = "interrupted".into();
            state.error = Some(
                result["error"]
                    .as_str()
                    .unwrap_or("云端处理失败，请重新上传。")
                    .into(),
            );
        }
        save(&dir.join("state.json"), state)?;
        Ok(result)
    }

    pub(super) async fn poll_import(&self, dir: &Path, state: &mut State) -> Result<()> {
        if matches!(
            state.server_status.as_deref(),
            Some("ready" | "failed" | "cancelled")
        ) {
            return Ok(());
        }
        // Persist the deadline so page and host polls share one retry cadence,
        // including after the daemon restarts with no workflow in memory.
        let now = now_ms();
        if state
            .next_query_at
            .is_some_and(|next| now < next && next <= now.saturating_add(30_000))
        {
            return Ok(());
        }
        if let Err(error) = self.check_import(dir, state).await {
            let delay = [3, 6, 12, 30][state.query_failures.min(3)];
            state.query_failures = state.query_failures.saturating_add(1);
            state.next_query_at = Some(now_ms() + delay * 1000);
            state.connection_error = Some(error.message);
            save(&dir.join("state.json"), state)?;
        }
        Ok(())
    }

    pub(super) async fn finish_import(&self, dir: &Path, state: &mut State) -> Result<Value> {
        let mut failures = 0usize;
        loop {
            let response = match self.check_import(dir, state).await {
                Ok(result) if result["status"] == "uploading" => {
                    let op = operation_dir(dir, state)?;
                    let manifest = load(&op.join("manifest.json"))?;
                    workflow::require_playable_upload(state, &manifest, &op)?;
                    ignore::validate_upload(
                        &op.join("merged"),
                        &state.build,
                        &state.source_paths,
                        &manifest,
                        state.scope.as_ref(),
                    )?;
                    // Also reconciles a lost /complete reply. Never upload the
                    // bytes again just because the acknowledgement was lost.
                    let job = state.server_job.as_deref().unwrap();
                    self.api(
                        &state.server,
                        "POST",
                        &format!("/imports/{job}/complete"),
                        Some(json!({})),
                        true,
                    )
                    .await
                    .and_then(|result| self.record_import(dir, state, result))
                }
                other => other,
            };
            match response {
                Ok(result) => {
                    failures = 0;
                    match result["status"].as_str() {
                        Some("ready") => {
                            // /complete can itself return ready after a retry.
                            return Ok(result);
                        }
                        Some("failed" | "cancelled") => {
                            return Err(fail(
                                "IMPORT_FAILED",
                                state
                                    .error
                                    .as_deref()
                                    .unwrap_or("云端处理失败，请重新上传。"),
                            ))
                        }
                        _ => tokio::time::sleep(Duration::from_secs(3)).await,
                    }
                }
                Err(error) if state.action == "push" && error.code == "source_changed" => {
                    if let Some(job) = state.server_job.as_deref() {
                        self.api(
                            &state.server,
                            "DELETE",
                            &format!("/imports/{job}"),
                            None,
                            true,
                        )
                        .await?;
                    }
                    state.server_job = None;
                    state.server_status = Some("failed".into());
                    state.error = Some("云端有新修改，请先拉取更新再上传源码。".into());
                    save(&dir.join("state.json"), state)?;
                    return Err(fail("SOURCE_CHANGED", state.error.as_deref().unwrap()));
                }
                Err(error) if error.code == "NETWORK" => {
                    state.connection_error = Some(error.message);
                    save(&dir.join("state.json"), state)?;
                    let delay = [3, 6, 12, 30][failures.min(3)];
                    failures = failures.saturating_add(1);
                    tokio::time::sleep(Duration::from_secs(delay)).await;
                }
                Err(error) => return Err(error),
            }
        }
    }
}
