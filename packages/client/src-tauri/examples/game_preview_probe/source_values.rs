//! Actual WebKit → fixed descriptor → native custody → daemon source replacement.
use crate::game_preview;
use base64::Engine;
use serde_json::{json, Value};

async fn apply(app: &tauri::AppHandle, run: &str, speed: u32) -> Result<(), String> {
    let result = game_preview::game_preview_control(app.clone(), run.into(),serde_json::from_value(json!({"kind":"setValues","schemaRevision":"source-sample-1","changes":[{"id":"motion.speed","value":speed},{"id":"motion.grid","value":false},{"id":"motion.color","value":"blue"}]})).unwrap()).await?;
    if result["status"] != "applied" {
        return Err(format!("source sample control refused: {result}"));
    }
    Ok(())
}
pub async fn verify(app: &tauri::AppHandle, run: &str, output: &str) -> Result<(), String> {
    let project = std::env::var("CADRE_GAME_PROBE_PROJECT").map_err(|_| "source probe project")?;
    let path = std::path::Path::new(&project).join("public/data/values.json");
    let original = std::fs::read_to_string(&path).map_err(|_| "read original source")?;
    let noop = game_preview::game_preview_source_prepare(app.clone(), run.into()).await?;
    if noop["status"] != "unchanged" || noop.get("token").is_some() {
        return Err(format!("source no-op offered save: {noop}"));
    }
    apply(app, run, 100).await?;
    let preview = game_preview::game_preview_source_prepare(app.clone(), run.into()).await?;
    if preview["status"] != "prepared" || preview["changes"].as_array().is_none_or(|v| v.len() != 3)
    {
        return Err(format!("source preview failed: {preview}"));
    }
    if std::fs::read_to_string(&path).map_err(|_| "read preview source")? != original {
        return Err("preview mutated source".into());
    }
    apply(app, run, 120).await?;
    if game_preview::game_preview_source_save(
        app.clone(),
        run.into(),
        preview["token"].as_str().ok_or("preview token")?.into(),
    )
    .await
    .is_ok()
    {
        return Err("changed native snapshot accepted old preview".into());
    }
    let preview = game_preview::game_preview_source_prepare(app.clone(), run.into()).await?;
    let saved = game_preview::game_preview_source_save(
        app.clone(),
        run.into(),
        preview["token"]
            .as_str()
            .ok_or("fresh preview token")?
            .into(),
    )
    .await?;
    if saved["status"] != "saved" || saved["stale"] != true || saved["durable"] != true {
        return Err(format!("source commit failed: {saved}"));
    }
    let expected = original
        .replace("\"value\": 60", "\"value\": 120.0")
        .replace("\"grid\": true", "\"grid\": false")
        .replace("\"value\": \"green\"", "\"value\": \"blue\"");
    if std::fs::read_to_string(&path).map_err(|_| "read saved source")? != expected {
        return Err("source save changed unexpected bytes".into());
    }
    if game_preview::game_preview_source_prepare(app.clone(), run.into())
        .await
        .is_ok()
    {
        return Err("stale source binding accepted another save".into());
    }
    let controls = game_preview::game_preview_controls(app.clone(), run.into()).await?;
    if controls["status"] != "available"
        || !controls["descriptor"]["values"]
            .as_array()
            .ok_or("post-save values")?
            .iter()
            .any(|v| v["id"] == "motion.speed" && v["value"] == 120)
    {
        return Err("source save reloaded or lost running values".into());
    }
    let shot = game_preview::game_preview_capture(app.clone(), run.into(), None).await?;
    let png = base64::engine::general_purpose::STANDARD
        .decode(shot["base64"].as_str().ok_or("source PNG")?)
        .map_err(|_| "source PNG encoding")?;
    std::fs::write(format!("{output}-source-saved.png"), png).map_err(|_| "source PNG write")?;
    std::fs::write(format!("{output}-source-values.json"),serde_json::to_vec_pretty(&json!({"preview":preview,"saved":saved,"descriptor":controls["descriptor"],"original":original,"written":expected})).unwrap()).map_err(|_|"source evidence write")?;
    eprintln!("SOURCE_VALUES_PASS complete_snapshot_refused=true literal_only=true capture_stale=true automatic_reload=false");
    let _: Value = controls;
    Ok(())
}
