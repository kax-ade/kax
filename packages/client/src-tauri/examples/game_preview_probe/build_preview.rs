//! Actual host IPC build admission; the parent retains the original public
//! connection and publishes the resulting frozen capture before attachment.
use crate::native_daemon::Identity;
use serde_json::{json, Value};
use std::time::Duration;

pub async fn verify(
    main: &tauri::WebviewWindow,
    identity: &Identity,
    output: &str,
) -> Result<String, String> {
    let params = json!({"identity": {"machineId":identity.machine_id,
        "workspacePath":identity.workspace_path,"instanceId":identity.instance_id,
        "runId":identity.run_id}});
    main.eval(format!("window.__probeBuild=null;window.__TAURI_INTERNALS__.invoke('game_preview_build_start',{params}).then(value=>window.__probeBuild={{ok:true,value}},error=>window.__probeBuild={{ok:false,error:String(error)}})"))
        .map_err(|_| "submit actual build-start IPC")?;
    let mut answer = None;
    for _ in 0..100 {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let tx = std::sync::Mutex::new(Some(tx));
        main.eval_with_callback("window.__probeBuild ?? null", move |value| {
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(value);
            }
        })
        .map_err(|_| "read build-start IPC")?;
        if let Ok(Ok(value)) = tokio::time::timeout(Duration::from_millis(500), rx).await {
            if let Ok(value) = serde_json::from_str::<Value>(&value) {
                if !value.is_null() {
                    answer = Some(value);
                    break;
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let answer = answer.ok_or("build-start IPC did not settle")?;
    if answer["ok"] != true || answer["value"]["build"]["id"] != identity.run_id {
        return Err(format!("actual build-start IPC failed: {answer}"));
    }
    std::fs::write(format!("{output}-build-start.json"), answer.to_string())
        .map_err(|_| "record build-start evidence")?;
    for _ in 0..250 {
        if let Ok(bytes) = std::fs::read(format!("{output}-build-run.json")) {
            let result: Value = serde_json::from_slice(&bytes).map_err(|_| "invalid built run")?;
            let run = result["run"]["id"].as_str().ok_or("missing built run")?;
            if run == identity.run_id {
                return Err("build quote was reused as preview run".into());
            }
            eprintln!("BUILD_PREVIEW_PASS actual-main-ipc observed-success frozen-publication");
            return Ok(run.to_owned());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Err("parent did not publish the successful built capture".into())
}
