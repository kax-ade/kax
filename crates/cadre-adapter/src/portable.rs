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
use std::sync::Arc;

use base64::Engine as _;
use cadre_protocol::generated::{
    AtifCadreRoot, AtifCadreRootProducer, AtifTrajectory, PortableExecutionEvidence,
    PortableTranscript, PortableTranscriptCoverage, PortableTranscriptEvent,
    PortableTranscriptEventEvent, SessionHistoryEvent, Vendor,
};
use serde_json::{json, Value};

use crate::atif::{Attachment, EventMedia};
#[cfg(test)]
use crate::history::read_full;
use crate::history::{read_full_with_media, HistoryError};
use crate::media::{MediaRole, RecordMedia};

/// The major version this build writes: 2, the ATIF trajectory. Mirrors
/// `PORTABLE_TRANSCRIPT_ATIF_VERSION`.
pub const PORTABLE_TRANSCRIPT_VERSION: i64 = 2;

/// Serialized size a projection is held under: 24 MiB, below the browser reader's 32 MB plaintext
/// ceiling (`MAX_ARCHIVE_PLAINTEXT_BYTES` in `packages/client/src/crypto/archive-reader.ts`), so a
/// projection this module writes is one that page will open.
pub const PORTABLE_MAX_BYTES: usize = 24 * 1024 * 1024;

/// Decoded bytes of images and files a projection carries, inside [`PORTABLE_MAX_BYTES`]: 8 MiB,
/// about 11 MB once base64-encoded, so the history keeps more than half of the document. Media is
/// spent newest first; what does not fit is listed as `over-budget` rather than dropped silently.
pub const PORTABLE_ASSET_BUDGET_BYTES: usize = 8 * 1024 * 1024;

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
    /// Override of [`PORTABLE_ASSET_BUDGET_BYTES`], for tests.
    pub asset_budget: Option<usize>,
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
    let (full, records) = read_full_with_media(path, vendor)?;
    let mut events: Vec<PortableTranscriptEvent> = full
        .entries
        .into_iter()
        .map(|entry| {
            let source_id = entry.record_id.or(entry.turn_id);
            portable_event(entry.event, source_id)
        })
        .collect();
    let media = gather_media(&mut events, records);
    Ok(assemble(
        events,
        &media,
        vendor_id(vendor),
        i64::try_from(source_bytes).unwrap_or(i64::MAX),
        req,
    ))
}

/// Put every image and file the transcript carries on the event it belongs to.
///
/// - **In band** — an image inside a tool result's `output` — is swapped for its token, so the
///   bytes travel once, in the bundle, and the event is restored exactly on read. Only base64 that
///   re-encodes to itself is swapped: anything else could not come back byte for byte, so it stays
///   where it is, which costs size and nothing else.
/// - **Out of band** goes on the record's `user_message` or `tool_result`. A user record that has
///   media and no message — a pasted image sent alone — gets a `user_message` of its own, with
///   empty text, marked synthetic, at the record's offset.
fn gather_media(
    events: &mut Vec<PortableTranscriptEvent>,
    records: Vec<RecordMedia>,
) -> EventMedia {
    let mut media = EventMedia::default();
    for event in events.iter_mut() {
        if event.event.kind != "tool_result" {
            continue;
        }
        let Some(Value::String(output)) =
            event.event.data.as_mut().and_then(|d| d.get_mut("output"))
        else {
            continue;
        };
        let mut swaps = Vec::new();
        let mut attachments = Vec::new();
        for image in crate::media::inband(output) {
            let Ok(blob) = image.content else { continue };
            if base64::engine::general_purpose::STANDARD.encode(&blob.bytes) != image.base64 {
                continue;
            }
            // An `output` that already holds this image's token, as text of its own, would have that
            // text "restored" into base64 on read. Leaving the image in band costs only its size.
            if output.contains(&crate::media::token(&blob.sha256)) {
                continue;
            }
            swaps.push((image.base64, blob.sha256.clone()));
            // Too large to keep is still swapped out: left in band it would be exactly the bytes the
            // bundle's budget exists to bound, inside the history, uncounted.
            let too_large = blob.bytes.len() > crate::media::MEDIA_ITEM_MAX_BYTES;
            attachments.push(Attachment {
                media_type: image.media_type,
                name: None,
                address: Some(blob.sha256.clone()),
                content: if too_large {
                    Err(crate::media::MissingReason::TooLarge)
                } else {
                    Ok(Arc::new(blob))
                },
                inband: true,
            });
        }
        if !swaps.is_empty() {
            *output = crate::media::tokenize(output, &swaps);
            media
                .by_seq
                .entry(event.seq)
                .or_default()
                .extend(attachments);
        }
    }
    for mut record in records {
        let items = std::mem::take(&mut record.items);
        for item in items {
            let wanted = match item.role {
                MediaRole::User => "user_message",
                MediaRole::ToolOutput => "tool_result",
            };
            let from = events
                .partition_point(|e| u64::try_from(e.seq).is_ok_and(|seq| seq < record.offset));
            let target = events[from..]
                .iter()
                .take_while(|e| record.holds(e.seq))
                .find(|e| e.event.kind == wanted)
                .map(|e| e.seq);
            let seq = match (target, item.role) {
                (Some(seq), _) => seq,
                (None, MediaRole::User) => {
                    let Ok(seq) = i64::try_from(record.offset) else {
                        continue;
                    };
                    if !media.synthetic.contains(&seq) {
                        if events.get(from).is_some_and(|e| e.seq == seq) {
                            // The offset is taken by an event of another kind; nothing to anchor on.
                            continue;
                        }
                        let ts = record
                            .ts
                            .clone()
                            .or_else(|| events.get(from).map(|e| e.ts.clone()))
                            .or_else(|| {
                                from.checked_sub(1)
                                    .and_then(|at| events.get(at))
                                    .map(|e| e.ts.clone())
                            });
                        let Some(ts) = ts else { continue };
                        events.insert(
                            from,
                            PortableTranscriptEvent {
                                seq,
                                ts,
                                event: PortableTranscriptEventEvent {
                                    kind: "user_message".to_owned(),
                                    data: Some(json!({ "text": "" })),
                                },
                                source_id: None,
                            },
                        );
                        media.synthetic.insert(seq);
                    }
                    seq
                }
                // A tool's media on a record whose event is not a result (an image generation with
                // no call id): there is no row to draw it on.
                (None, MediaRole::ToolOutput) => continue,
            };
            media.by_seq.entry(seq).or_default().push(Attachment {
                media_type: item.media_type,
                name: item.name,
                content: item.content,
                inband: false,
                address: None,
            });
        }
    }
    media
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
    media: &EventMedia,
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
    //
    // The media the kept events carry is in the document too, and is not in `weights`: its estimate
    // is taken off up front — at most the asset budget, base64-encoded — so the first cut is not one
    // the loop then has to walk back eighth by eighth.
    let asset_budget = req.asset_budget.unwrap_or(PORTABLE_ASSET_BUDGET_BYTES);
    let media_bytes: usize = {
        let mut seen = std::collections::HashSet::new();
        media
            .by_seq
            .values()
            .flatten()
            .filter_map(|a| a.content.as_ref().ok())
            .filter(|blob| seen.insert(blob.sha256.clone()))
            .map(|blob| blob.bytes.len())
            .sum()
    };
    let media_estimate = media_bytes.min(asset_budget) / 3 * 4;
    let mut budget = max.saturating_sub(max / 64).saturating_sub(media_estimate);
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
        let document = document(
            events[from..].to_vec(),
            media,
            provider,
            source_bytes,
            from,
            req,
        );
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
    media: &EventMedia,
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
        assets: None,
    };
    crate::atif::trajectory(
        events,
        root,
        req.session_id,
        media,
        req.asset_budget.unwrap_or(PORTABLE_ASSET_BUDGET_BYTES),
    )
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
    use std::collections::BTreeMap;
    use std::io::Write as _;

    fn req(revision: i64) -> PortableRequest<'static> {
        PortableRequest {
            session_id: "s-1",
            revision,
            produced_at: "2026-10-13T00:00:00.000Z".to_owned(),
            producer: "cadred test",
            max_bytes: None,
            asset_budget: None,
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
        let doc = assemble(events, &EventMedia::default(), "claude", 123, &small);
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
        let doc = assemble(events, &EventMedia::default(), "claude", 999, &small);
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
        let doc = assemble(events, &EventMedia::default(), "claude", 1, &small);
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
                // An event whose in-band image did not fit the asset budget comes back with that
                // image blanked, by design and declared; every other event must be exact.
                let blanked: std::collections::HashSet<i64> = records(&doc)
                    .iter()
                    .filter(|r| {
                        attachments_of(r)
                            .iter()
                            .any(|a| a["inband"] == json!(true) && a.get("missing").is_some())
                    })
                    .filter_map(|r| r["seq"].as_i64())
                    .collect();
                let keep = |e: &&PortableTranscriptEvent| !blanked.contains(&e.seq);
                let got: Vec<PortableTranscriptEvent> =
                    events(&doc).iter().filter(keep).cloned().collect();
                let expected: Vec<PortableTranscriptEvent> =
                    expected.iter().filter(keep).cloned().collect();
                eprintln!(
                    "{}: {} events, {} assets, {} blanked by the budget",
                    path.display(),
                    expected.len(),
                    doc.extra.cadre.assets.as_ref().map_or(0, BTreeMap::len),
                    blanked.len()
                );
                let first = got.iter().zip(&expected).position(|(a, b)| a != b);
                let excerpt = |e: &PortableTranscriptEvent| {
                    let text = serde_json::to_string(e).unwrap_or_default();
                    text.chars().take(600).collect::<String>()
                };
                if let Some(at) = first {
                    panic!(
                        "{}: event {at} differs\n got: {}\nwant: {}",
                        path.display(),
                        excerpt(&got[at]),
                        excerpt(&expected[at])
                    );
                }
                assert_eq!(got.len(), expected.len(), "{}", path.display());
            }
            // As a bundle on disk — `trajectory.json` and the `images/` its content parts name — so
            // Harbor's validator can check the image paths resolve too.
            let bundle = Path::new(&out).join(index.to_string());
            std::fs::create_dir_all(bundle.join("images")).expect("dir");
            let mut doc = doc;
            for (sha, asset) in doc.extra.cadre.assets.take().unwrap_or_default() {
                let ext = match asset.media_type.as_str() {
                    "image/png" => "png",
                    "image/jpeg" => "jpg",
                    "image/gif" => "gif",
                    "image/webp" => "webp",
                    _ => continue,
                };
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(&asset.data)
                    .expect("base64");
                std::fs::write(bundle.join("images").join(format!("{sha}.{ext}")), bytes)
                    .expect("image");
            }
            std::fs::write(
                bundle.join("trajectory.json"),
                serde_json::to_vec(&doc).expect("json"),
            )
            .expect("write");
        }
    }

    fn b64(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    fn attachments_of(record: &Value) -> Vec<Value> {
        record
            .get("attachments")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    }

    /// Every CADRE record the document holds, wherever ATIF put it.
    fn records(doc: &AtifTrajectory) -> Vec<Value> {
        let doc = serde_json::to_value(doc).expect("json");
        let mut out = Vec::new();
        for step in doc["steps"].as_array().expect("steps") {
            let mut take = |extra: &Value| {
                out.extend(
                    extra["cadre"]["events"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default(),
                );
            };
            take(&step["extra"]);
            for call in step["tool_calls"].as_array().into_iter().flatten() {
                take(&call["extra"]);
            }
            for result in step["observation"]["results"]
                .as_array()
                .into_iter()
                .flatten()
            {
                take(&result["extra"]);
            }
        }
        out
    }

    /// A Claude session with every kind of media it writes: a pasted image ("PASTED") beside a
    /// prompt, a screenshot a tool returned ("SCREENSHOT"), and an image sent alone ("ALONE").
    ///
    /// Checked in as bytes (`tests/fixtures/atif/media-claude.jsonl`, keys sorted) rather than built
    /// with `json!`: whether `serde_json` keeps insertion order depends on which crates the build
    /// unifies its features with, so a transcript written by `json!` is a different file under
    /// `-p cadre-adapter` than under `--workspace`, and the golden built from it differs too.
    fn claude_with_media(dir: &Path) -> std::path::PathBuf {
        let fixture =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/atif/media-claude.jsonl");
        let path = dir.join("media.jsonl");
        std::fs::copy(fixture, &path).expect("fixture");
        path
    }

    /// The bundle carries the three images once each, ATIF draws them where they belong, and the
    /// events a reader recovers are still exactly `session.history`'s — the screenshot's `output`
    /// included, byte for byte, after its base64 went to the bundle and came back.
    #[test]
    fn claude_media_travels_in_the_bundle_and_the_history_is_unchanged() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = claude_with_media(dir.path());
        let doc = build_portable_transcript(&path, Vendor::Claude, &req(1)).expect("a projection");

        let assets = doc.extra.cadre.assets.clone().expect("assets");
        let mut stored: Vec<Vec<u8>> = assets
            .values()
            .map(|asset| {
                base64::engine::general_purpose::STANDARD
                    .decode(&asset.data)
                    .expect("base64")
            })
            .collect();
        stored.sort();
        assert_eq!(
            stored,
            vec![
                b"ALONE".to_vec(),
                b"PASTED".to_vec(),
                b"SCREENSHOT".to_vec()
            ]
        );

        // The tool result's base64 is not in the document twice: the event carries a token.
        let text = serde_json::to_string(&doc).expect("json");
        assert_eq!(text.matches(&b64(b"SCREENSHOT")).count(), 1);
        assert!(text.contains("cadre-asset:sha256:"));

        // ATIF draws each image: the pasted one after the prompt's text, the screenshot after the
        // result's, the lone one as a user step of its own.
        let users: Vec<&cadre_protocol::generated::AtifStep> = doc
            .steps
            .iter()
            .filter(|s| s.source == AtifStepSource::User)
            .collect();
        assert_eq!(users.len(), 2);
        let first = users[0].message.as_ref().expect("message");
        assert_eq!(first[0], json!({ "type": "text", "text": "what is this?" }));
        assert_eq!(first[1]["type"], json!("image"));
        assert!(first[1]["source"]["path"]
            .as_str()
            .is_some_and(|p| p.starts_with("images/") && p.ends_with(".png")));
        let alone = users[1].message.as_ref().expect("message");
        assert_eq!(alone[1]["type"], json!("image"), "{alone}");
        let result = &doc
            .steps
            .iter()
            .find_map(|s| s.observation.as_ref())
            .expect("an observation")
            .results[0];
        let content = result.content.as_ref().expect("content");
        assert_eq!(content[1]["type"], json!("image"));

        // Each record names its media; the lone image's turn is the bundle's own.
        let all = records(&doc);
        let lone = all
            .iter()
            .find(|r| r["synthetic"] == json!(true))
            .expect("a synthetic turn");
        assert_eq!(lone["kind"], json!("user_message"));
        assert_eq!(attachments_of(lone)[0]["mediaType"], json!("image/png"));
        let inband: Vec<&Value> = all
            .iter()
            .flat_map(|r| r["attachments"].as_array().into_iter().flatten())
            .filter(|a| a["inband"] == json!(true))
            .collect();
        assert_eq!(inband.len(), 1);

        // And the history, recovered: exactly `session.history`'s events.
        let expected: Vec<PortableTranscriptEvent> = read_full(&path, Vendor::Claude)
            .expect("full")
            .entries
            .into_iter()
            .map(|entry| portable_event(entry.event, entry.record_id.or(entry.turn_id)))
            .collect();
        assert_eq!(events(&doc), expected);
    }

    /// The media golden: the projection of [`claude_with_media`] under a budget that keeps two of
    /// its three images, and the history it must recover to. `portable-transcript.test.ts` reads
    /// both with the production reader. Rewrite with `CADRE_UPDATE_GOLDEN=1`.
    #[test]
    fn the_media_golden_is_what_the_builder_writes() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = claude_with_media(dir.path());
        let mut budgeted = req(1);
        budgeted.asset_budget = Some(15);
        let doc =
            build_portable_transcript(&path, Vendor::Claude, &budgeted).expect("a projection");
        let history: Vec<PortableTranscriptEvent> = read_full(&path, Vendor::Claude)
            .expect("full")
            .entries
            .into_iter()
            .map(|entry| portable_event(entry.event, entry.record_id.or(entry.turn_id)))
            .collect();
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/atif");
        for (name, value) in [
            (
                "media-trajectory.json",
                serde_json::to_value(&doc).expect("json"),
            ),
            (
                "media-history.json",
                serde_json::to_value(&history).expect("json"),
            ),
        ] {
            let file = fixture.join(name);
            if std::env::var_os("CADRE_UPDATE_GOLDEN").is_some() {
                let text = serde_json::to_string_pretty(&value).expect("json");
                std::fs::write(&file, format!("{text}\n")).expect("write golden");
            }
            let golden: Value = serde_json::from_str(
                &std::fs::read_to_string(&file).expect("golden; set CADRE_UPDATE_GOLDEN=1"),
            )
            .expect("golden is JSON");
            assert_eq!(value, golden, "{name} changed; see the doc comment");
        }
    }

    /// Over the asset budget the **newest** media is kept, and what was not is still listed — with
    /// the reason, so a reader can say an image was here.
    #[test]
    fn media_over_the_budget_is_listed_not_dropped() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = claude_with_media(dir.path());
        let mut small = req(1);
        // Room for the newest image ("ALONE", 5 bytes) and the screenshot (10), not for "PASTED".
        small.asset_budget = Some(15);
        let doc = build_portable_transcript(&path, Vendor::Claude, &small).expect("a projection");
        let assets = doc.extra.cadre.assets.clone().expect("assets");
        assert_eq!(assets.len(), 2);
        let all = records(&doc);
        let missing: Vec<Value> = all
            .iter()
            .flat_map(attachments_of)
            .filter(|a| a.get("missing").is_some())
            .collect();
        assert_eq!(missing.len(), 1);
        assert_eq!(missing[0]["missing"], json!("over-budget"));
        assert_eq!(missing[0]["size"], json!(6));
        assert!(
            missing[0]["asset"].is_string(),
            "a missing blob still names its address"
        );
    }

    /// Codex: a tool's screenshot goes on its result, a generated image on the generation's result.
    #[test]
    fn codex_tool_and_generated_images_go_on_their_results() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write(
            dir.path(),
            "rollout.jsonl",
            &[
                json!({ "timestamp": "2026-10-01T00:00:00.000Z", "type": "session_meta",
                    "payload": { "id": "c-1", "cwd": "/repo", "originator": "cli" } }),
                json!({ "timestamp": "2026-10-01T00:00:01.000Z", "type": "response_item",
                    "payload": { "type": "custom_tool_call", "call_id": "c1", "name": "browser", "input": "{}" } }),
                json!({ "timestamp": "2026-10-01T00:00:02.000Z", "type": "response_item",
                    "payload": { "type": "custom_tool_call_output", "call_id": "c1",
                        "output": [{ "type": "input_text", "text": "shot" },
                                   { "type": "input_image", "image_url": format!("data:image/png;base64,{}", b64(b"SHOT")) }] } }),
            ],
        );
        let doc = build_portable_transcript(&path, Vendor::Codex, &req(1)).expect("a projection");
        let assets = doc.extra.cadre.assets.clone().expect("assets");
        assert_eq!(assets.len(), 1);
        let result_record = records(&doc)
            .into_iter()
            .find(|r| r["kind"] == json!("tool_result"))
            .expect("the result");
        let attachments = attachments_of(&result_record);
        assert_eq!(attachments.len(), 1);
        assert_eq!(attachments[0]["inband"], Value::Null, "out of band");
        // The event itself is unchanged: its marker is what `session.history` serves.
        let expected: Vec<PortableTranscriptEvent> = read_full(&path, Vendor::Codex)
            .expect("full")
            .entries
            .into_iter()
            .map(|entry| portable_event(entry.event, entry.record_id.or(entry.turn_id)))
            .collect();
        assert_eq!(events(&doc), expected);
    }

    /// A tool result's event, for the in-band cases.
    fn result_event(output: &str) -> PortableTranscriptEvent {
        PortableTranscriptEvent {
            seq: 10,
            ts: "2026-10-01T00:00:00.000Z".to_owned(),
            event: PortableTranscriptEventEvent {
                kind: "tool_result".to_owned(),
                data: Some(json!({ "toolCallId": "t1", "output": output, "isError": false })),
            },
            source_id: None,
        }
    }

    fn image_output(bytes: &[u8], text: &str) -> String {
        serde_json::to_string(&json!([
            { "type": "text", "text": text },
            { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": b64(bytes) } }
        ]))
        .expect("json")
    }

    /// An in-band image over the item ceiling leaves the history all the same — kept in band it would
    /// be the very bytes the budget bounds, uncounted — and is recorded `too-large`, with the address
    /// its token names.
    #[test]
    fn an_oversized_in_band_image_is_swapped_out_and_recorded() {
        let big = vec![7u8; crate::media::MEDIA_ITEM_MAX_BYTES + 1];
        let mut events = vec![result_event(&image_output(&big, "huge"))];
        let media = gather_media(&mut events, Vec::new());
        let output = events[0].event.data.as_ref().expect("data")["output"]
            .as_str()
            .expect("output")
            .to_owned();
        assert!(output.len() < 1024, "the base64 left the history");
        let attachment = &media.by_seq[&10][0];
        assert_eq!(
            attachment.content,
            Err(crate::media::MissingReason::TooLarge)
        );
        let address = attachment.address.clone().expect("an address");
        assert!(output.contains(&crate::media::token(&address)));
    }

    /// Text that already spells an image's token keeps the image in band: swapping it would make the
    /// reader "restore" the text into base64.
    #[test]
    fn an_output_already_holding_the_token_is_left_in_band() {
        let sha = crate::media::Blob::new(b"PIC".to_vec()).sha256;
        let output = image_output(b"PIC", &crate::media::token(&sha));
        let mut events = vec![result_event(&output)];
        let media = gather_media(&mut events, Vec::new());
        assert!(media.by_seq.is_empty());
        assert_eq!(
            events[0].event.data.as_ref().expect("data")["output"],
            json!(output)
        );
    }

    /// One blob mentioned under two types is stored once, under one, and every image part names that
    /// one — or an export would write a file no part points at.
    #[test]
    fn every_part_names_the_type_its_blob_is_stored_under() {
        let blob = Arc::new(crate::media::Blob::new(b"\x89PNG\r\n\x1a\nx".to_vec()));
        let mention = |seq: i64, media_type: &str| {
            (
                seq,
                vec![Attachment {
                    media_type: media_type.to_owned(),
                    name: None,
                    content: Ok(blob.clone()),
                    inband: false,
                    address: None,
                }],
            )
        };
        let user = |seq: i64| PortableTranscriptEvent {
            seq,
            ts: "2026-10-01T00:00:00.000Z".to_owned(),
            event: PortableTranscriptEventEvent {
                kind: "user_message".to_owned(),
                data: Some(json!({ "text": "t" })),
            },
            source_id: None,
        };
        let media = EventMedia {
            by_seq: [
                mention(1, "image/png"),
                mention(2, "application/octet-stream"),
            ]
            .into_iter()
            .collect(),
            synthetic: std::collections::HashSet::new(),
        };
        let doc = assemble(vec![user(1), user(2)], &media, "claude", 1, &req(1));
        let stored = &doc.extra.cadre.assets.as_ref().expect("assets")[&blob.sha256];
        let text = serde_json::to_string(&doc.steps).expect("json");
        // Whichever type was stored, no part may name a path of the other.
        match atif_extension_for_test(&stored.media_type) {
            Some(ext) => assert!(text.contains(&format!("images/{}.{ext}", blob.sha256))),
            None => assert!(!text.contains("images/"), "{text}"),
        }
    }

    fn atif_extension_for_test(media_type: &str) -> Option<&'static str> {
        match media_type {
            "image/png" => Some("png"),
            _ => None,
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
