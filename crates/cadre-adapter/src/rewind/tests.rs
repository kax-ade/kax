use std::path::{Path, PathBuf};
use std::sync::Arc;

use cadre_protocol::generated::Vendor;
use serde_json::{json, Value};

use super::*;
use crate::history::{FullTranscript, TranscriptEntry};
use crate::media::{Blob, MediaItem, MediaRole, MissingReason, RecordMedia};

fn entry(seq: i64, kind: EventKind, data: Value) -> TranscriptEntry {
    TranscriptEntry {
        event: SessionHistoryEvent {
            seq,
            ts: "2026-11-06T00:00:00.000Z".into(),
            event: SessionHistoryEventEvent {
                kind,
                data: Some(data),
            },
        },
        record_id: Some(format!("record-{seq}")),
        turn_id: Some(format!("turn-{seq}")),
    }
}

fn user(seq: i64, text: &str) -> TranscriptEntry {
    entry(seq, EventKind::UserMessage, json!({ "text": text }))
}

fn source(entries: Vec<TranscriptEntry>, media: Vec<RecordMedia>) -> PortableSource {
    PortableSource {
        full: FullTranscript {
            entries,
            thread_id: None,
        },
        media,
        facts: crate::facts::Facts::default(),
    }
}

fn at(seq: i64) -> Anchor {
    Anchor::Seq {
        seq,
        side: Side::User,
    }
}

fn image(bytes: &[u8]) -> MediaItem {
    MediaItem {
        role: MediaRole::User,
        media_type: "image/png".into(),
        name: None,
        content: Ok(Arc::new(Blob::new(bytes.to_vec()))),
    }
}

fn record(offset: u64, echo: bool, items: Vec<MediaItem>) -> RecordMedia {
    RecordMedia {
        offset,
        len: 10,
        ts: Some("2026-11-06T00:00:00.000Z".into()),
        items,
        echo,
    }
}

fn texts(recovery: &RecoveredInputs) -> Vec<&str> {
    recovery
        .inputs
        .iter()
        .map(|input| {
            input.event.event.data.as_ref().expect("data")["text"]
                .as_str()
                .expect("text")
        })
        .collect()
}

fn bytes(attachment: &RecoveredAttachment) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD
        .decode(&attachment.base64)
        .expect("base64")
}

#[test]
fn selected_cut_excludes_prior_context_and_keeps_events_and_native_cut_unchanged() {
    let data = json!({ "text": "edit me", "fullText": "<injected>rule</injected>edit me",
        "injected": [{ "kind": "instructions", "chars": 25 }], "userId": "alice",
        "pluginOrigin": { "id": "plugin" }, "custom": [1, 2] });
    let source = source(
        vec![
            user(10, "earlier"),
            entry(
                20,
                EventKind::AssistantText,
                json!({ "text": "old answer" }),
            ),
            entry(30, EventKind::UserMessage, data),
            entry(40, EventKind::ToolCall, json!({ "name": "Bash" })),
            user(50, "follow up"),
        ],
        vec![],
    );
    let original = source
        .full
        .entries
        .iter()
        .map(|e| e.event.clone())
        .collect::<Vec<_>>();
    let (cut, recovered) = recover_inputs(&source, &at(30)).expect("recovery");
    assert_eq!(cut.keep, 2);
    assert_eq!(cut.turns, 1);
    assert_eq!(cut.claude_entry.as_deref(), Some("record-20"));
    assert_eq!(cut.codex_turn.as_deref(), Some("turn-10"));
    assert_eq!(texts(&recovered), ["edit me", "follow up"]);
    assert_eq!(recovered.inputs[0].event, original[2]);
    assert_eq!(
        source
            .full
            .entries
            .iter()
            .map(|e| e.event.clone())
            .collect::<Vec<_>>(),
        original
    );
}

#[test]
fn canonical_anchor_requires_the_same_prompt_and_turn_counts() {
    let source = source(
        vec![user(10, "again"), user(20, "again"), user(30, "later")],
        vec![],
    );
    let anchor = Anchor::Prompt {
        text: " again ".into(),
        later_matches: 1,
        turns_after: Some(2),
        side: Side::User,
    };
    let (cut, recovered) = recover_inputs(&source, &anchor).expect("first occurrence");
    assert_eq!(cut.keep, 0);
    assert_eq!(recovered.inputs.len(), 3);
    assert!(recover_inputs(
        &source,
        &Anchor::Prompt {
            text: "again".into(),
            later_matches: 1,
            turns_after: Some(1),
            side: Side::User,
        }
    )
    .is_err());
}

#[test]
fn latest_assistant_missing_and_non_prompt_anchors_are_refused() {
    let source = source(
        vec![
            user(10, "go"),
            entry(20, EventKind::AssistantText, json!({ "text": "ok" })),
        ],
        vec![],
    );
    for anchor in [
        Anchor::Latest,
        Anchor::Seq {
            seq: 10,
            side: Side::Assistant,
        },
        Anchor::TurnsFromEnd {
            later_turns: 0,
            side: Side::Assistant,
        },
        at(20),
        at(999),
    ] {
        assert!(recover_inputs(&source, &anchor).is_err(), "{anchor:?}");
    }
}

#[test]
fn images_documents_duplicates_and_image_only_follow_ups_keep_their_order() {
    let mut document = image(b"PDF");
    document.media_type = "application/pdf".into();
    document.name = Some("notes.pdf".into());
    let source = source(
        vec![user(10, "prompt"), user(50, "later")],
        vec![
            record(10, false, vec![image(b"A"), document, image(b"A")]),
            record(30, false, vec![image(b"ALONE")]),
        ],
    );
    let (_, recovered) = recover_inputs(&source, &at(10)).expect("recovery");
    assert_eq!(texts(&recovered), ["prompt", "", "later"]);
    let attachments = &recovered.inputs[0].attachments;
    assert_eq!(
        attachments.iter().map(bytes).collect::<Vec<_>>(),
        [b"A".to_vec(), b"PDF".to_vec(), b"A".to_vec()]
    );
    assert_eq!(attachments[1].media_type, "application/pdf");
    assert_eq!(attachments[1].name.as_deref(), Some("notes.pdf"));
    assert_eq!(recovered.inputs[1].event.seq, 30);
    assert_eq!(bytes(&recovered.inputs[1].attachments[0]), b"ALONE");
}

#[test]
fn echo_deduplication_does_not_collapse_deliberately_repeated_images() {
    let source = source(
        vec![user(20, "two images")],
        vec![
            record(10, true, vec![image(b"A"), image(b"A")]),
            record(20, false, vec![image(b"A"), image(b"A")]),
        ],
    );
    let (_, recovered) = recover_inputs(&source, &at(20)).expect("recovery");
    assert_eq!(recovered.inputs.len(), 1);
    assert_eq!(recovered.inputs[0].attachments.len(), 2);
}

#[test]
fn unavailable_selected_or_later_user_media_refuses_the_whole_recovery() {
    for reason in [
        MissingReason::TooLarge,
        MissingReason::OverBudget,
        MissingReason::Unreadable,
        MissingReason::Remote,
        MissingReason::Malformed,
    ] {
        for offset in [10, 30] {
            let mut missing = image(b"unused");
            missing.content = Err(reason);
            let source = source(
                vec![user(10, "selected"), user(30, "later")],
                vec![record(offset, false, vec![missing])],
            );
            let error = recover_inputs(&source, &at(10)).expect_err("no partial recovery");
            assert!(error.contains(reason.as_str()), "{error}");
        }
    }
}

#[test]
fn unavailable_prior_context_and_tool_images_do_not_block_user_recovery() {
    let mut missing = image(b"unused");
    missing.content = Err(MissingReason::Unreadable);
    let mut tool = missing.clone();
    tool.role = MediaRole::ToolOutput;
    let source = source(
        vec![
            user(10, "prior"),
            user(30, "selected"),
            entry(
                50,
                EventKind::ToolResult,
                json!({ "output": "an inaccessible screenshot" }),
            ),
        ],
        vec![
            record(10, false, vec![missing]),
            record(50, false, vec![tool]),
        ],
    );
    let (_, recovered) = recover_inputs(&source, &at(30)).expect("recovery");
    assert_eq!(texts(&recovered), ["selected"]);
    assert!(recovered.inputs[0].attachments.is_empty());
}

#[test]
fn staged_paths_are_preserved_without_resolving_or_fetching_them() {
    let text =
        "review\n/tmp/missing/.cadre/attachments/image.png\nhttps://example.invalid/image.png";
    let source = source(vec![user(10, text)], vec![]);
    let (_, recovered) = recover_inputs(&source, &at(10)).expect("recovery");
    assert_eq!(texts(&recovered), [text]);
    assert!(recovered.inputs[0].attachments.is_empty());
}

#[test]
fn input_count_limit_accepts_boundary_and_never_truncates_a_follow_up() {
    for (count, accepted) in [
        (RECOVERY_MAX_INPUTS, true),
        (RECOVERY_MAX_INPUTS + 1, false),
    ] {
        let source = source(
            (0..count).map(|i| user(i as i64 * 10, "go")).collect(),
            vec![],
        );
        let result = recover_inputs(&source, &at(0));
        assert_eq!(result.is_ok(), accepted);
        if let Ok((_, recovered)) = result {
            assert_eq!(recovered.inputs.len(), count);
        }
    }
}

#[test]
fn attachment_count_limit_accepts_boundary_and_never_truncates_an_image() {
    for (count, accepted) in [
        (RECOVERY_MAX_ATTACHMENTS, true),
        (RECOVERY_MAX_ATTACHMENTS + 1, false),
    ] {
        let source = source(
            vec![user(10, "go")],
            vec![record(10, false, vec![image(b"A"); count])],
        );
        let result = recover_inputs(&source, &at(10));
        assert_eq!(result.is_ok(), accepted);
        if let Ok((_, recovered)) = result {
            assert_eq!(recovered.inputs[0].attachments.len(), count);
        }
    }
}

#[test]
fn text_limit_counts_unicode_characters_but_json_budget_counts_bytes() {
    let source = source(
        vec![user(10, &"語".repeat(RECOVERY_MAX_TEXT_CHARS))],
        vec![],
    );
    assert!(recover_inputs(&source, &at(10)).is_ok());
    let source = super::tests::source(
        vec![user(10, &"語".repeat(RECOVERY_MAX_TEXT_CHARS + 1))],
        vec![],
    );
    assert_eq!(
        recover_inputs(&source, &at(10)).expect_err("no text truncation"),
        TOO_LARGE
    );
}

#[test]
fn base64_expansion_and_repeated_blobs_count_against_the_whole_budget() {
    let source = source(
        vec![user(10, "go")],
        vec![record(
            10,
            false,
            vec![image(&vec![0; RECOVERY_MAX_BYTES / 2]); 2],
        )],
    );
    assert_eq!(
        recover_inputs(&source, &at(10)).expect_err("encoded bytes exceed ceiling"),
        TOO_LARGE
    );
}

#[test]
fn serialized_budget_includes_metadata_json_escapes_and_attachment_names() {
    let source = source(
        vec![entry(
            10,
            EventKind::UserMessage,
            json!({ "text": "go", "fullText": "\u{0001}".repeat(RECOVERY_MAX_BYTES / 4) }),
        )],
        vec![],
    );
    assert_eq!(
        recover_inputs(&source, &at(10)).expect_err("escaped metadata exceeds ceiling"),
        TOO_LARGE
    );
    let mut named = image(b"small");
    named.name = Some("\u{0001}".repeat(RECOVERY_MAX_BYTES / 4));
    let source = super::tests::source(vec![user(10, "go")], vec![record(10, false, vec![named])]);
    assert_eq!(
        recover_inputs(&source, &at(10)).expect_err("escaped name exceeds ceiling"),
        TOO_LARGE
    );
}

#[test]
fn exact_serialized_json_boundary_is_enforced_without_silent_trimming() {
    let mut source = source(
        vec![entry(
            10,
            EventKind::UserMessage,
            json!({ "text": "go", "metadata": "" }),
        )],
        vec![],
    );
    let (_, recovered) = recover_inputs(&source, &at(10)).expect("small recovery");
    let envelope = serde_json::to_vec(&recovered).expect("json").len();
    source.full.entries[0]
        .event
        .event
        .data
        .as_mut()
        .expect("data")["metadata"] = json!("x".repeat(RECOVERY_MAX_BYTES - envelope));
    let (_, recovered) = recover_inputs(&source, &at(10)).expect("exact ceiling");
    assert_eq!(
        serde_json::to_vec(&recovered).expect("json").len(),
        RECOVERY_MAX_BYTES
    );
    source.full.entries[0]
        .event
        .event
        .data
        .as_mut()
        .expect("data")["metadata"] = json!("x".repeat(RECOVERY_MAX_BYTES - envelope + 1));
    assert_eq!(
        recover_inputs(&source, &at(10)).expect_err("one byte beyond ceiling"),
        TOO_LARGE
    );
}

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/atif")
        .join(name)
}

#[test]
fn original_claude_fixture_recovers_inline_and_image_only_inputs_without_tool_media() {
    let source =
        crate::history::read_portable_source(&fixture("media-claude.jsonl"), Vendor::Claude)
            .expect("source");
    let seq = source
        .full
        .entries
        .iter()
        .find(|entry| entry.event.event.kind == EventKind::UserMessage)
        .expect("prompt")
        .event
        .seq;
    let (_, recovered) = recover_inputs(&source, &at(seq)).expect("recovery");
    assert_eq!(texts(&recovered), ["what is this?", ""]);
    let all = recovered
        .inputs
        .iter()
        .flat_map(|input| input.attachments.iter())
        .map(bytes)
        .collect::<Vec<_>>();
    assert_eq!(all, [b"PASTED".to_vec(), b"ALONE".to_vec()]);
}

#[test]
fn claude_canonical_dag_excludes_abandoned_prompt_and_its_missing_media() {
    let dir = tempfile::tempdir().expect("dir");
    let path = dir.path().join("dag.jsonl");
    let lines = [
        json!({ "type": "attachment", "uuid": "root", "parentUuid": null }),
        json!({ "type": "user", "uuid": "draft", "parentUuid": "root", "timestamp": "2026-11-06T00:00:00.000Z",
            "message": { "role": "user", "content": [{ "type": "text", "text": "abandoned" },
                { "type": "image", "source": { "type": "url", "url": "https://example.invalid/abandoned.png" } }] } }),
        json!({ "type": "user", "uuid": "sent", "parentUuid": "root", "timestamp": "2026-11-06T00:00:01.000Z",
            "message": { "role": "user", "content": "really sent" } }),
        json!({ "type": "assistant", "uuid": "answer", "parentUuid": "sent", "timestamp": "2026-11-06T00:00:02.000Z",
            "message": { "role": "assistant", "content": [{ "type": "text", "text": "okay" }] } }),
    ];
    std::fs::write(
        &path,
        lines
            .iter()
            .map(|line| format!("{line}\n"))
            .collect::<String>(),
    )
    .expect("fixture");
    let source = crate::history::read_portable_source(&path, Vendor::Claude).expect("source");
    assert!(
        source.media.is_empty(),
        "abandoned media was discarded with its DAG branch"
    );
    let seq = source
        .full
        .entries
        .iter()
        .find(|entry| entry.event.event.kind == EventKind::UserMessage)
        .expect("prompt")
        .event
        .seq;
    let (_, recovered) = recover_inputs(&source, &at(seq)).expect("canonical recovery");
    assert_eq!(texts(&recovered), ["really sent"]);
    assert!(recover_inputs(
        &source,
        &Anchor::Prompt {
            text: "abandoned".into(),
            later_matches: 0,
            turns_after: None,
            side: Side::User
        }
    )
    .is_err());
}

#[test]
fn codex_original_image_fixture_uses_echo_bytes_when_local_file_is_unavailable() {
    let dir = tempfile::tempdir().expect("dir");
    let path = dir.path().join("rollout.jsonl");
    let missing = serde_json::to_string(&dir.path().join("missing.png")).expect("escaped path");
    let text = std::fs::read_to_string(fixture("codex-user-image.jsonl"))
        .expect("fixture")
        .replace(
            "/tmp/codex-img-probe/swatch.png",
            &missing[1..missing.len() - 1],
        );
    std::fs::write(&path, &text).expect("fixture");
    let expected = text
        .split("data:image/png;base64,")
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .expect("image");
    let source = crate::history::read_portable_source(&path, Vendor::Codex).expect("source");
    let seq = source
        .full
        .entries
        .iter()
        .find(|entry| entry.event.event.kind == EventKind::UserMessage)
        .expect("prompt")
        .event
        .seq;
    let (_, recovered) = recover_inputs(&source, &at(seq)).expect("echo recovery");
    assert_eq!(recovered.inputs.len(), 1);
    assert_eq!(recovered.inputs[0].attachments.len(), 1);
    assert_eq!(recovered.inputs[0].attachments[0].base64, expected);
}

#[test]
fn media_only_record_with_an_occupied_seq_is_refused_instead_of_silently_omitted() {
    let source = source(
        vec![
            user(10, "selected"),
            entry(30, EventKind::Status, json!({ "phase": "vendor-note" })),
        ],
        vec![record(30, false, vec![image(b"MUST NOT DROP")])],
    );
    let error = recover_inputs(&source, &at(10)).expect_err("incomplete recovery");
    assert!(error.contains("could not be attached"), "{error}");
}

#[test]
fn unplaceable_echo_is_also_refused_after_the_selected_prompt() {
    let source = source(
        vec![
            user(10, "selected"),
            entry(20, EventKind::AssistantText, json!({ "text": "answer" })),
            entry(30, EventKind::ToolCall, json!({ "name": "Bash" })),
        ],
        vec![record(30, true, vec![image(b"ECHO WITHOUT A TURN")])],
    );
    let error = recover_inputs(&source, &at(10)).expect_err("incomplete echo recovery");
    assert!(error.contains("could not be attached"), "{error}");
}

#[test]
fn prior_unplaceable_media_is_outside_the_recovery() {
    let source = source(
        vec![
            entry(10, EventKind::Status, json!({ "phase": "vendor-note" })),
            user(30, "selected"),
        ],
        vec![record(10, false, vec![image(b"PRIOR")])],
    );
    let (_, recovered) = recover_inputs(&source, &at(30)).expect("only later inputs are recovered");
    assert_eq!(texts(&recovered), ["selected"]);
}

#[test]
fn extreme_anchor_counts_are_refused_without_overflowing() {
    let source = source(vec![user(10, "go")], vec![]);
    for anchor in [
        Anchor::Prompt {
            text: "go".into(),
            later_matches: usize::MAX,
            turns_after: None,
            side: Side::User,
        },
        Anchor::TurnsFromEnd {
            later_turns: usize::MAX,
            side: Side::User,
        },
    ] {
        assert!(recover_inputs(&source, &anchor).is_err(), "{anchor:?}");
    }
}

#[test]
fn encoded_bytes_that_fit_alone_are_refused_when_json_metadata_cannot_fit() {
    let source = source(
        vec![user(10, "go")],
        vec![record(
            10,
            false,
            vec![image(&vec![0; RECOVERY_MAX_BYTES / 4 * 3])],
        )],
    );
    assert_eq!(
        recover_inputs(&source, &at(10)).expect_err("base64 leaves no room for JSON"),
        TOO_LARGE
    );
}

#[test]
fn user_media_projection_metadata_is_bounded_even_before_the_selected_cut() {
    let mut named = image(b"A");
    named.name = Some("x".repeat(RECOVERY_MAX_BYTES));
    let source = source(
        vec![user(10, "prior"), user(30, "selected")],
        vec![record(10, false, vec![named])],
    );
    assert_eq!(
        recover_inputs(&source, &at(30))
            .expect_err("prior metadata is needed for echo disambiguation"),
        TOO_LARGE
    );
}

#[test]
fn oversized_tool_media_metadata_is_excluded_from_the_user_projection() {
    let mut tool = image(b"A");
    tool.role = MediaRole::ToolOutput;
    tool.name = Some("x".repeat(RECOVERY_MAX_BYTES + 1));
    let source = source(
        vec![user(10, "selected")],
        vec![record(30, false, vec![tool])],
    );
    let (_, recovered) = recover_inputs(&source, &at(10)).expect("tool media was never projected");
    assert_eq!(texts(&recovered), ["selected"]);
}

#[test]
fn excluded_history_projection_rejects_an_oversized_timestamp_before_copying() {
    let mut prior = entry(1, EventKind::AssistantText, json!({ "text": "excluded" }));
    prior.event.ts = "\u{0001}".repeat(RECOVERY_MAX_BYTES / 4);
    let source = source(vec![prior, user(10, "small prompt")], vec![]);
    assert_eq!(
        recover_inputs(&source, &at(10)).expect_err("excluded timestamp is unbounded"),
        TOO_LARGE
    );
}

#[test]
fn excluded_history_projection_rejects_excessive_event_positions() {
    let mut entries = (0..RECOVERY_MAX_BYTES / 10)
        .map(|seq| {
            let mut entry = entry(seq as i64, EventKind::Status, Value::Null);
            entry.event.ts.clear();
            entry
        })
        .collect::<Vec<_>>();
    let selected_seq = entries.len() as i64;
    entries.push(user(selected_seq, "small prompt"));
    let source = source(entries, vec![]);
    assert_eq!(
        recover_inputs(&source, &at(selected_seq)).expect_err("event skeleton is unbounded"),
        TOO_LARGE
    );
}
