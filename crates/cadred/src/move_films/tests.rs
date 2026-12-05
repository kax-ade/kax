use super::*;
fn fixture() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    std::fs::create_dir(root.join("data")).unwrap();
    std::fs::create_dir(root.join("public")).unwrap();
    std::fs::write(root.join(".cadre-game.json"),r#"{"version":1,"id":"game","title":"Test","engine":"web","notes":"NOTES.md","references":[]}"#).unwrap();
    std::fs::write(root.join("data/things.json"),r#"{"robot":{"name":"Robot","look":{"code":"robot"},"moves":{"Wave":{"start":"wave","values":"wave"}}}}"#).unwrap();
    std::fs::write(
        root.join("data/values.json"),
        r#"{ "wave": { "height": {"value":1,"min":0,"max":3}, "secret": "keep" }, "other": 8 }"#,
    )
    .unwrap();
    std::fs::write(root.join("public/index.html"), "<h1>test</h1>").unwrap();
    dir
}
fn params() -> Value {
    json!({"game":"","thing":"robot","expectedGameId":"game"})
}
#[test]
fn keyed_code_only_things_and_declared_value_groups() {
    let dir = fixture();
    let source = source::inspect(dir.path().to_str().unwrap(), &params()).unwrap();
    assert_eq!(source.info["moves"][0]["start"], "wave");
    assert_eq!(source.info["slots"]["wave.height"]["value"], 1.0);
    assert_eq!(source.web, "public");
    assert!(source.info["slots"]["wave.secret"].is_null());
    assert_eq!(
        source::list(dir.path().to_str().unwrap(), &json!({}), false).unwrap()["canCapture"],
        false
    );
}
#[test]
fn list_replies_refuse_oversized_untrusted_names() {
    let dir = fixture();
    std::fs::write(
        dir.path().join("data/things.json"),
        serde_json::to_vec(&json!({"robot":{"name":"x".repeat(50*1024),"moves":{"Wave":"wave"}}}))
            .unwrap(),
    )
    .unwrap();
    assert!(source::list(dir.path().to_str().unwrap(), &json!({}), true)
        .unwrap_err()
        .message
        .contains("reply ceiling"));
}
#[test]
fn preview_freezes_built_data_without_mutating_source() {
    let dir = fixture();
    let source = source::inspect(dir.path().to_str().unwrap(), &params()).unwrap();
    let out = tempfile::tempdir().unwrap();
    let before = std::fs::read(dir.path().join("data/values.json")).unwrap();
    source
        .freeze(out.path(), &json!({"wave.height":2}))
        .unwrap();
    let copy: Value =
        serde_json::from_slice(&std::fs::read(out.path().join("data/values.json")).unwrap())
            .unwrap();
    assert_eq!(copy["wave"]["height"]["value"], 2);
    assert_eq!(copy["wave"]["secret"], "keep");
    assert_eq!(
        std::fs::read(dir.path().join("data/values.json")).unwrap(),
        before
    );
}
#[test]
fn root_build_preview_uses_the_original_public_data_url() {
    let dir = fixture();
    std::fs::rename(dir.path().join("data"), dir.path().join("public/data")).unwrap();
    std::fs::write(
        dir.path().join("index.html"),
        "<script>fetch('/public/data/values.json')</script>",
    )
    .unwrap();
    let source = source::inspect(dir.path().to_str().unwrap(), &params()).unwrap();
    let out = tempfile::tempdir().unwrap();
    source
        .freeze(out.path(), &json!({"wave.height":2}))
        .unwrap();
    let values: Value =
        serde_json::from_slice(&std::fs::read(out.path().join("public/data/values.json")).unwrap())
            .unwrap();
    assert_eq!(values["wave"]["height"]["value"], 2);
    assert!(!out.path().join("data/values.json").exists());
}
#[test]
fn preview_rejects_unknown_outside_and_25_values() {
    let dir = fixture();
    let source = source::inspect(dir.path().to_str().unwrap(), &params()).unwrap();
    for value in [
        json!({"wave.height":4}),
        json!({"wave.missing":1}),
        json!([]),
    ] {
        assert!(source.changes(&json!({"changes":value})).is_err());
    }
}
#[test]
fn source_change_invalidates_current_and_frozen_copy() {
    let dir = fixture();
    let source = source::inspect(dir.path().to_str().unwrap(), &params()).unwrap();
    std::fs::write(dir.path().join("public/index.html"), "changed game").unwrap();
    assert!(source.current().is_err());
    assert!(source
        .freeze(tempfile::tempdir().unwrap().path(), &json!({}))
        .is_err());
}
#[test]
fn added_and_removed_source_files_invalidate() {
    let dir = fixture();
    let source = source::inspect(dir.path().to_str().unwrap(), &params()).unwrap();
    std::fs::write(dir.path().join("code.js"), "1").unwrap();
    assert!(source.current().is_err());
    std::fs::remove_file(dir.path().join("code.js")).unwrap();
    source.current().unwrap();
    std::fs::remove_file(dir.path().join("public/index.html")).unwrap();
    assert!(source.current().is_err());
}
#[test]
fn identity_and_nonexistent_build_refuse() {
    let dir = fixture();
    let mut p = params();
    p["expectedGameId"] = json!("other");
    assert!(source::inspect(dir.path().to_str().unwrap(), &p).is_err());
    let mut p = params();
    p["web"] = json!("missing");
    assert!(source::inspect(dir.path().to_str().unwrap(), &p).is_err());
}
#[test]
fn snapshot_binds_the_explicit_web_build_choice() {
    let dir = fixture();
    std::fs::create_dir(dir.path().join("another-build")).unwrap();
    std::fs::write(
        dir.path().join("another-build/index.html"),
        "<h1>other</h1>",
    )
    .unwrap();
    let first = source::inspect(dir.path().to_str().unwrap(), &params()).unwrap();
    let mut p = params();
    p["web"] = json!("another-build");
    let other = source::inspect(dir.path().to_str().unwrap(), &p).unwrap();
    assert_ne!(first.info["token"], other.info["token"]);
}
#[test]
fn normalized_crop_bounds_and_conflicting_ids_refuse() {
    let dir = fixture();
    for things in [
        r#"{"robot":{"moves":{"Wave":{"start":"wave","box":{"left":0.9,"top":0,"width":0.2,"height":1}}}}}"#,
        r#"{"robot":{"id":"other","moves":{"Wave":"wave"}}}"#,
    ] {
        std::fs::write(dir.path().join("data/things.json"), things).unwrap();
        assert!(source::inspect(dir.path().to_str().unwrap(), &params()).is_err());
    }
}
#[test]
fn linked_game_or_build_files_refuse() {
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let dir = fixture();
        symlink(
            dir.path().join("data/values.json"),
            dir.path().join("linked.json"),
        )
        .unwrap();
        assert!(source::inspect(dir.path().to_str().unwrap(), &params()).is_err());
    }
    #[cfg(windows)]
    {
        let dir = fixture();
        let outside = tempfile::tempdir().unwrap();
        let junction = dir.path().join("linked");
        let status = cadre_process::command("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                junction.to_str().unwrap(),
                outside.path().to_str().unwrap(),
            ])
            .status()
            .unwrap();
        assert!(status.success());
        assert!(source::inspect(dir.path().to_str().unwrap(), &params()).is_err());
    }
}
#[test]
fn credential_directories_never_enter_snapshot() {
    let dir = fixture();
    std::fs::write(dir.path().join(".env"), "SECRET").unwrap();
    std::fs::create_dir(dir.path().join("node_modules")).unwrap();
    std::fs::write(dir.path().join("node_modules/secret"), "SECRET").unwrap();
    let source = source::inspect(dir.path().to_str().unwrap(), &params()).unwrap();
    assert!(source
        .files
        .iter()
        .all(|f| !f.path.contains("secret") && f.path != ".env"));
}
#[test]
fn frame_decode_refuses_large_or_wrong_color() {
    assert!(decode(&png(481, 1, &vec![255; 481 * 4]).unwrap()).is_err());
    assert!(decode(b"not png").is_err());
    let bytes = png(16, 16, &vec![255; 16 * 16 * 4]).unwrap();
    assert_eq!(decode(&bytes).unwrap().0, 16);
}
#[tokio::test]
async fn scripts_need_owner_and_explicit_consent_before_any_process() {
    let dir = fixture();
    let manager = Manager::new(tempfile::tempdir().unwrap().path().to_owned());
    for (owner, allow) in [(false, true), (true, false)] {
        let mut p = params();
        p["allowScripts"] = json!(allow);
        assert!(manager
            .call(dir.path().to_str().unwrap(), owner, "film.start", p)
            .await
            .unwrap_err()
            .message
            .contains("owner"));
    }
}
#[cfg(not(any(target_os = "macos", windows)))]
#[tokio::test]
async fn unsupported_host_refuses_before_loading_sources_or_starting_processes() {
    let state = tempfile::tempdir().unwrap();
    let manager = Manager::new(state.path().into());
    let err = manager
        .call("missing", true, "film.start", json!({"allowScripts":true}))
        .await
        .unwrap_err();
    assert!(err.message.contains("macOS or Windows"));
    assert_eq!(std::fs::read_dir(state.path()).unwrap().count(), 0);
}
#[tokio::test]
async fn disabled_manager_refuses_even_reads_and_reenable_works() {
    let dir = fixture();
    let manager = Manager::new(tempfile::tempdir().unwrap().path().to_owned());
    manager.cancel_all();
    assert!(manager
        .call(dir.path().to_str().unwrap(), true, "film.list", json!({}))
        .await
        .is_err());
    manager.enable();
    assert!(manager
        .call(dir.path().to_str().unwrap(), true, "film.list", json!({}))
        .await
        .is_ok());
}
fn job(dir: &tempfile::TempDir) -> Arc<Job> {
    let source = source::inspect(dir.path().to_str().unwrap(), &params()).unwrap();
    let cache = tempfile::tempdir().unwrap().keep();
    let bytes = png(32, 24, &vec![255; 32 * 24 * 4]).unwrap();
    for f in 0..30 {
        std::fs::write(cache.join(format!("frame-{f:02}.png")), &bytes).unwrap();
    }
    Arc::new(Job {
        workspace: dir.path().to_str().unwrap().into(),
        source,
        id: uuid::Uuid::new_v4().to_string(),
        start: "wave".into(),
        changes: json!({"wave.height":2}),
        dir: cache,
        cancel: AtomicBool::new(false),
        seen: Mutex::new(Instant::now()),
        created: Instant::now(),
        status: Mutex::new(
            json!({"state":"ready","frames":30,"times":(0..30).map(|i|i as f64/10.0).collect::<Vec<_>>(),"versions":vec![hash(&bytes);30]}),
        ),
    })
}
#[test]
fn a_missing_owner_status_lease_cancels_before_another_process_step() {
    let dir = fixture();
    let job = job(&dir);
    *job.seen.lock().unwrap() = Instant::now() - Duration::from_secs(6);
    assert!(job.cancelled());
    assert!(job.cancel.load(Ordering::SeqCst));
}
#[test]
fn cache_replaces_refilmed_ids_and_evicts_the_oldest_retained_move() {
    let dir = fixture();
    let mut jobs = HashMap::new();
    let mut ids = vec![];
    for index in 0..9 {
        let mut next = job(&dir);
        Arc::get_mut(&mut next).unwrap().start = format!("move-{index}");
        ids.push(next.id.clone());
        cache_job(&mut jobs, next).unwrap();
    }
    assert_eq!(jobs.len(), 8);
    assert!(!jobs.contains_key(&ids[0]));
    assert!(jobs.contains_key(&ids[1]));
    let mut next = job(&dir);
    Arc::get_mut(&mut next).unwrap().start = "move-8".into();
    cache_job(&mut jobs, next).unwrap();
    assert_eq!(jobs.len(), 8);
    assert!(!jobs.contains_key(&ids[8]));
    assert!(jobs.contains_key(&ids[1]));
}
#[test]
fn cache_startup_sweeps_abandoned_runs_but_preserves_this_process() {
    let dir = tempfile::tempdir().unwrap();
    let old = dir.path().join(uuid::Uuid::new_v4().to_string());
    let live = dir.path().join(cache_run_id());
    std::fs::create_dir(&old).unwrap();
    std::fs::create_dir(&live).unwrap();
    std::fs::write(old.join("frozen-build"), "old").unwrap();
    std::fs::write(live.join("owned-child"), "live").unwrap();
    cleanup_cache(dir.path()).unwrap();
    assert!(!old.exists());
    assert!(live.join("owned-child").exists());
    cleanup_cache(dir.path()).unwrap();
    assert!(live.join("owned-child").exists());
}
#[test]
fn marked_frame_and_contact_sheet_stage_actual_pixels_and_receipt() {
    let dir = fixture();
    let job = job(&dir);
    let mut p = params();
    p["note"] = json!("Hand should be higher");
    p["frame"] = json!(12);
    p["mark"] = json!([0.5, 0.5]);
    p["strip"] = json!(true);
    let reply = correction(&job, &p).unwrap();
    let text = reply["text"].as_str().unwrap();
    assert!(text.contains("Hand should be higher") && text.contains("unsavedPreviewValues"));
    let images = std::fs::read_dir(dir.path().join(".cadre/attachments"))
        .unwrap()
        .filter_map(|e| {
            let p = e.unwrap().path();
            (p.extension().is_some_and(|s| s == "png")).then_some(p)
        })
        .collect::<Vec<_>>();
    assert_eq!(images.len(), 1);
    let bytes = std::fs::read(&images[0]).unwrap();
    let (w, h, pixels) = decode(&bytes).unwrap();
    assert_eq!((w, h), (96, 48));
    assert!(pixels.chunks(4).any(|p| p == [255, 65, 75, 255]));
    job.source.current().unwrap();
}
#[test]
fn cached_frame_tampering_and_stale_requests_refuse_without_staging() {
    let dir = fixture();
    let job = job(&dir);
    std::fs::write(
        job.dir.join("frame-00.png"),
        png(32, 24, &vec![0; 32 * 24 * 4]).unwrap(),
    )
    .unwrap();
    assert!(frame_bytes(&job, 0).is_err());
    std::fs::write(dir.path().join("public/index.html"), "new build").unwrap();
    let mut p = params();
    p["note"] = json!("fix");
    p["frame"] = json!(1);
    p["mark"] = Value::Null;
    assert!(correction(&job, &p).is_err());
    assert!(!dir.path().join(".cadre").exists());
}
#[tokio::test]
async fn cached_films_cannot_cross_workspaces_or_snapshots() {
    let dir = fixture();
    let manager = Manager::new(tempfile::tempdir().unwrap().path().into());
    let job = job(&dir);
    manager
        .0
        .jobs
        .lock()
        .unwrap()
        .insert(job.id.clone(), job.clone());
    let mut p = params();
    p["id"] = json!(job.id);
    p["expectedSnapshot"] = job.source.info["token"].clone();
    assert!(manager
        .call(
            dir.path().to_str().unwrap(),
            false,
            "film.status",
            p.clone()
        )
        .await
        .is_ok());
    p["expectedSnapshot"] = json!("bad");
    assert!(manager
        .call(dir.path().to_str().unwrap(), false, "film.status", p)
        .await
        .is_err());
}
#[tokio::test]
async fn disabling_drops_cached_film_ids_even_after_reenable() {
    let dir = fixture();
    let state = tempfile::tempdir().unwrap();
    let manager = Manager::new(state.path().into());
    let job = job(&dir);
    manager
        .0
        .jobs
        .lock()
        .unwrap()
        .insert(job.id.clone(), job.clone());
    let p = json!({"game":"","thing":"robot","expectedGameId":"game","id":job.id,"expectedSnapshot":job.source.info["token"]});
    manager.cancel_all();
    assert!(job.cancel.load(Ordering::SeqCst));
    manager.enable();
    assert!(manager
        .call(dir.path().to_str().unwrap(), true, "film.status", p)
        .await
        .unwrap_err()
        .message
        .contains("no longer cached"));
}
#[test]
fn native_method_access_cannot_be_weakened_by_manifest() {
    assert_eq!(
        Manager::writes("cadre.game-design", "film.start"),
        Some(true)
    );
    assert_eq!(
        Manager::writes("cadre.game-design", "film.request"),
        Some(true)
    );
    assert_eq!(
        Manager::writes("cadre.game-design", "film.status"),
        Some(false)
    );
    assert_eq!(Manager::writes("another", "film.start"), None);
}
