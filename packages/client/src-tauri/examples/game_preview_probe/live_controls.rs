use crate::game_preview;
use base64::Engine;
use serde_json::{json, Value};
use std::{
    io::Cursor,
    time::{Duration, Instant},
};

async fn state(app: &tauri::AppHandle, run: &str) -> Result<Value, String> {
    let answer = game_preview::game_preview_observe(app.clone(), run.into()).await?;
    if answer["observation"]["contract"] != "available" {
        return Err("sample contract unavailable".into());
    }
    Ok(answer["observation"]["state"].clone())
}
async fn command(app: &tauri::AppHandle, run: &str, mut value: Value) -> Result<Value, String> {
    value["schemaRevision"] = json!("sample-1");
    game_preview::game_preview_control(
        app.clone(),
        run.into(),
        serde_json::from_value(value).map_err(|_| "invalid fixture command")?,
    )
    .await
}
async fn apply(app: &tauri::AppHandle, run: &str, value: Value) -> Result<Value, String> {
    let answer = command(app, run, value).await?;
    if answer["status"] != "applied" {
        return Err(format!("sample command refused: {answer}"));
    }
    Ok(answer)
}
fn image(value: &Value) -> Result<Vec<u8>, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(value["base64"].as_str().ok_or("missing sample PNG")?)
        .map_err(|_| "sample PNG encoding")?;
    let mut reader = png::Decoder::new(Cursor::new(&bytes))
        .read_info()
        .map_err(|_| "sample PNG header")?;
    let mut buffer = vec![
        0;
        reader
            .output_buffer_size()
            .ok_or("sample PNG buffer size overflow")?
    ];
    let info = reader
        .next_frame(&mut buffer)
        .map_err(|_| "sample PNG decode")?;
    if info.width == 0 || info.height == 0 {
        return Err("empty sample PNG".into());
    }
    let channels = match info.color_type {
        png::ColorType::Rgb => 3,
        png::ColorType::Rgba => 4,
        _ => return Err("unexpected sample PNG colors".into()),
    };
    if buffer[..info.buffer_size()]
        .chunks_exact(channels)
        .any(|pixel| pixel[0] > 180 && pixel[2] > 180 && pixel[1] < 60)
    {
        return Err("sample snapshot included host".into());
    }
    drop(reader);
    Ok(bytes)
}
fn tuned_render(bytes: &[u8]) -> Result<(), String> {
    let mut reader = png::Decoder::new(Cursor::new(bytes))
        .read_info()
        .map_err(|_| "tuned PNG header")?;
    let mut buffer = vec![
        0;
        reader
            .output_buffer_size()
            .ok_or("sample PNG buffer size overflow")?
    ];
    let info = reader
        .next_frame(&mut buffer)
        .map_err(|_| "tuned PNG pixels")?;
    let channels = match info.color_type {
        png::ColorType::Rgb => 3,
        png::ColorType::Rgba => 4,
        _ => return Err("unexpected tuned PNG colors".into()),
    };
    let count = |color: [u8; 3]| {
        buffer[..info.buffer_size()]
            .chunks_exact(channels)
            .filter(|pixel| {
                pixel[..3]
                    .iter()
                    .zip(color)
                    .all(|(actual, expected)| actual.abs_diff(expected) <= 3)
            })
            .count()
    };
    // This strip contains only background/grid in the sample. Compare with the
    // background so antialiased/downscaled strokes cannot evade the assertion.
    let first_row = info.width as usize * 60 / 640;
    let last_row = info.width as usize * 120 / 640;
    if first_row >= last_row || last_row > info.height as usize {
        return Err("tuned PNG missing grid-only region".into());
    }
    let row_bytes = info.width as usize * channels;
    let grid_visible = buffer[first_row * row_bytes..last_row * row_bytes]
        .chunks_exact(channels)
        .any(|pixel| {
            pixel[..3]
                .iter()
                .zip([18u8, 32, 43])
                .any(|(actual, expected)| actual.abs_diff(expected) > 3)
        });
    if count([83, 177, 253]) < 100 || count([50, 213, 131]) != 0 || grid_visible {
        return Err("typed color/grid did not affect actual sample pixels".into());
    }
    Ok(())
}
pub async fn verify(app: &tauri::AppHandle, run: &str, output: &str) -> Result<(), String> {
    let descriptor = game_preview::game_preview_controls(app.clone(), run.into()).await?;
    if descriptor["status"] != "available"
        || descriptor["descriptor"]["schemaRevision"] != "sample-1"
    {
        return Err(format!("sample controls missing: {descriptor}"));
    }
    apply(app, run, json!({"kind":"pause","paused":true})).await?;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let before = state(app, run).await?;
    let first = game_preview::game_preview_capture(app.clone(), run.into(), None).await?;
    tokio::time::sleep(Duration::from_millis(550)).await;
    let after = state(app, run).await?;
    if before["steps"] != after["steps"]
        || before["position"] != after["position"]
        || before["simulation"]["timeMs"] != after["simulation"]["timeMs"]
    {
        return Err("actual sample progressed while paused".into());
    }
    let second = game_preview::game_preview_capture(app.clone(), run.into(), None).await?;
    let first = image(&first)?;
    let second = image(&second)?;
    if first != second {
        return Err("paused sample rendering changed".into());
    }
    std::fs::write(format!("{output}-paused.png"), first).map_err(|_| "write paused sample")?;
    let mut measured = Vec::new();
    for rate in [1, 2, 4] {
        apply(app, run, json!({"kind":"rate","rate":rate})).await?;
        apply(
            app,
            run,
            json!({"kind":"reset","seed":123,"clearRuntimeSaves":false}),
        )
        .await?;
        apply(app, run, json!({"kind":"pause","paused":false})).await?;
        let clock = Instant::now();
        tokio::time::sleep(Duration::from_millis(700)).await;
        apply(app, run, json!({"kind":"pause","paused":true})).await?;
        let elapsed = clock.elapsed().as_secs_f64();
        let sample = state(app, run).await?;
        let steps = sample["steps"]
            .as_u64()
            .ok_or("missing actual sample steps")?;
        let actual = steps as f64 / elapsed;
        if actual < f64::from(rate) * 30. || actual > f64::from(rate) * 95. {
            return Err(format!(
                "actual rate outside tolerance rate={rate} steps={steps} wall={elapsed}"
            ));
        }
        measured.push(actual);
        eprintln!(
            "LIVE_MEASURED rate={rate} steps={steps} wall_ms={:.1} steps_per_second={actual:.2}",
            elapsed * 1000.
        );
    }
    if measured[1] < measured[0] * 1.4 || measured[2] < measured[0] * 2.8 {
        return Err("actual rates did not scale".into());
    }
    apply(
        app,
        run,
        json!({"kind":"start","startId":"near-finish","seed":42}),
    )
    .await?;
    let seeded = state(app, run).await?;
    apply(
        app,
        run,
        json!({"kind":"start","startId":"near-finish","seed":42}),
    )
    .await?;
    if state(app, run).await?["position"] != seeded["position"] {
        return Err("seeded sample start did not repeat".into());
    }
    apply(
        app,
        run,
        json!({"kind":"start","startId":"near-finish","seed":43}),
    )
    .await?;
    if state(app, run).await?["position"] == seeded["position"] {
        return Err("sample ignored changed seed".into());
    }
    apply(app,run,json!({"kind":"setValues","changes":[{"id":"speed","value":120},{"id":"show-grid","value":false},{"id":"color","value":"blue"}]})).await?;
    apply(app, run, json!({"kind":"rate","rate":1})).await?;
    apply(
        app,
        run,
        json!({"kind":"reset","seed":123,"clearRuntimeSaves":false}),
    )
    .await?;
    let initial = state(app, run).await?;
    apply(app, run, json!({"kind":"pause","paused":false})).await?;
    tokio::time::sleep(Duration::from_millis(400)).await;
    apply(app, run, json!({"kind":"pause","paused":true})).await?;
    let tuned = state(app, run).await?;
    let steps = tuned["steps"].as_f64().ok_or("sample steps")?;
    let distance = tuned["position"].as_f64().ok_or("sample position")?
        - initial["position"].as_f64().ok_or("sample position")?;
    if steps < 5. || (distance - steps * 2.).abs() > 1e-6 {
        return Err("typed speed did not affect actual sample motion".into());
    }
    let shot = game_preview::game_preview_capture(app.clone(), run.into(), None).await?;
    let tuned_image = image(&shot)?;
    tuned_render(&tuned_image)?;
    std::fs::write(format!("{output}-tuned.png"), tuned_image).map_err(|_| "write tuned sample")?;
    // The old confirmation is refused before dispatch and preserves the sample save.
    let wrong=command(app,run,json!({"kind":"reset","seed":123,"clearRuntimeSaves":true,"saveScope":{"id":"other","revision":"scope-1"}})).await?;
    if wrong["status"] != "unavailable" || state(app, run).await?["saved"]["level"] != 3 {
        return Err("wrong scope cleared sample saves".into());
    }
    apply(
        app,
        run,
        json!({"kind":"reset","seed":123,"clearRuntimeSaves":false}),
    )
    .await?;
    if state(app, run).await?["saved"]["level"] != 3 {
        return Err("ordinary reset cleared sample saves".into());
    }
    apply(app,run,json!({"kind":"reset","seed":123,"clearRuntimeSaves":true,"saveScope":{"id":"sample-progress","revision":"scope-1"}})).await?;
    let cleared = state(app, run).await?;
    if !cleared["saved"].is_null() || cleared["unrelated"]["note"] != "preserved" {
        return Err("scoped save reset affected unrelated state".into());
    }
    eprintln!(
        "LIVE_VERIFIED pause-render seeded-starts actual-tuned-motion scoped-saves unrelated-state"
    );
    Ok(())
}
