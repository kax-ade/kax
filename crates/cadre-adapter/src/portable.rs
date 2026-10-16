//! The portable CADRE transcript: a session's reconstructed history as a provider-independent
//! document, sealed into its archive beside the vendor's own transcript.
//!
//! Since version 2 the document is an **ATIF trajectory** (`packages/protocol/src/atif.ts`,
//! generated here as [`AtifTrajectory`]): [`crate::atif`] maps the events onto steps, and this
//! module reads the events and bounds the result. Version 1 (`packages/protocol/src/portable-history.ts`)
//! is what archives sealed before it carry; the reader still reads it, and nothing writes it.
//!
//! This module is the one producer. It deliberately adds **no** reader of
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
    AtifCadreRoot, AtifCadreRootProducer, AtifTrajectory, PortableExecutionEvidence,
    PortableTranscript, PortableTranscriptCoverage, PortableTranscriptEvent,
    PortableTranscriptEventEvent, SessionHistoryEvent, Vendor,
};
use serde_json::Value;

use crate::history::{read_full, HistoryError};

/// The major version this build writes: 2, the ATIF trajectory. Mirrors
/// `PORTABLE_TRANSCRIPT_ATIF_VERSION`.
pub const PORTABLE_TRANSCRIPT_VERSION: i64 = 2;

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
) -> Result<AtifTrajectory, HistoryError> {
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
///
/// # The bound is on the **document**, not on the events
///
/// An earlier version reserved a fixed eighth of the budget for the envelope and the evidence list and
/// bounded only the events. It was wrong, and the review that found it was right about the mechanism:
/// execution evidence is *derived* from the kept events and can be worth a large fraction of them —
/// every tool call is a record, and its `executionId` is repeated in the events — so nothing bounded
/// what the reserve was spent on, and the serialized document could cross [`PORTABLE_MAX_BYTES`] and
/// with it the browser reader's ceiling.
///
/// So the loop measures the real thing. It starts from an events-only estimate, serializes the whole
/// document, and trims more history while it does not fit. One pass in the ordinary case, and the
/// shrink factor bounds the rest at a handful of serializations on a session long enough to need one
/// — at finalize, once.
fn assemble(
    events: Vec<PortableTranscriptEvent>,
    provider: &str,
    source_bytes: i64,
    req: &PortableRequest<'_>,
) -> AtifTrajectory {
    let max = req.max_bytes.unwrap_or(PORTABLE_MAX_BYTES);
    let weights: Vec<usize> = events
        .iter()
        .map(|event| serde_json::to_vec(event).map_or(0, |bytes| bytes.len() + 1))
        .collect();
    // The events-only estimate starts slightly under the ceiling, so a document that only just fits
    // is not one that fits by nothing. Each unsatisfied pass **shrinks the estimate** and recomputes
    // the cut from it, which is what converges: keeping fewer events cannot grow the evidence
    // derived from them, so the measurement is monotone in `budget` and the loop terminates.
    let mut budget = max.saturating_sub(max / 64);
    let mut shrinks = 0usize;
    loop {
        let mut used = 0usize;
        let mut from = events.len();
        while from > 0 {
            let weight = weights[from - 1];
            if used + weight > budget {
                break;
            }
            used += weight;
            from -= 1;
        }
        let document = document(events[from..].to_vec(), provider, source_bytes, from, req);
        let measured = serde_json::to_vec(&document).map_or(usize::MAX, |bytes| bytes.len());
        // Keeping **no** event ends the loop whatever the measurement says: nothing is left to give
        // up, and a document whose envelope alone exceeds the ceiling is the one case this cannot
        // satisfy. `finalize` does not care — the raw transcript is the archive either way.
        //
        // That is `from == events.len()`, not `from == 0`. `from == 0` is the opposite — every event
        // kept — and an earlier version stopped there, returning an oversized document whenever the
        // events-only estimate fitted but the whole document did not. ATIF made that common: each
        // event becomes a step, and a step costs more than the event's own bytes.
        if measured <= max || from == events.len() {
            return document;
        }
        budget -= (budget / 8).max(1);
        shrinks += 1;
        // A leash rather than a proof: the sequence is strictly decreasing and bounded below by 0, so
        // it converges on its own, and 256 halvings from any usable ceiling is a document holding
        // nothing but its envelope.
        if shrinks > 256 {
            return document;
        }
    }
}

/// The document as it is serialized, given the events that were kept.
fn document(
    events: Vec<PortableTranscriptEvent>,
    provider: &str,
    source_bytes: i64,
    omitted: usize,
    req: &PortableRequest<'_>,
) -> AtifTrajectory {
    let evidence = execution_evidence(&events);
    let root = AtifCadreRoot {
        format: PortableTranscript::FORMAT.to_owned(),
        version: PORTABLE_TRANSCRIPT_VERSION,
        provider: provider.to_owned(),
        revision: req.revision,
        produced_at: req.produced_at.clone(),
        producer: AtifCadreRootProducer {
            name: req.producer.to_owned(),
            reader: READER.to_owned(),
        },
        coverage: PortableTranscriptCoverage {
            complete: omitted == 0,
            source_bytes,
            omitted_events: i64::try_from(omitted).unwrap_or(i64::MAX),
        },
        evidence,
    };
    crate::atif::trajectory(events, root, req.session_id)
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
    use cadre_protocol::generated::AtifStepSource;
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

    /// The events a reader recovers from the trajectory.
    fn events(doc: &AtifTrajectory) -> Vec<PortableTranscriptEvent> {
        crate::atif::recover(doc)
    }

    fn texts(events: &[PortableTranscriptEvent], kind: &str) -> Vec<String> {
        events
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
        assert_eq!(doc.schema_version, "ATIF-v1.7");
        assert_eq!(doc.session_id.as_deref(), Some("s-1"));
        assert_eq!(doc.agent.name, "claude-code");
        let root = &doc.extra.cadre;
        assert_eq!(root.format, "cadre.portable-transcript");
        assert_eq!(root.version, 2);
        assert_eq!(root.provider, "claude");
        assert_eq!(root.revision, 1);
        let recovered = events(&doc);
        assert_eq!(texts(&recovered, "user_message"), vec!["second try"]);
        assert!(root.coverage.complete);
        assert_eq!(root.coverage.omitted_events, 0);
        assert_eq!(
            doc.notes, None,
            "a complete projection has nothing to explain"
        );
        // Stable source identity rides along: the Claude record uuid.
        let user = recovered
            .iter()
            .find(|e| e.event.kind == "user_message")
            .expect("the sent prompt");
        assert_eq!(user.source_id.as_deref(), Some("sent"));
        // The tool call and its result are one execution, with a verdict.
        assert_eq!(root.evidence.len(), 1, "{:?}", root.evidence);
        let execution = &root.evidence[0];
        assert_eq!(execution.execution_id, "t1");
        assert_eq!(execution.source, "tool");
        assert!(execution.call_seq.is_some() && execution.result_seq.is_some());
        assert_eq!(execution.succeeded, Some(true));
        // In ATIF terms: the prompt is a user step, and the call and its result one agent step.
        assert_eq!(
            doc.steps.iter().map(|s| s.source).collect::<Vec<_>>(),
            vec![AtifStepSource::User, AtifStepSource::Agent]
        );
        assert_eq!(doc.steps[0].message, Some(json!("second try")));
        let call = &doc.steps[1].tool_calls.as_ref().expect("calls")[0];
        assert_eq!(call.tool_call_id, "t1");
        assert_eq!(call.function_name, "Bash");
        assert_eq!(call.arguments["command"], json!("git commit -m x"));
        let result = &doc.steps[1]
            .observation
            .as_ref()
            .expect("observation")
            .results[0];
        assert_eq!(result.source_call_id.as_deref(), Some("t1"));
        assert_eq!(result.content, Some(json!("[main abc1234] x")));
        // And losslessly: the events a reader recovers are exactly `session.history`'s, `seq`s and
        // all — the same numbers a live page carries.
        let full = read_full(&path, Vendor::Claude).expect("full");
        let expected: Vec<PortableTranscriptEvent> = full
            .entries
            .into_iter()
            .map(|entry| portable_event(entry.event, entry.record_id.or(entry.turn_id)))
            .collect();
        assert_eq!(recovered, expected);
    }

    /// A Codex native command completion survives as the tool call and result it is drawn as, **and**
    /// as execution evidence with its own exit verdict -- what commit/PR attribution reads after the
    /// provider is gone.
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
        let root = &doc.extra.cadre;
        assert_eq!(root.provider, "codex");
        assert_eq!(doc.agent.name, "codex");
        assert_eq!(root.revision, 3);
        let recovered = events(&doc);
        let results: Vec<&PortableTranscriptEvent> = recovered
            .iter()
            .filter(|e| e.event.kind == "tool_result")
            .collect();
        assert_eq!(results.len(), 2);
        assert_eq!(
            results[0].event.data.as_ref().expect("data")["output"],
            json!("[main abc1234] x\n")
        );
        let verdicts: Vec<(&str, &str, Option<bool>)> = root
            .evidence
            .iter()
            .map(|e| (e.execution_id.as_str(), e.source.as_str(), e.succeeded))
            .collect();
        assert_eq!(
            verdicts,
            vec![
                ("exec-1", "tool", Some(true)),
                ("exec-2", "tool", Some(false))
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
        let coverage = &doc.extra.cadre.coverage;
        let recovered = super::tests::events(&doc);
        assert!(!coverage.complete);
        assert!(coverage.omitted_events > 0);
        assert_eq!(
            coverage.omitted_events + i64::try_from(recovered.len()).expect("len"),
            100
        );
        assert_eq!(
            recovered.last().expect("newest").seq,
            9900,
            "the newest event is kept"
        );
        // An ATIF-only reader is told too, in the one member it has for it.
        assert!(doc
            .notes
            .as_deref()
            .is_some_and(|notes| notes.contains(&coverage.omitted_events.to_string())));
        assert!(serde_json::to_vec(&doc).expect("json").len() <= 8 * 1024);
    }

    /// **The bound is on the serialized document, evidence included.**
    ///
    /// Execution evidence is derived from the kept events and is not free: every tool call becomes a
    /// record carrying the same `toolCallId` again. The first version bounded the events alone and
    /// reserved a fixed eighth for everything else, and this case is what falsifies it — 400 tool
    /// calls with long ids and results, whose evidence alone is several times the reserve.
    #[test]
    fn execution_evidence_is_inside_the_size_bound() {
        let events: Vec<PortableTranscriptEvent> = (0..400)
            .map(|i| PortableTranscriptEvent {
                seq: i * 10,
                ts: "2026-10-01T00:00:00.000Z".to_owned(),
                event: PortableTranscriptEventEvent {
                    // Alternating call and result, so every pair becomes one evidence record that
                    // repeats the id and carries a verdict.
                    kind: if i % 2 == 0 {
                        "tool_call"
                    } else {
                        "tool_result"
                    }
                    .to_owned(),
                    data: Some(json!({
                        "toolCallId": format!("call-{i:0>64}"),
                        "output": "x".repeat(2048),
                    })),
                },
                source_id: None,
            })
            .collect();
        let mut small = req(1);
        small.max_bytes = Some(32 * 1024);
        let doc = assemble(events, "claude", 999, &small);
        let root = &doc.extra.cadre;
        let recovered = super::tests::events(&doc);

        let measured = serde_json::to_vec(&doc).expect("json").len();
        assert!(
            measured <= 32 * 1024,
            "the document measured {measured} bytes against a 32 KiB bound, with {} events and \
             {} evidence records",
            recovered.len(),
            root.evidence.len()
        );
        assert!(
            !root.coverage.complete,
            "a bounded document dropped history"
        );
        assert!(
            !root.evidence.is_empty(),
            "the case is vacuous unless evidence was actually produced"
        );
        assert_eq!(
            recovered.last().expect("newest").seq,
            3990,
            "the newest event is kept"
        );
    }

    /// **The bound holds when the events fit and the steps around them do not.** Sixty data-less
    /// status events weigh about half the bound as events, but each becomes a system step, and the
    /// whole document is well over it. Keeping every event must not end the loop.
    #[test]
    fn step_overhead_is_inside_the_size_bound() {
        let events: Vec<PortableTranscriptEvent> = (0..60)
            .map(|i| PortableTranscriptEvent {
                seq: i,
                ts: "2026-10-01T00:00:00.000Z".to_owned(),
                event: PortableTranscriptEventEvent {
                    kind: "status".to_owned(),
                    data: None,
                },
                source_id: None,
            })
            .collect();
        let mut small = req(1);
        small.max_bytes = Some(8 * 1024);
        let doc = assemble(events, "claude", 1, &small);
        let measured = serde_json::to_vec(&doc).expect("json").len();
        assert!(measured <= 8 * 1024, "measured {measured} bytes");
        assert!(!doc.extra.cadre.coverage.complete);
        assert_eq!(super::tests::events(&doc).last().expect("newest").seq, 59);
    }

    /// A probe over real transcripts, run by hand: every file named in `CADRE_ATIF_PROBE`
    /// (`vendor:path`, comma-separated) must round-trip exactly, and its trajectory is written to
    /// `CADRE_ATIF_PROBE_OUT` (a directory) for Harbor's validator to check.
    #[test]
    #[ignore = "reads real transcripts named in CADRE_ATIF_PROBE"]
    fn real_transcripts_round_trip() {
        let probe = std::env::var("CADRE_ATIF_PROBE").expect("CADRE_ATIF_PROBE");
        let out = std::env::var("CADRE_ATIF_PROBE_OUT").expect("CADRE_ATIF_PROBE_OUT");
        for (index, item) in probe.split(',').enumerate() {
            let (vendor, path) = item.split_once(':').expect("vendor:path");
            let vendor = match vendor {
                "claude" => Vendor::Claude,
                "codex" => Vendor::Codex,
                other => panic!("vendor {other}"),
            };
            let path = Path::new(path);
            let doc = build_portable_transcript(path, vendor, &req(1)).expect("a projection");
            let expected: Vec<PortableTranscriptEvent> = read_full(path, vendor)
                .expect("full")
                .entries
                .into_iter()
                .map(|entry| portable_event(entry.event, entry.record_id.or(entry.turn_id)))
                .collect();
            if doc.extra.cadre.coverage.complete {
                assert_eq!(events(&doc), expected, "{}", path.display());
            }
            std::fs::write(
                Path::new(&out).join(format!("{index}.json")),
                serde_json::to_vec(&doc).expect("json"),
            )
            .expect("write");
        }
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
