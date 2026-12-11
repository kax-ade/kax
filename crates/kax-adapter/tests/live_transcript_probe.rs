//! A diagnostic: run the real `ClaudeTailAdapter` against a real transcript on this machine and
//! report what it produces. `#[ignore]`, and it needs `KAX_TRANSCRIPT` pointing at a `.jsonl`.
//!
//! `cargo test -p kax-adapter --test live_transcript_probe -- --ignored --nocapture`

use std::time::Duration;

use kax_adapter::types::{AgentAdapter as _, SpawnOptions};

#[tokio::test]
#[ignore = "needs KAX_TRANSCRIPT pointing at a real transcript"]
async fn tail_a_real_transcript() {
    let Ok(path) = std::env::var("KAX_TRANSCRIPT") else {
        eprintln!("set KAX_TRANSCRIPT");
        return;
    };
    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    println!("transcript: {path}\nsize: {size} bytes");

    let adapter = kax_adapter::claude_tail::ClaudeTailAdapter;
    let mut args = serde_json::Map::new();
    args.insert(
        "transcriptPath".to_string(),
        serde_json::Value::String(path.clone()),
    );
    args.insert("pollMs".to_string(), serde_json::Value::from(250));

    let (session, mut events) = adapter
        .start(SpawnOptions {
            cwd: "C:/".to_string(),
            args,
            ..Default::default()
        })
        .await
        .expect("adapter start");

    // Long enough for the backfill window to be read and for a live append or two to land.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    let mut count = 0usize;
    let mut kinds: std::collections::BTreeMap<String, usize> = std::collections::BTreeMap::new();
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, events.recv()).await {
            Ok(Some(event)) => {
                count += 1;
                *kinds.entry(format!("{:?}", event.kind)).or_default() += 1;
                if count <= 3 {
                    println!("  first[{count}] {:?} {}", event.kind, {
                        let s = event.data.to_string();
                        s.chars().take(120).collect::<String>()
                    });
                }
            }
            Ok(None) => {
                println!("stream ended after {count} events");
                break;
            }
            Err(_) => break,
        }
    }
    let _ = session.stop().await;

    println!("\n=== {count} events in 20s ===");
    for (kind, n) in &kinds {
        println!("  {kind:>20}  {n}");
    }
    assert!(
        count > 0,
        "the real adapter produced NOTHING from a real transcript"
    );
}
