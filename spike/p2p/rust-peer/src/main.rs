use std::sync::Arc;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio_tungstenite::{connect_async, tungstenite::Message};
use webrtc::api::APIBuilder;
use webrtc::data_channel::data_channel_message::DataChannelMessage;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let (ws, _) = connect_async("ws://127.0.0.1:9999").await?;
    let (mut tx, mut rx) = ws.split();
    println!("[rust-peer] connected to signaling, waiting for offer");

    let api = APIBuilder::new().build();
    let pc = Arc::new(api.new_peer_connection(RTCConfiguration::default()).await?);

    // The browser creates the channel; we receive it and reply to session.list.
    pc.on_data_channel(Box::new(|dc| {
        Box::pin(async move {
            println!("[rust-peer] data channel received");
            let dc2 = dc.clone();
            dc.on_message(Box::new(move |msg: DataChannelMessage| {
                let dc3 = dc2.clone();
                Box::pin(async move {
                    let text = String::from_utf8_lossy(&msg.data).to_string();
                    println!("[rust-peer] ✅ command received: {text}");
                    if let Ok(cmd) = serde_json::from_str::<Value>(&text) {
                        if cmd["type"] == "session.list" {
                            let reply = json!({ "type": "session.list.result", "sessions": [] });
                            let _ = dc3.send_text(reply.to_string()).await;
                            println!("[rust-peer] reply sent");
                        }
                    }
                })
            }));
        })
    }));

    // Drive signaling: apply the offer, answer, relay ICE.
    while let Some(Ok(Message::Text(raw))) = rx.next().await {
        let msg: Value = serde_json::from_str(&raw)?;
        match msg["kind"].as_str() {
            Some("sdp") if msg["type"] == "offer" => {
                let offer = RTCSessionDescription::offer(msg["sdp"].as_str().unwrap().to_string())?;
                pc.set_remote_description(offer).await?;
                let answer = pc.create_answer(None).await?;
                pc.set_local_description(answer.clone()).await?;
                tx.send(Message::Text(json!({ "kind":"sdp","type":"answer","sdp": answer.sdp }).to_string())).await?;
                println!("[rust-peer] offer applied → answer sent");
            }
            Some("ice") => {
                let cand = RTCIceCandidateInit {
                    candidate: msg["candidate"].as_str().unwrap_or("").to_string(),
                    sdp_mid: msg["mid"].as_str().map(|s| s.to_string()),
                    ..Default::default()
                };
                let _ = pc.add_ice_candidate(cand).await;
            }
            _ => {}
        }
    }
    Ok(())
}
