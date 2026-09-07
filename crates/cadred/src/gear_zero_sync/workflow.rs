use super::*;
use project::{io, Build};
use std::time::Duration;

fn phase(dir: &Path, state: &mut State, name: &str, message: &str) -> Result<()> {
    state.phase = name.into();
    state.log.push(message.into());
    if state.log.len() > 100 {
        state.log.drain(..state.log.len() - 100);
    }
    save(&dir.join("state.json"), state)
}
async fn command(
    root: &Path,
    exe: &Path,
    args: &[&str],
    dir: &Path,
    state: &mut State,
) -> Result<()> {
    use std::io::{Read, Seek, SeekFrom};
    let home = root.join(".gear-zero/build-home");
    std::fs::create_dir_all(&home).map_err(io)?;
    let log_path = root.join(".gear-zero/build.log");
    let mut log = std::fs::File::create(&log_path).map_err(io)?;
    let mut cmd = tokio::process::Command::new(exe);
    cmd.current_dir(root)
        .args(args)
        .kill_on_drop(true)
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("HOME", &home)
        .env("CI", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(std::process::Stdio::null())
        .stdout(log.try_clone().map_err(io)?)
        .stderr(log.try_clone().map_err(io)?);
    // Godot's templates are installed under the user's standard data directory.
    if state.build.kind == "godot" {
        if let Some(home) = std::env::var_os("HOME") {
            cmd.env("HOME", home);
        }
    }
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child =
        crate::godot_play::runtime::OwnedChild::new(cmd.spawn().map_err(io)?).map_err(io)?;
    let result = tokio::time::timeout(Duration::from_secs(300), child.wait())
        .await
        .map_err(|_| fail("BUILD_TIMEOUT", "构建超时；请检查导出配置或依赖。"))?
        .map_err(io)?;
    log = std::fs::File::open(log_path).map_err(io)?;
    let length = log.metadata().map_err(io)?.len();
    log.seek(SeekFrom::Start(length.saturating_sub(32000)))
        .map_err(io)?;
    let mut bytes = Vec::new();
    log.take(32000).read_to_end(&mut bytes).map_err(io)?;
    if !bytes.is_empty() {
        state.log.push(String::from_utf8_lossy(&bytes).into_owned());
    }
    save(&dir.join("state.json"), state)?;
    if !result.success() {
        return Err(fail("BUILD_FAILED", "构建失败，详见日志；尚未上传新版本。"));
    }
    Ok(())
}
async fn build(root: &Path, dir: &Path, state: &mut State, godot: Option<&str>) -> Result<PathBuf> {
    phase(dir, state, "building", "正在构建固定源码快照")?;
    match state.build.kind.as_str() {
        "static" => {}
        "godot" => {
            let config = std::fs::read_to_string(root.join("project.godot")).map_err(io)?;
            if !config.contains("run/main_scene=") || !config.contains("gl_compatibility") {
                return Err(fail(
                    "GODOT_WEB_CONFIG",
                    "Gear Zero 的 Godot 项目需要主场景及 Compatibility 渲染器。请在原项目配置后重试。",
                ));
            }
            for line in config
                .lines()
                .map(str::trim)
                .filter(|l| l.starts_with("renderer/rendering_method"))
            {
                if !line
                    .split_once('=')
                    .is_some_and(|(_, v)| v.trim() == "\"gl_compatibility\"")
                {
                    return Err(fail(
                        "GODOT_WEB_CONFIG",
                        "所有 Godot rendering_method 配置必须使用 gl_compatibility。",
                    ));
                }
            }
            let presets = std::fs::read_to_string(root.join("export_presets.cfg"))
                .map_err(|_| fail("WEB_PRESET", "请创建名称为 Web 的 Godot Web 导出预设。"))?;
            if !presets.contains("name=\"Web\"") || !presets.contains("platform=\"Web\"") {
                return Err(fail(
                    "WEB_PRESET",
                    "请创建名称为 Web 的 Godot Web 导出预设。",
                ));
            }
            let (engine, version) = crate::godot_play::projects::engine(godot).await?;
            state.log.push(format!(
                "Godot {version}；云端兼容基线为 4.7.1，请使用匹配的 Web templates。"
            ));
            let output = root.join(&state.build.output_dir);
            if state.build.output_dir == "." {
                return Err(fail("OUTPUT_DIR", "Godot 导出目录必须与源码根目录分开。"));
            }
            std::fs::create_dir_all(&output).map_err(io)?;
            command(
                root,
                &engine,
                &["--headless", "--path", ".", "--import"],
                dir,
                state,
            )
            .await?;
            let target = output.join("index.html");
            command(
                root,
                &engine,
                &[
                    "--headless",
                    "--path",
                    ".",
                    "--export-release",
                    "Web",
                    target
                        .to_str()
                        .ok_or_else(|| fail("PATH_ENCODING", "项目路径需要 UTF-8。"))?,
                ],
                dir,
                state,
            )
            .await?;
        }
        "npm" | "pnpm" => {
            if state.build.output_dir == "." {
                return Err(fail("OUTPUT_DIR", "构建产物不能与源码根目录相同。"));
            }
            let config: Value =
                serde_json::from_slice(&std::fs::read(root.join("package.json")).map_err(io)?)
                    .map_err(|_| fail("PACKAGE_JSON", "package.json 无效。"))?;
            if !config["scripts"]["build"].is_string() {
                return Err(fail("BUILD_SCRIPT", "package.json 需要 build script。"));
            }
            let pnpm = state.build.kind == "pnpm";
            if !root
                .join(if pnpm {
                    "pnpm-lock.yaml"
                } else {
                    "package-lock.json"
                })
                .is_file()
            {
                return Err(fail("LOCKFILE", "先生成并保留包管理器锁文件，再上传。"));
            }
            let exe = if pnpm { "pnpm" } else { "npm" };
            command(
                root,
                Path::new(exe),
                if pnpm {
                    &["install", "--frozen-lockfile"]
                } else {
                    &["ci"]
                },
                dir,
                state,
            )
            .await?;
            command(root, Path::new(exe), &["run", "build"], dir, state).await?;
        }
        _ => return Err(fail("BUILD_KIND", "无效构建类型。")),
    }
    let output = project::contained(root, &state.build.output_dir)?;
    if !output.join("index.html").is_file() {
        return Err(fail("PLAYABLE_MISSING", "构建产物中没有 index.html。"));
    }
    Ok(output)
}

#[cfg(test)]
mod packaging_smoke {
    use super::*;

    #[tokio::test]
    #[ignore = "Requires the official macOS Godot editor and installed Web templates"]
    async fn official_godot_exports_wasm_and_pck() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("snapshot");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("project.godot"), "config_version=5\n[application]\nconfig/name=\"Sync smoke\"\nrun/main_scene=\"res://main.tscn\"\n[rendering]\nrenderer/rendering_method=\"gl_compatibility\"\n").unwrap();
        std::fs::write(
            root.join("main.tscn"),
            "[gd_scene format=3]\n[node name=\"Game\" type=\"Node2D\"]\n",
        )
        .unwrap();
        std::fs::write(root.join("export_presets.cfg"), "[preset.0]\nname=\"Web\"\nplatform=\"Web\"\nexport_filter=\"all_resources\"\n[preset.0.options]\nvariant/thread_support=false\n").unwrap();
        let mut state = State::new(&root, "https://zero-staging.alayalab.ai".into());
        state.build = Build {
            kind: "godot".into(),
            output_dir: "dist".into(),
        };
        let output = build(
            &root,
            dir.path(),
            &mut state,
            Some("/Applications/Godot.app/Contents/MacOS/Godot"),
        )
        .await
        .unwrap_or_else(|e| panic!("{e:?}\n{:?}", state.log));
        let files = project::scan(&output, &state.build, true).unwrap();
        for extension in ["html", "wasm", "pck"] {
            assert!(
                files
                    .iter()
                    .any(|f| f.path.ends_with(&format!(".{extension}"))),
                "missing {extension}"
            );
        }
    }

    #[tokio::test]
    #[ignore = "Runs the locally installed npm package manager"]
    async fn npm_builds_a_locked_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("snapshot");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("package.json"),
            r#"{"name":"sync-smoke","version":"1.0.0","scripts":{"build":"node build.cjs"}}"#,
        )
        .unwrap();
        std::fs::write(root.join("package-lock.json"),r#"{"name":"sync-smoke","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"sync-smoke","version":"1.0.0"}}}"#).unwrap();
        std::fs::write(root.join("build.cjs"),"const fs=require('fs');fs.mkdirSync('dist');fs.writeFileSync('dist/index.html','<h1>game</h1>');").unwrap();
        let mut state = State::new(&root, "https://zero-staging.alayalab.ai".into());
        state.build = Build {
            kind: "npm".into(),
            output_dir: "dist".into(),
        };
        let output = build(&root, dir.path(), &mut state, None)
            .await
            .unwrap_or_else(|e| panic!("{e:?}\n{:?}", state.log));
        assert_eq!(
            std::fs::read_to_string(output.join("index.html")).unwrap(),
            "<h1>game</h1>"
        );
    }
}
fn replace_base(dir: &Path, source: &Path, build: &Build) -> Result<String> {
    let name = format!("base-{}", uuid::Uuid::new_v4());
    let temp = dir.join(&name);
    project::copy_snapshot(source, &temp, &project::scan(source, build, false)?)?;
    Ok(name)
}

pub(super) fn writeback_upload(
    root: &Path,
    dir: &Path,
    op: &Path,
    state: &mut State,
    head: &str,
) -> Result<()> {
    let merged = op.join("merged");
    let applied = project::apply(root, &op.join("local"), &merged, op, &state.build);
    state.server_job = None;
    if let Err(error) = applied {
        // These cloud changes have not reached the user's tree. Retain the old
        // common base so the next merge cannot mistake them for local reverts.
        phase(
            dir,
            state,
            "ready",
            &format!(
                "上传已完成；本地新修改保留，下次同步将继续合并云端修改：{}",
                error.message
            ),
        )
    } else {
        state.base_snapshot = Some(replace_base(dir, &merged, &state.build)?);
        state.head = Some(head.into());
        phase(
            dir,
            state,
            "ready",
            "源码与试玩已上传。进入私有房间继续开发，或另点发布。",
        )
    }
}

impl Router {
    pub(super) async fn workflow(
        &self,
        root: &Path,
        dir: &Path,
        state: &mut State,
        resume: bool,
    ) -> Result<()> {
        let op = operation_dir(dir, state)?;
        std::fs::create_dir_all(&op).map_err(io)?;
        if op.join("apply.json").exists() {
            return Err(fail(
                "RECOVERY_REQUIRED",
                "上次写回中断，请先恢复本地文件。",
            ));
        }
        let local = op.join("local");
        let cloud = op.join("cloud");
        let merged = op.join("merged");
        let server = state.server.clone();
        if !resume || !op.join("prepared.json").exists() {
            // An interrupted download is not a complete merge input. Restart
            // preparation using only disposable operation-owned directories.
            for path in [&local, &cloud, &merged] {
                if path.exists() {
                    std::fs::remove_dir_all(path).map_err(io)?;
                }
            }
            phase(dir, state, "snapshot", "检查并复制本地源码")?;
            project::copy_snapshot(root, &local, &project::scan(root, &state.build, false)?)?;
            // Explicit build configuration travels with the version and is read
            // by the cloud Host. Original scripts/presets are never rewritten.
            if let Some(binding) = state.binding.as_ref() {
                let game = text(binding, "gameId")?.to_owned();
                phase(dir, state, "downloading", "检查并下载云端修改")?;
                let snapshot = self
                    .api(&server, "GET", &format!("/games/{game}/source"), None, true)
                    .await?;
                state.cloud_head = snapshot["head"].as_str().map(str::to_owned);
                std::fs::create_dir_all(&cloud).map_err(io)?;
                let files = snapshot["files"]
                    .as_array()
                    .ok_or_else(|| fail("SOURCE_RESPONSE", "云端源码清单无效。"))?;
                let mut total = 0u64;
                if files.len() > 20000 {
                    return Err(fail("SOURCE_LIMIT", "云端文件过多。"));
                }
                for file in files {
                    let path = text(file, "path")?;
                    project::safe(path)?;
                    let size = file["size"]
                        .as_u64()
                        .ok_or_else(|| fail("SOURCE_RESPONSE", "文件大小无效。"))?;
                    total += size;
                    if size > project::MAX_FILE || total > project::MAX_TOTAL {
                        return Err(fail("SOURCE_LIMIT", "云端源码超过大小限制。"));
                    }
                    let id = text(file, "fileId")?;
                    if !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
                        return Err(fail("SOURCE_RESPONSE", "文件标识无效。"));
                    }
                    let mut data = Vec::new();
                    for offset in (0..size.max(1)).step_by(4 * 1024 * 1024) {
                        let chunk = self
                            .bytes(
                                &server,
                                "GET",
                                &format!("/games/{game}/files/{id}?offset={offset}"),
                                None,
                                false,
                                true,
                            )
                            .await?;
                        if chunk.len() as u64 != (size - offset).min(4 * 1024 * 1024) {
                            return Err(fail("SOURCE_SIZE", "下载文件大小不符。"));
                        }
                        data.extend(chunk);
                    }
                    if project::digest(&data) != text(file, "sha256")? {
                        return Err(fail("SOURCE_DIGEST", "下载文件摘要校验失败。"));
                    }
                    let target = cloud.join(path);
                    std::fs::create_dir_all(target.parent().unwrap()).map_err(io)?;
                    std::fs::write(target, data).map_err(io)?;
                    project::set_mode(
                        &cloud.join(path),
                        file["mode"].as_str().unwrap_or("100644"),
                    )?;
                }
                let base = dir.join(state.base_snapshot.as_deref().unwrap_or("base"));
                if !base.exists() && state.head.is_some() {
                    return Err(fail(
                        "BASE_MISSING",
                        "共同版本缺失，不能安全自动合并；请使用新目录重新绑定。",
                    ));
                }
                std::fs::create_dir_all(&base).map_err(io)?;
                phase(dir, state, "merging", "三方合并本地与云端源码")?;
                state.conflicts = project::merge(&base, &local, &cloud, &merged, &state.build)?;
                // Persist unresolved paths before publishing the marker that
                // lets a restarted daemon skip preparation.
                save(&dir.join("state.json"), state)?;
                save(&op.join("prepared.json"), &true)?;
                if !state.conflicts.is_empty() {
                    phase(dir, state, "conflicts", "存在冲突；逐文件解决后点击继续")?;
                    return Ok(());
                }
            } else {
                if state.action == "pull" {
                    return Err(fail("UPLOAD_FIRST", "先上传项目，建立云端绑定。"));
                }
                project::copy_snapshot(
                    &local,
                    &merged,
                    &project::scan(&local, &state.build, false)?,
                )?;
                save(&merged.join(project::CONFIG), &state.build)?;
                save(&op.join("prepared.json"), &true)?;
            }
        }
        if !state.conflicts.is_empty() {
            return Err(fail("CONFLICTS", "请先解决所有冲突。"));
        }
        if state.action == "pull" {
            if merged.join(project::CONFIG).exists() {
                state.build = load(&merged.join(project::CONFIG))?;
                project::check_build(&state.build)?;
            }
            phase(dir, state, "applying", "安全写回本地文件")?;
            project::apply(root, &local, &merged, &op, &state.build)?;
            state.base_snapshot = Some(replace_base(dir, &cloud, &state.build)?);
            state.head = state.cloud_head.clone();
            phase(dir, state, "ready", "云端修改已合并到本地")?;
            return Ok(());
        }
        let manifest_path = op.join("manifest.json");
        let manifest: Value = if manifest_path.exists() {
            load(&manifest_path)?
        } else {
            save(&merged.join(project::CONFIG), &state.build)?;
            let config = crate::paths::read_plugin_config(&self.0.state_dir, PLUGIN_ID);
            let built = op.join("build-work");
            if built.exists() {
                std::fs::remove_dir_all(&built).map_err(io)?;
            }
            project::copy_snapshot(
                &merged,
                &built,
                &project::scan(&merged, &state.build, false)?,
            )?;
            let output = build(
                &built,
                dir,
                state,
                config.get("godotPath").and_then(Value::as_str),
            )
            .await?;
            let playable = project::scan(&output, &state.build, true)?;
            project::copy_snapshot(&output, &op.join("playable"), &playable)?;
            let source = project::scan(&merged, &state.build, false)?;
            let files:Vec<Value>=source.iter().map(|f|json!({"kind":"source","path":f.path,"sha256":f.sha256,"size":f.size,"mode":f.mode}))
                .chain(playable.iter().map(|f|json!({"kind":"playable","path":f.path,"sha256":f.sha256,"size":f.size}))).collect();
            let value = json!({"operationId":state.operation,"expectedHead":state.cloud_head.as_ref().or(state.head.as_ref()),"build":state.build,"files":files});
            save(&manifest_path, &value)?;
            value
        };
        if state.binding.is_none() {
            phase(dir, state, "binding", "创建私有 Gear Zero 游戏")?;
            state.binding=Some(self.api(&server,"POST","/projects",Some(json!({"localProjectId":state.project_id,"title":state.title,"build":state.build})),true).await?);
            save(&dir.join("state.json"), state)?;
        }
        let game = text(state.binding.as_ref().unwrap(), "gameId")?.to_owned();
        if state.server_job.is_none() {
            let answer = self
                .api(
                    &server,
                    "POST",
                    &format!("/games/{game}/imports"),
                    Some(manifest.clone()),
                    true,
                )
                .await?;
            state.server_job = Some(text(&answer, "id")?.into());
            save(&dir.join("state.json"), state)?;
        }
        let job = state.server_job.as_ref().unwrap().clone();
        let current = self
            .api(&server, "GET", &format!("/imports/{job}"), None, true)
            .await?;
        if current["status"] == "uploading" {
            phase(dir, state, "uploading", "上传源码与试玩产物")?;
            for (index, file) in manifest["files"]
                .as_array()
                .ok_or_else(|| fail("MANIFEST", "上传清单损坏。"))?
                .iter()
                .enumerate()
            {
                let path = text(file, "path")?;
                project::safe(path)?;
                let data = std::fs::read(if file["kind"] == "source" {
                    merged.join(path)
                } else {
                    op.join("playable").join(path)
                })
                .map_err(io)?;
                if project::digest(&data) != text(file, "sha256")? {
                    return Err(fail("SNAPSHOT_CHANGED", "上传快照已变化。"));
                }
                let destination = self
                    .api(
                        &server,
                        "POST",
                        &format!("/imports/{job}/files/{index}/url"),
                        Some(json!({})),
                        true,
                    )
                    .await?;
                if destination["mode"] == "signed" && data.len() <= 4 * 1024 * 1024 {
                    let url = text(&destination, "url")?;
                    if !url.starts_with("https://storage.googleapis.com/") {
                        return Err(fail("UPLOAD_URL", "上传地址不是受支持的对象存储。"));
                    }
                    // The object-storage request receives the signed URL only,
                    // never the account's desktop token.
                    let response = self
                        .0
                        .http
                        .send(HttpRequest {
                            method: "PUT",
                            url: url.into(),
                            headers: vec![(
                                "content-type".into(),
                                "application/octet-stream".into(),
                            )],
                            body: Some(data),
                        })
                        .await
                        .map_err(|_| fail("NETWORK", "对象存储上传中断，请重试。"))?;
                    if !response.ok() {
                        return Err(fail(
                            "UPLOAD_FAILED",
                            "对象存储拒绝上传，请重试获取新地址。",
                        ));
                    }
                    phase(
                        dir,
                        state,
                        "uploading",
                        &format!(
                            "已上传 {}/{}：{path}",
                            index + 1,
                            manifest["files"].as_array().unwrap().len()
                        ),
                    )?;
                    continue;
                }
                // Chunk receipts are durable and overwrite only this operation's
                // same indexed chunk. Lost HTTP replies are safe to retry.
                for (chunk, offset) in (0..data.len().max(1)).step_by(4 * 1024 * 1024).enumerate() {
                    if current["uploaded"][index.to_string()][chunk.to_string()].is_object() {
                        continue;
                    }
                    self.bytes(
                        &server,
                        "PUT",
                        &format!("/imports/{job}/files/{index}/chunks/{chunk}"),
                        Some(data[offset..(offset + 4 * 1024 * 1024).min(data.len())].to_vec()),
                        false,
                        true,
                    )
                    .await?;
                }
                phase(
                    dir,
                    state,
                    "uploading",
                    &format!(
                        "已上传 {}/{}：{path}",
                        index + 1,
                        manifest["files"].as_array().unwrap().len()
                    ),
                )?;
            }
            self.api(
                &server,
                "POST",
                &format!("/imports/{job}/complete"),
                Some(json!({})),
                true,
            )
            .await?;
        }
        phase(dir, state, "finalizing", "云端校验并登记私有版本")?;
        let result = loop {
            let result = self
                .api(&server, "GET", &format!("/imports/{job}"), None, true)
                .await?;
            match result["status"].as_str() {
                Some("ready") => break result,
                Some("failed" | "cancelled") => {
                    return Err(fail(
                        "IMPORT_FAILED",
                        result["error"]
                            .as_str()
                            .unwrap_or("上传失败，请取消后重新上传。"),
                    ));
                }
                _ => tokio::time::sleep(Duration::from_secs(3)).await,
            }
        };
        if let Some(binding) = state.binding.as_mut() {
            binding["versionId"] = result["versionId"].clone();
            binding["head"] = result["head"].clone();
        }
        phase(dir, state, "applying", "上传成功，保存本地共同版本")?;
        writeback_upload(root, dir, &op, state, text(&result, "head")?)
    }
}
