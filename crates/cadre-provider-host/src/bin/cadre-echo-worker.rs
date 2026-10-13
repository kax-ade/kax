//! `cadre-echo-worker` — the provider worker the supervisor's tests drive, and the SDK's worked
//! example. It echoes a turn back as assistant text, and a few magic turns misbehave on purpose:
//!
//! | turn text            | behaviour                                                         |
//! |----------------------|-------------------------------------------------------------------|
//! | `crash-mid-turn`     | ack, emit one chunk, then exit 101 before the turn settles         |
//! | `crash-before-ack`   | exit 102 inside `send`, before acknowledging                       |
//! | `oversize:<n>`       | emit one assistant chunk of `n` bytes                              |
//! | `hang`               | never acknowledge                                                  |
//! | `noisy`              | write protocol-looking bytes to stderr, then echo normally         |
//! | anything else        | `assistant_text` "echo: <text>" in chunks, then `status result`    |
//!
//! Environment (test hooks): `ECHO_WORKER_LOG` appends one line per `session/send` received
//! (`send <turnId> <text>`) and per resume (`resume <inFlightTurn|->`) — how a test proves nothing
//! was replayed. `ECHO_WORKER_CLAIM_VERSION=<n>` answers `initialize` with version `n` instead of
//! the SDK's, bypassing the SDK, to exercise the host's version refusal.
//!
//! Note what it never does: write anything to stdout itself. Logs go to stderr.

use std::io::Write as _;
use std::sync::Mutex;

use async_trait::async_trait;
use cadre_protocol::generated::EventKind;
use cadre_provider_ipc::protocol::{
    Capability, InterruptOutcome, InterruptResult, Peer, ResumeHandle, ResumeParams, ResumeResult,
    SendParams, SetModelParams, StartParams, StartResult, TurnFate, TurnReport, WorkerCapabilities,
};
use cadre_provider_ipc::rpc::RpcError;
use cadre_provider_ipc::sdk::{serve, Driver, Emitter};
use serde_json::json;

const RESUME_FORMAT: &str = "echo-v1";

struct Echo {
    events: Mutex<Option<Emitter>>,
}

fn log(line: &str) {
    if let Some(path) = std::env::var_os("ECHO_WORKER_LOG") {
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        {
            let _ = writeln!(file, "{line}");
        }
    }
}

impl Echo {
    fn events(&self) -> Result<Emitter, RpcError> {
        self.events
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
            .ok_or_else(|| RpcError::internal("no session"))
    }
}

#[async_trait]
impl Driver for Echo {
    fn worker(&self) -> Peer {
        Peer {
            name: "cadre-echo-worker".into(),
            version: env!("CARGO_PKG_VERSION").into(),
        }
    }

    fn capabilities(&self) -> WorkerCapabilities {
        WorkerCapabilities {
            interrupt: Capability::supported(),
            set_model: Capability::supported(),
            ..WorkerCapabilities::none("the echo worker has no approvals, questions or modes")
        }
    }

    fn resume_formats(&self) -> Vec<String> {
        vec![RESUME_FORMAT.into()]
    }

    async fn start(&self, params: StartParams, events: Emitter) -> Result<StartResult, RpcError> {
        eprintln!("echo-worker: start in {}", params.cwd);
        *self
            .events
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(events);
        Ok(StartResult {
            resume_handle: Some(ResumeHandle {
                format: RESUME_FORMAT.into(),
                token: params.session_id,
            }),
        })
    }

    async fn resume(
        &self,
        params: ResumeParams,
        events: Emitter,
    ) -> Result<ResumeResult, RpcError> {
        log(&format!(
            "resume {}",
            params.in_flight_turn.as_deref().unwrap_or("-")
        ));
        // `ECHO_WORKER_CRASH_ON_RESUME` dies inside the resume request, before answering it.
        if std::env::var_os("ECHO_WORKER_CRASH_ON_RESUME").is_some() {
            eprintln!("echo-worker: crashing during resume");
            std::process::exit(103);
        }
        *self
            .events
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(events);
        Ok(ResumeResult {
            resume_handle: Some(params.resume.clone()),
            // The echo worker keeps no vendor record, so a turn it died in is incomplete at best.
            in_flight_turn: params.in_flight_turn.map(|turn_id| TurnReport {
                turn_id,
                fate: TurnFate::Incomplete,
            }),
        })
    }

    async fn send(&self, params: SendParams) -> Result<(), RpcError> {
        log(&format!("send {} {}", params.turn_id, params.text));
        let events = self.events()?;
        let text = params.text.clone();
        match text.as_str() {
            "crash-before-ack" => {
                eprintln!("echo-worker: crashing before the ack");
                std::process::exit(102);
            }
            "hang" => {
                std::future::pending::<()>().await;
            }
            "noisy" => {
                // Bytes that would parse as a frame header if they reached stdout.
                let mut stderr = std::io::stderr();
                let _ = stderr.write_all(&[0, 0, 0, 2, b'{', b'}', b'\n']);
                let _ = stderr.write_all(&[b'x'; 10_000]);
                let _ = stderr.write_all(b"\n{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":null}\n");
            }
            _ => {}
        }
        // `env:<NAME>` reports what this worker was *given* for an environment variable, so an
        // integration test can see the spawn's environment from the child's side. Absent is
        // reported as a literal marker rather than an empty string, which a variable set to "" would
        // be indistinguishable from.
        if let Some(name) = text.strip_prefix("env:") {
            let value = std::env::var(name).unwrap_or_else(|_| "<unset>".into());
            let _ = events
                .emit(EventKind::AssistantText, json!({ "text": value }))
                .await;
            let _ = events
                .emit(EventKind::Status, json!({ "phase": "result" }))
                .await;
            return Ok(());
        }
        tokio::spawn(async move {
            if let Some(n) = text.strip_prefix("oversize:") {
                let n: usize = n.parse().unwrap_or(0);
                let _ = events
                    .emit(EventKind::AssistantText, json!({ "text": "x".repeat(n) }))
                    .await;
                return;
            }
            // Acknowledged (the ack is written when `send` returns) and then never settled: the turn
            // stays in flight with no result and no timeout, which is the state a test needs to hold
            // the slot open on purpose. `hang` cannot serve -- it never acks, so it trips the request
            // deadline and fails the whole connection instead.
            if text == "never-settles" {
                std::future::pending::<()>().await;
                return;
            }
            if text == "crash-mid-turn" {
                let _ = events
                    .emit(EventKind::AssistantText, json!({ "text": "partial" }))
                    .await;
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                eprintln!("echo-worker: crashing mid-turn");
                std::process::exit(101);
            }
            let _ = events
                .emit(EventKind::Status, json!({ "phase": "turn/started" }))
                .await;
            for chunk in ["echo: ", text.as_str()] {
                let _ = events
                    .emit(EventKind::AssistantText, json!({ "text": chunk }))
                    .await;
            }
            let _ = events
                .emit(EventKind::Status, json!({ "phase": "result" }))
                .await;
        });
        Ok(())
    }

    async fn stop(&self) -> Result<(), RpcError> {
        eprintln!("echo-worker: stop");
        Ok(())
    }

    async fn interrupt(&self) -> Result<InterruptResult, RpcError> {
        // `ECHO_WORKER_INTERRUPT_DELAY_MS` holds the answer back, so a test can land a turn in
        // between the request and its reply. The reply is *about* the turn in flight when the
        // request arrived, which is what makes that window observable.
        if let Some(ms) = std::env::var("ECHO_WORKER_INTERRUPT_DELAY_MS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
        {
            tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
        }
        Ok(InterruptResult {
            outcome: InterruptOutcome::AlreadyIdle,
        })
    }

    async fn set_model(&self, params: SetModelParams) -> Result<(), RpcError> {
        self.events()?
            .emit(
                EventKind::Status,
                json!({ "phase": "model", "model": params.model }),
            )
            .await
            .map_err(|e| RpcError::internal(e.to_string()))
    }
}

/// Answer `initialize` by hand with a chosen version, then wait for stdin to close.
async fn claim_version(version: u32) -> std::io::Result<()> {
    use cadre_provider_ipc::frame::{read_frame, write_frame, DEFAULT_MAX_FRAME_BYTES};
    use cadre_provider_ipc::rpc::Message;
    let mut stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();
    while let Ok(Some(frame)) = read_frame(&mut stdin, DEFAULT_MAX_FRAME_BYTES).await {
        if let Ok(Message::Request { id, .. }) = Message::decode(&frame) {
            let reply = Message::Response {
                id,
                outcome: Ok(json!({
                    "protocolVersion": version,
                    "worker": { "name": "cadre-echo-worker", "version": "old" },
                    "capabilities": {},
                })),
            };
            let _ = write_frame(&mut stdout, &reply.encode(), DEFAULT_MAX_FRAME_BYTES).await;
        }
    }
    Ok(())
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::io::Result<()> {
    eprintln!("echo-worker: starting; this line is a log, not protocol");
    if let Some(version) = std::env::var("ECHO_WORKER_CLAIM_VERSION")
        .ok()
        .and_then(|v| v.parse().ok())
    {
        return claim_version(version).await;
    }
    serve(Echo {
        events: Mutex::new(None),
    })
    .await
}
