//! The portable CADRE transcript: a session's reconstructed history as a provider-independent
//! document, sealed into its archive beside the vendor's own transcript.
//!
//! The schema is `packages/protocol/src/portable-history.ts` (generated here as
//! [`PortableTranscript`]); this module is the one producer. It deliberately adds **no** reader of
//! its own: the events are [`read_full`]'s — the same normalizers, the same Claude DAG/rewind
//! reconstruction and the same `seq` a `session.history` page carries — so a browser rendering the
//! projection shows what a live client paging that session would have shown, and the
//! provenance evidence below is derived from exactly the events
//! `crates/cadred/src/session_commits.rs` reads.
//!
//! # Bounded
//!
//! A projection is one sealed object, decrypted whole in a browser tab, so it is held under
//! [`PORTABLE_MAX_BYTES`] of serialized JSON. A longer history keeps its **newest** events (the
//! reader opens at the bottom) and says what it dropped in `coverage`; it never presents a tail as
//! the whole conversation.

use std::collections::HashMap;
use std::path::Path;

use cadre_protocol::generated::{
    PortableExecutionEvidence, PortableTranscript, PortableTranscriptCoverage,
    PortableTranscriptEvent, PortableTranscriptEventEvent, PortableTranscriptProducer,
    SessionHistoryEvent, Vendor,
};
use serde_json::Value;

use crate::history::{read_full, HistoryError};

/// The major version this build writes. Mirrors `PORTABLE_TRANSCRIPT_VERSION`.
pub const PORTABLE_TRANSCRIPT_VERSION: i64 = 1;

/// Serialized size a projection is held under: 24 MiB, below the browser reader's 32 MB plaintext
/// ceiling (`MAX_ARCHIVE_PLAINTEXT_BYTES` in `packages/client/src/crypto/archive-reader.ts`), so a
/// projection this module writes is one that page will open.
pub const PORTABLE_MAX_BYTES: usize = 24 * 1024 * 1024;

/// Which reader produced the events, recorded in `producer.reader`.
const READER: &str = "cadre-adapter/history.read_full";

/// What one projection is about.
#[derive(Clone, Debug)]
pub struct PortableRequest<'a> {
    pub session_id: &'a str,
    pub revision: i64,
    /// RFC 3339; injected so a test is deterministic.
    pub produced_at: String,
    /// `producer.name` — the daemon's name and version.
    pub producer: &'a str,
    /// Override of [`PORTABLE_MAX_BYTES`], for tests.
    pub max_bytes: Option<usize>,
}

/// Build the projection of the transcript at `path`.
///
/// # Errors
///
/// [`HistoryError`] as [`read_full`]: an unreadable file, a Codex file that is not a rollout, or a
/// vendor this crate has no transcript reader for (Gemini today). The caller archives without a
/// projection in every one of those cases — the raw transcript is still sealed.
pub fn build_portable_transcript(
    path: &Path,
    vendor: Vendor,
    req: &PortableRequest<'_>,
) -> Result<PortableTranscript, HistoryError> {
    let source_bytes = std::fs::metadata(path)
        .map_err(|_| HistoryError::Unreadable)?
        .len();
    let full = read_full(path, vendor)?;
    let events: Vec<PortableTranscriptEvent> = full
        .entries
        .into_iter()
        .map(|entry| {
            let source_id = entry.record_id.or(entry.turn_id);
            portable_event(entry.event, source_id)
        })
        .collect();
    Ok(assemble(
        events,
        vendor_id(vendor),
        i64::try_from(source_bytes).unwrap_or(i64::MAX),
        req,
    ))
}

/// The bounding and evidence half, separated from the file read so it can be tested on events.
fn assemble(
    events: Vec<PortableTranscriptEvent>,
    provider: &str,
    source_bytes: i64,
    req: &PortableRequest<'_>,
) -> PortableTranscript {
    let max = req.max_bytes.unwrap_or(PORTABLE_MAX_BYTES);
    // Each event's serialized weight, measured once. The envelope is small and fixed; the
    // evidence list is bounded by the events, so reserving a share of the budget for both keeps
    // the arithmetic one pass rather than a serialize-and-retry loop.
    let weights: Vec<usize> = events
        .iter()
        .map(|event| serde_json::to_vec(event).map_or(0, |bytes| bytes.len() + 1))
        .collect();
    let budget = max.saturating_sub(max / 8);
    let mut kept_from = events.len();
    let mut used = 0usize;
    while kept_from > 0 {
        let weight = weights[kept_from - 1];
        if used + weight > budget {
            break;
        }
        used += weight;
        kept_from -= 1;
    }
    let omitted = kept_from;
    let events: Vec<PortableTranscriptEvent> = events.into_iter().skip(omitted).collect();
    let evidence = execution_evidence(&events);
    PortableTranscript {
        format: PortableTranscript::FORMAT.to_owned(),
        version: PORTABLE_TRANSCRIPT_VERSION,
        provider: provider.to_owned(),
        revision: req.revision,
        session_id: req.session_id.to_owned(),
        produced_at: req.produced_at.clone(),
        producer: PortableTranscriptProducer {
            name: req.producer.to_owned(),
            reader: READER.to_owned(),
        },
        coverage: PortableTranscriptCoverage {
            complete: omitted == 0,
            source_bytes,
            omitted_events: i64::try_from(omitted).unwrap_or(i64::MAX),
        },
        events,
        evidence,
    }
}

fn portable_event(
    event: SessionHistoryEvent,
    source_id: Option<String>,
) -> PortableTranscriptEvent {
    // The wire spelling of the kind, so the document says exactly what `session.history` says.
    let kind = serde_json::to_value(event.event.kind)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_else(|| "status".to_owned());
    PortableTranscriptEvent {
        seq: event.seq,
        ts: event.ts,
        event: PortableTranscriptEventEvent {
            kind,
            data: event.event.data,
        },
        source_id,
    }
}

/// The provider id for a compiled-in vendor — the same spelling the archive's `vendor` uses.
fn vendor_id(vendor: Vendor) -> &'static str {
    match vendor {
        Vendor::Claude => "claude",
        Vendor::Codex => "codex",
        Vendor::Gemini => "gemini",
    }
}

/// Every execution the events record: each `tool_call`/`tool_result` pair by `toolCallId`, and each
/// Codex native command completion by its own id. Oldest first, by where the execution began.
fn execution_evidence(events: &[PortableTranscriptEvent]) -> Vec<PortableExecutionEvidence> {
    let mut out: Vec<PortableExecutionEvidence> = Vec::new();
    let mut by_tool_call: HashMap<String, usize> = HashMap::new();
    for event in events {
        let Some(data) = event.event.data.as_ref() else {
            continue;
        };
        match event.event.kind.as_str() {
            "tool_call" => {
                let Some(id) = data.get("toolCallId").and_then(Value::as_str) else {
                    continue;
                };
                by_tool_call.insert(id.to_owned(), out.len());
                out.push(PortableExecutionEvidence {
                    execution_id: id.to_owned(),
                    source: "tool".to_owned(),
                    call_seq: Some(event.seq),
                    result_seq: None,
                    succeeded: None,
                });
            }
            "tool_result" => {
                let Some(id) = data.get("toolCallId").and_then(Value::as_str) else {
                    continue;
                };
                let verdict = Some(succeeded(data));
                match by_tool_call.get(id) {
                    Some(&at) if out[at].result_seq.is_none() => {
                        out[at].result_seq = Some(event.seq);
                        out[at].succeeded = verdict;
                    }
                    // A result whose call is outside the projection (dropped by the bound) is
                    // still evidence of an execution; it just has no call to point at.
                    _ => out.push(PortableExecutionEvidence {
                        execution_id: id.to_owned(),
                        source: "tool".to_owned(),
                        call_seq: None,
                        result_seq: Some(event.seq),
                        succeeded: verdict,
                    }),
                }
            }
            "status" => {
                if data.get("phase").and_then(Value::as_str) != Some("codex_command_completed") {
                    continue;
                }
                let Some(detail) = data.get("detail") else {
                    continue;
                };
                let Some(id) = detail.get("id").and_then(Value::as_str) else {
                    continue;
                };
                out.push(PortableExecutionEvidence {
                    execution_id: id.to_owned(),
                    source: "command".to_owned(),
                    call_seq: Some(event.seq),
                    result_seq: Some(event.seq),
                    succeeded: Some(succeeded(detail)),
                });
            }
            _ => {}
        }
    }
    out
}

/// The verdict rule `session_commits` applies, so evidence read from an archive agrees with
/// provenance read from the live transcript: an error flag, a non-zero exit code, or a
/// `Process exited with code N` line with `N != 0` is a failure; anything else succeeded.
fn succeeded(data: &Value) -> bool {
    if data.get("isError") == Some(&Value::Bool(true)) {
        return false;
    }
    if data
        .get("exitCode")
        .and_then(Value::as_i64)
        .is_some_and(|code| code != 0)
    {
        return false;
    }
    let output = data.get("output").and_then(Value::as_str).unwrap_or("");
    !output.lines().any(|line| {
        line.strip_prefix("Process exited with code ")
            .and_then(|code| code.trim().parse::<i64>().ok())
            .is_some_and(|code| code != 0)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write as _;

    fn req(revision: i64) -> PortableRequest<'static> {
        PortableRequest {
            session_id: "s-1",
            revision,
            produced_at: "2026-10-13T00:00:00.000Z".to_owned(),
            producer: "cadred test",
            max_bytes: None,
        }
    }

    fn write(dir: &Path, name: &str, lines: &[Value]) -> std::path::PathBuf {
        let path = dir.join(name);
        let mut file = std::fs::File::create(&path).expect("fixture");
        for line in lines {
            writeln!(file, "{line}").expect("fixture");
        }
        path
    }

    fn texts(doc: &PortableTranscript, kind: &str) -> Vec<String> {
        doc.events
            .iter()
            .filter(|e| e.event.kind == kind)
            .filter_map(|e| {
                e.event
                    .data
                    .as_ref()?
                    .get("text")?
                    .as_str()
                    .map(str::to_owned)
            })
            .collect()
    }

    /// The projection is the **reconstructed** thread: a rewind's abandoned draft is not in it,
    /// so a reader that never learns Claude's record graph still renders what was really sent.
    #[test]
    fn a_claude_projection_is_the_reconstructed_thread_without_rewound_drafts() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write(
            dir.path(),
            "s.jsonl",
            &[
                json!({ "type": "attachment", "uuid": "root", "parentUuid": null }),
                json!({ "type": "user", "uuid": "draft", "parentUuid": "root",
                    "timestamp": "2026-10-01T00:00:00.000Z",
                    "message": { "role": "user", "content": "first try" } }),
                json!({ "type": "user", "uuid": "sent", "parentUuid": "root",
                    "timestamp": "2026-10-01T00:00:01.000Z",
                    "message": { "role": "user", "content": "second try" } }),
                json!({ "type": "assistant", "uuid": "a1", "parentUuid": "sent",
                    "timestamp": "2026-10-01T00:00:02.000Z",
                    "message": { "role": "assistant", "content": [
                        { "type": "tool_use", "id": "t1", "name": "Bash",
                          "input": { "command": "git commit -m x" } } ] } }),
                json!({ "type": "user", "uuid": "r1", "parentUuid": "a1",
                    "timestamp": "2026-10-01T00:00:03.000Z",
                    "message": { "role": "user", "content": [
                        { "type": "tool_result", "tool_use_id": "t1",
                          "content": "[main abc1234] x", "is_error": false } ] } }),
            ],
        );
        let doc = build_portable_transcript(&path, Vendor::Claude, &req(1)).expect("a projection");
        assert_eq!(doc.format, "cadre.portable-transcript");
        assert_eq!(doc.version, 1);
        assert_eq!(doc.provider, "claude");
        assert_eq!(doc.revision, 1);
        assert_eq!(texts(&doc, "user_message"), vec!["second try"]);
        assert!(doc.coverage.complete);
        assert_eq!(doc.coverage.omitted_events, 0);
        // Stable source identity rides along: the Claude record uuid.
        let user = doc
            .events
            .iter()
            .find(|e| e.event.kind == "user_message")
            .expect("the sent prompt");
        assert_eq!(user.source_id.as_deref(), Some("sent"));
        // The tool call and its result are one execution, with a verdict.
        assert_eq!(doc.evidence.len(), 1, "{:?}", doc.evidence);
        let execution = &doc.evidence[0];
        assert_eq!(execution.execution_id, "t1");
        assert_eq!(execution.source, "tool");
        assert!(execution.call_seq.is_some() && execution.result_seq.is_some());
        assert_eq!(execution.succeeded, Some(true));
        // Its `seq`s are `session.history`'s: the same numbers a live page carries.
        let full = read_full(&path, Vendor::Claude).expect("full");
        let seqs: Vec<i64> = full.entries.iter().map(|e| e.event.seq).collect();
        assert_eq!(doc.events.iter().map(|e| e.seq).collect::<Vec<_>>(), seqs);
    }

    /// A Codex native command completion survives as a status event **and** as command evidence
    /// with its own exit verdict — what commit/PR attribution reads after the provider is gone.
    #[test]
    fn codex_command_completions_are_preserved_as_events_and_evidence() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write(
            dir.path(),
            "rollout.jsonl",
            &[
                json!({ "timestamp": "2026-10-01T00:00:00.000Z", "type": "session_meta",
                    "payload": { "id": "c-1", "cwd": "/repo", "originator": "cli" } }),
                json!({ "timestamp": "2026-10-01T00:00:01.000Z", "type": "event_msg",
                    "payload": { "type": "user_message", "message": "commit it" } }),
                json!({ "timestamp": "2026-10-01T00:00:02.000Z", "type": "event_msg",
                    "payload": { "type": "item_completed", "item": {
                        "type": "CommandExecution", "id": "exec-1",
                        "command": ["/bin/zsh", "-lc", "git commit -m x"],
                        "aggregated_output": "[main abc1234] x\n", "exit_code": 0,
                        "status": "completed" } } }),
                json!({ "timestamp": "2026-10-01T00:00:03.000Z", "type": "event_msg",
                    "payload": { "type": "item_completed", "item": {
                        "type": "CommandExecution", "id": "exec-2",
                        "command": ["/bin/zsh", "-lc", "git push"],
                        "aggregated_output": "rejected\n", "exit_code": 1,
                        "status": "failed" } } }),
            ],
        );
        let doc = build_portable_transcript(&path, Vendor::Codex, &req(3)).expect("a projection");
        assert_eq!(doc.provider, "codex");
        assert_eq!(doc.revision, 3);
        let completed: Vec<&PortableTranscriptEvent> = doc
            .events
            .iter()
            .filter(|e| {
                e.event
                    .data
                    .as_ref()
                    .and_then(|d| d.get("phase"))
                    .and_then(Value::as_str)
                    == Some("codex_command_completed")
            })
            .collect();
        assert_eq!(completed.len(), 2);
        assert_eq!(
            completed[0].event.data.as_ref().expect("data")["detail"]["output"],
            json!("[main abc1234] x\n")
        );
        let verdicts: Vec<(&str, &str, Option<bool>)> = doc
            .evidence
            .iter()
            .map(|e| (e.execution_id.as_str(), e.source.as_str(), e.succeeded))
            .collect();
        assert_eq!(
            verdicts,
            vec![
                ("exec-1", "command", Some(true)),
                ("exec-2", "command", Some(false))
            ]
        );
    }

    /// Over the bound, the **newest** events are kept and coverage says how many were dropped —
    /// a tail is never presented as the whole conversation.
    #[test]
    fn an_oversized_history_keeps_its_newest_events_and_says_it_is_partial() {
        let events: Vec<PortableTranscriptEvent> = (0..100)
            .map(|i| PortableTranscriptEvent {
                seq: i * 100,
                ts: "2026-10-01T00:00:00.000Z".to_owned(),
                event: PortableTranscriptEventEvent {
                    kind: "assistant_text".to_owned(),
                    data: Some(json!({ "text": format!("{i:0>200}") })),
                },
                source_id: None,
            })
            .collect();
        let mut small = req(1);
        small.max_bytes = Some(8 * 1024);
        let doc = assemble(events, "claude", 123, &small);
        assert!(!doc.coverage.complete);
        assert!(doc.coverage.omitted_events > 0);
        assert_eq!(
            doc.coverage.omitted_events + i64::try_from(doc.events.len()).expect("len"),
            100
        );
        assert_eq!(
            doc.events.last().expect("newest").seq,
            9900,
            "the newest event is kept"
        );
        assert!(serde_json::to_vec(&doc).expect("json").len() <= 8 * 1024);
    }

    /// Gemini has no transcript reader in this crate, so it gets no projection rather than one
    /// guessed through another vendor's parser.
    #[test]
    fn a_vendor_without_a_reader_gets_no_projection() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write(dir.path(), "g.jsonl", &[json!({ "anything": true })]);
        assert_eq!(
            build_portable_transcript(&path, Vendor::Gemini, &req(1)).err(),
            Some(HistoryError::UnsupportedVendor(Vendor::Gemini))
        );
    }
}
