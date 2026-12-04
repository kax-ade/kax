//! `mirror/transcript.ts` — the vocabulary the two read-only transcript normalizers share.
//!
//! Both used to end with "emit the raw JSONL line as `transcript_line`" for any record they could
//! not classify, and the client renders that verbatim — so a record type the vendor added after we
//! last looked became a wall of JSON in a human's conversation. The rule here is the opposite: an
//! unclassified record is **dropped**, its type is reported once, and the raw text is reachable
//! only behind a debug flag.
//!
//! # A mirrored transcript names no principal for the human who typed
//!
//! The vendor files record no identity for them, so a mirrored `user_message` carries **no
//! `userId` and no `name` at all**. This used to stamp a `{userId: "human", name: "human"}`
//! placeholder, and that fabricated id was worse than the gap it filled: a client decides which
//! side of the transcript a turn belongs on by comparing the author against the reader's own id, an
//! invented id matches nobody, and so the reader's *own* words — typed into their *own* terminal,
//! moments earlier — came back drawn as a stranger's, labelled "human".
//!
//! The absence is the truth, and it is a fact a client can act on: an unattributed turn in a
//! conversation CADRE is not executing, on the machine the GUI runs on, was typed by the person
//! reading it; one mirrored from another machine was not. Neither conclusion is available once an
//! identity has been made up.

use std::collections::HashSet;
use std::sync::Mutex;

use cadre_protocol::generated::EventKind;
use serde_json::{json, Value};

use super::human_input::{HumanInput, InjectionKind};
use crate::types::NormalizedEvent;

/// Called for every dropped record or block, with its type.
pub type UnknownReporter = Box<dyn Fn(&str) + Send + Sync>;

/// How a normalizer treats what it could not classify.
#[derive(Default)]
pub struct TranscriptNormalizeOptions {
    /// Debug escape hatch: emit the raw JSONL text as a `transcript_line` for whole records the
    /// normalizer cannot classify, as the mirror did unconditionally before. Off by default — raw
    /// JSON in a transcript is the bug, not the feature. It does **not** apply to an unknown
    /// *block* inside a record that was classified; those are only reported.
    pub raw_unknown_lines: bool,
    /// Called for every dropped record or block, with its type.
    ///
    /// `None` warns once per type for the life of the process; a caller's own hook is invoked on
    /// each occurrence (which is what makes it useful for counting) and must not panic — it runs
    /// inside the tail adapter's pump.
    pub on_unknown: Option<UnknownReporter>,
}

impl std::fmt::Debug for TranscriptNormalizeOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TranscriptNormalizeOptions")
            .field("raw_unknown_lines", &self.raw_unknown_lines)
            .field("on_unknown", &self.on_unknown.is_some())
            .finish()
    }
}

impl TranscriptNormalizeOptions {
    #[must_use]
    pub fn raw(raw_unknown_lines: bool) -> Self {
        Self {
            raw_unknown_lines,
            on_unknown: None,
        }
    }

    /// Replace the reporter. Tests use it to *count* drops, which the warn-once default cannot do.
    #[must_use]
    pub fn with_reporter(mut self, on_unknown: impl Fn(&str) + Send + Sync + 'static) -> Self {
        self.on_unknown = Some(Box::new(on_unknown));
        self
    }
}

/// Turns one user-turn payload into the event it should actually be.
///
/// Both vendors record the *whole* content of a user turn — everything the model received — and
/// both inject material into it that the human never wrote. Three outcomes:
///
/// - **all human** → the `user_message` this always emitted, unchanged on the wire;
/// - **human text plus injections** → the same `user_message`, but `text` is what the person typed,
///   with `fullText` carrying the payload verbatim and `injected` naming what was removed. Nothing
///   is dropped; the client renders `text` as the bubble and `fullText` behind a toggle;
/// - **no human text at all** → a `status` aside phased by the injection that filled it
///   (`task_notification`, `interrupted`, …), with the payload in `detail`. It was never speech,
///   and a completion notice drawn as a right-aligned human bubble is the bug this fixes.
///
/// A payload that is blank to begin with yields nothing at all — there is no event to attribute.
/// Anything else always produces an event, so no path here can drop what the model was sent.
#[must_use]
pub fn human_turn(full: &str, extract: impl Fn(&str) -> HumanInput) -> Vec<NormalizedEvent> {
    if full.trim().is_empty() {
        return Vec::new();
    }
    let HumanInput { text, injected } = extract(full);
    if text.is_empty() {
        // `injected_input` is unreachable today — an emptied payload always matched a rule — but
        // the fallback is the difference between an unforeseen vendor form becoming an unnamed
        // aside and it vanishing off the wire entirely.
        let phase = injected
            .first()
            .map_or("injected_input", |s| s.kind.as_str());
        let mut data = json!({ "phase": phase, "detail": full });
        // A task notification is the end of a background shell's or an async subagent's life, and
        // the one record naming the call it closes. Parsed here, once, so no client re-reads the
        // XML (`super::task_notification`). Only for that phase: a `<status>` tag inside some other
        // injection is not a task's status.
        if phase == InjectionKind::TaskNotification.as_str() {
            if let Some(task) = super::task_notification::task_notification_fields(full) {
                data["task"] = task;
            }
        }
        return vec![NormalizedEvent::new(EventKind::Status, data)];
    }
    // `text == full` rather than an empty `injected`: a slash command is *rewritten* to the line
    // the human typed without any of it being injected context, and the markup it replaced still
    // has to reach the wire.
    if text == full {
        return vec![NormalizedEvent::new(
            EventKind::UserMessage,
            json!({ "text": text }),
        )];
    }
    vec![NormalizedEvent::new(
        EventKind::UserMessage,
        json!({
            "text": text,
            "fullText": full,
            "injected": injected
                .iter()
                .map(|s| json!({ "kind": s.kind.as_str(), "chars": s.chars }))
                .collect::<Vec<_>>(),
        }),
    )]
}

/// Add media carried by a vendor's user-content item without changing the shared text/injection rules.
pub fn human_turn_with_attachments(
    full: &str,
    extract: impl Fn(&str) -> HumanInput,
    attachments: Option<serde_json::Value>,
) -> Vec<NormalizedEvent> {
    if full.trim().is_empty() {
        return attachments.map_or_else(Vec::new, |attachments| {
            vec![NormalizedEvent::new(
                EventKind::UserMessage,
                json!({ "text": "", "attachments": attachments }),
            )]
        });
    }
    let mut events = human_turn(full, extract);
    if let Some(attachments) = attachments {
        for event in &mut events {
            if event.kind == EventKind::UserMessage {
                if let Some(data) = event.data.as_object_mut() {
                    data.insert("attachments".into(), attachments.clone());
                }
            }
        }
    }
    events
}

/// When the vendor says one transcript record happened, as an RFC 3339 UTC instant — or `None` when
/// the record carries nothing this build can read as one.
///
/// **Both vendors write it under the same key.** A Claude record's `timestamp` sits at the top
/// level beside `type`; a Codex rollout line is `{ timestamp, type, payload }`. Measured over 40
/// real transcripts per vendor: 3,083/3,083 Claude `user` records, 5,697/5,697 Claude `assistant`
/// records and 1,271/1,271 Codex records carried one, all in the 24-character `…Z` form. Claude's
/// seven metadata types (`mode`, `last-prompt`, `ai-title`, …) carry none — all seven are records
/// this crate drops anyway.
///
/// **Parsed rather than copied, and that is the whole point of the function.** `SessionEventMsg.ts`
/// is a validated RFC 3339 instant (`Timestamp` in `packages/protocol/src/primitives.ts`), so a
/// record whose `timestamp` is `"last tuesday"`, a number, or an empty string has to be recognised
/// as unusable *here* — where the answer is simply "no stamp, ask the clock" — rather than reaching
/// the wire and being refused where nothing can fall back. Degrading, never dropping: the event
/// itself is unaffected either way.
///
/// **Canonicalized to UTC millis**, which is the shape [`crate`]'s consumer already emits for its
/// own clock, so nothing downstream has to cope with two spellings of the same instant. An offset
/// form (`+08:00`) names a real instant and is kept as that instant; the reader's own zone is
/// applied in the UI, by the UI (#447).
///
/// `SessionEvent`'s Zod `Timestamp` and the browser's `vendorTimestamp` both refuse leap seconds.
/// The live tail falls back to its clock for those records.
#[must_use]
pub fn vendor_timestamp(rec: &Value) -> Option<String> {
    ["timestamp", "created_at"].into_iter().find_map(|field| {
        let raw = rec.get(field)?.as_str()?;
        crate::timestamps::VendorTimestamp::parse(raw)?.mirror_timestamp()
    })
}

/// Say that every event a record produced happened at that record's instant.
///
/// One record, one instant, however many events came out of it: an assistant record holding text
/// beside a tool call is one thing the vendor timed once, and letting its blocks disagree would
/// invent an ordering the file does not record.
///
/// A no-op when there is no stamp, which is what leaves a live adapter's arrival time alone.
#[must_use]
pub fn stamped(events: Vec<NormalizedEvent>, occurred_at: Option<String>) -> Vec<NormalizedEvent> {
    let Some(at) = occurred_at else { return events };
    events
        .into_iter()
        .map(|event| event.at(Some(at.clone())))
        .collect()
}

/// Report an unrecognized record type **once per process**, not once per record: a transcript holds
/// thousands of lines of any given type, and dropping silently would make a *new* vendor record
/// type invisible.
fn warn_once(scope: &str, kind: &str) {
    static WARNED: Mutex<Option<HashSet<String>>> = Mutex::new(None);
    let id = format!("{scope} {kind}");
    let mut guard = WARNED
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let seen = guard.get_or_insert_with(HashSet::new);
    if seen.insert(id) {
        eprintln!(
            "[cadre/adapter] {scope}: unrecognized transcript record type {kind:?} (dropped)"
        );
    }
}

/// Report something the normalizer had to drop. Used for whole records and for unknown *blocks*
/// inside a record it did classify — a vendor adding, say, a new assistant content block should not
/// disappear from mirrors in silence.
pub fn report_unknown(scope: &str, kind: &str, opts: &TranscriptNormalizeOptions) {
    match &opts.on_unknown {
        Some(hook) => hook(kind),
        None => warn_once(scope, kind),
    }
}

/// Drop an unclassifiable record (reporting its type), or keep it raw under `raw_unknown_lines`.
#[must_use]
pub fn unclassified_record(
    scope: &str,
    line: &str,
    kind: &str,
    opts: &TranscriptNormalizeOptions,
    parsed: Option<&Value>,
) -> Vec<NormalizedEvent> {
    report_unknown(scope, kind, opts);
    if !opts.raw_unknown_lines {
        return Vec::new();
    }
    let data = match parsed {
        Some(value) => json!({ "raw": line, "parsed": value }),
        None => json!({ "raw": line }),
    };
    vec![NormalizedEvent::new(EventKind::TranscriptLine, data)]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mirror::human_input::extract_claude_human_input;

    #[test]
    fn vendor_timestamp_keeps_utc_rollover_and_legacy_offset_spellings() {
        for (raw, expected) in [
            (
                "0000-01-01T00:00:00+00:01",
                Some("-0001-12-31T23:59:00.000Z"),
            ),
            (
                "9999-12-31 23:59:59.999999999999−00:01",
                Some("+10000-01-01T00:00:59.999Z"),
            ),
            ("1970-01-01x00:00:00Z", None),
        ] {
            assert_eq!(
                vendor_timestamp(&json!({"timestamp": raw})).as_deref(),
                expected
            );
        }
        assert_eq!(
            vendor_timestamp(&json!({
                "timestamp": null,
                "created_at": "2026-12-04T17:29:46Z"
            }))
            .as_deref(),
            Some("2026-12-04T17:29:46.000Z")
        );
        assert_eq!(
            vendor_timestamp(&json!({
                "timestamp": "not-a-timestamp",
                "created_at": "2026-12-04T17:29:46Z"
            }))
            .as_deref(),
            Some("2026-12-04T17:29:46.000Z")
        );
    }

    #[test]
    fn a_blank_payload_produces_nothing_at_all() {
        assert!(human_turn("   \n ", extract_claude_human_input).is_empty());
    }

    #[test]
    fn an_all_human_turn_carries_no_full_text() {
        // `text === full` is the signal that there is no second half. Carrying one anyway would
        // double every ordinary turn on the wire.
        let events = human_turn("just words", extract_claude_human_input);
        assert_eq!(events[0].kind, EventKind::UserMessage);
        assert_eq!(events[0].data, json!({ "text": "just words" }));
    }

    #[test]
    fn a_mixed_turn_keeps_the_payload_verbatim_beside_the_human_text() {
        let full = "hello\n\n<system-reminder>x</system-reminder>";
        let events = human_turn(full, extract_claude_human_input);
        assert_eq!(events[0].data["text"], json!("hello"));
        assert_eq!(events[0].data["fullText"], json!(full));
        assert_eq!(
            events[0].data["injected"][0]["kind"],
            json!("system_reminder")
        );
    }

    #[test]
    fn a_fully_injected_turn_is_a_status_not_speech() {
        // The bug this exists to fix: a completion notice drawn as a right-aligned human bubble.
        let full = "<task-notification>done</task-notification>";
        let events = human_turn(full, extract_claude_human_input);
        assert_eq!(events[0].kind, EventKind::Status);
        assert_eq!(events[0].data["phase"], json!("task_notification"));
        assert_eq!(events[0].data["detail"], json!(full));
        // A notification with none of the tags names no task; the field is absent, not `{}`.
        assert!(events[0].data.get("task").is_none(), "{:?}", events[0].data);
    }

    /// The notification is the end of two lifecycles — a background shell's and an async
    /// subagent's — so its tags are parsed once here rather than by every client that draws a row.
    /// The shape is Claude Code's, verbatim from a real transcript.
    #[test]
    fn a_task_notification_status_carries_its_fields() {
        let full = "<task-notification>\n<task-id>bn0zrmlgx</task-id>\n<tool-use-id>toolu_013GK</tool-use-id>\n\
                    <output-file>C:\\tmp\\bn0zrmlgx.output</output-file>\n<status>completed</status>\n\
                    <summary>Background command \"Watch the CI run\" completed (exit code 0)</summary>\n</task-notification>";
        let events = human_turn(full, extract_claude_human_input);
        assert_eq!(events[0].kind, EventKind::Status);
        assert_eq!(
            events[0].data["task"],
            json!({
                "taskId": "bn0zrmlgx",
                "toolUseId": "toolu_013GK",
                "status": "completed",
                "summary": "Background command \"Watch the CI run\" completed (exit code 0)",
            })
        );
    }

    #[test]
    fn a_notification_missing_a_tag_omits_that_field() {
        let full =
            "<task-notification><task-id>a1</task-id><status>killed</status></task-notification>";
        let events = human_turn(full, extract_claude_human_input);
        assert_eq!(
            events[0].data["task"],
            json!({ "taskId": "a1", "status": "killed" })
        );
    }

    #[test]
    fn a_mirrored_user_message_names_no_author() {
        // Stated as a test because the fabricated `{userId: "human"}` placeholder it replaced was
        // worse than the gap: it drew the reader's own words as a stranger's.
        let events = human_turn("mine", extract_claude_human_input);
        assert!(events[0].data.get("userId").is_none());
        assert!(events[0].data.get("name").is_none());
    }

    #[test]
    fn an_unclassified_record_is_dropped_and_reported_not_rendered() {
        let seen = std::sync::Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = std::sync::Arc::clone(&seen);
        let opts = TranscriptNormalizeOptions::default()
            .with_reporter(move |t| sink.lock().unwrap().push(t.to_string()));
        assert!(unclassified_record("claude-tail", "{}", "mode", &opts, None).is_empty());
        assert_eq!(&*seen.lock().unwrap(), &["mode".to_string()]);
    }

    /// The measured shape, unchanged by the round trip: all 10,672 Claude stamps and all 1,271
    /// Codex stamps sampled were this 24-character `…Z` form, so the common case must come back
    /// byte-identical rather than merely equivalent.
    #[test]
    fn the_shape_both_vendors_actually_write_survives_unchanged() {
        assert_eq!(
            vendor_timestamp(&json!({ "timestamp": "2026-08-20T12:57:01.144Z" })).as_deref(),
            Some("2026-08-20T12:57:01.144Z"),
        );
    }

    /// An offset names a real instant, and the instant is what is carried: the wire is UTC and the
    /// reader's own zone is applied in the UI, by the UI (#447). A host-locale fallback down here
    /// would date a message by where the daemon runs rather than by where it is read.
    #[test]
    fn an_offset_stamp_is_carried_as_the_utc_instant_it_names() {
        assert_eq!(
            vendor_timestamp(&json!({ "timestamp": "2026-08-20T20:57:01.144+08:00" })).as_deref(),
            Some("2026-08-20T12:57:01.144Z"),
        );
        // No fractional part in the source is still an instant; it gains the millis the wire spells.
        assert_eq!(
            vendor_timestamp(&json!({ "timestamp": "2026-08-20T12:57:01Z" })).as_deref(),
            Some("2026-08-20T12:57:01.000Z"),
        );
    }

    /// Anything this build cannot read as an instant is *no* stamp, because the alternative is a
    /// `SessionEventMsg.ts` the protocol's `Timestamp` would refuse — and the refusal would land
    /// where nothing can fall back to a clock.
    #[test]
    fn nothing_that_is_not_an_instant_is_treated_as_one() {
        for record in [
            json!({}),
            json!({ "timestamp": Value::Null }),
            json!({ "timestamp": "" }),
            json!({ "timestamp": "last tuesday" }),
            json!({ "timestamp": "2026-13-45T99:99:99Z" }),
            // Epoch millis: a number is not a string, and coercing one would guess at its unit.
            json!({ "timestamp": 1_755_000_000_000_i64 }),
            json!({ "timestamp": "2026-08-20" }),
            // No zone at all does not name an instant; whose midnight it is would be a guess.
            json!({ "timestamp": "2026-08-20T12:57:01.144" }),
        ] {
            assert_eq!(vendor_timestamp(&record), None, "{record}");
        }
    }

    /// **A leap second is the one input chrono accepts that the wire refuses, and it is the one
    /// input on which the two halves of this function could disagree.** Found by an independent
    /// review of the first version, and confirmed by measurement rather than accepted:
    /// `parse_from_rfc3339("2016-12-31T23:59:60.000Z")` succeeds, `to_rfc3339_opts` writes the `60`
    /// straight back, and `SessionEvent`'s Zod `Timestamp` rejects it (measured: `safeParse` →
    /// `false`). So without the guard this is the one path that puts a schema-invalid `ts` on the
    /// wire — and the browser twin already refuses it, because `new Date` returns `Invalid Date`,
    /// so the same archive would read differently in the mirror and in the page.
    ///
    /// Real vendors cannot produce one (neither Node nor Rust's `SystemTime` counts a leap second),
    /// which is exactly why it needs a test rather than a comment: nothing else would ever hit it.
    #[test]
    fn a_leap_second_is_refused_because_the_wire_refuses_it() {
        assert_eq!(
            vendor_timestamp(&json!({ "timestamp": "2016-12-31T23:59:60.000Z" })),
            None
        );
        assert_eq!(
            vendor_timestamp(&json!({ "timestamp": "2016-12-31T23:59:60Z" })),
            None
        );
        // The ordinary second either side is untouched.
        assert_eq!(
            vendor_timestamp(&json!({ "timestamp": "2016-12-31T23:59:59.000Z" })).as_deref(),
            Some("2016-12-31T23:59:59.000Z"),
        );
    }

    /// One record, one instant, however many events it produced.
    #[test]
    fn stamping_reaches_every_event_a_record_produced_and_nothing_else() {
        let events = vec![
            NormalizedEvent::new(EventKind::AssistantText, json!({ "text": "a" })),
            NormalizedEvent::new(EventKind::ToolCall, json!({ "name": "Bash" })),
        ];
        let at = Some("2026-08-20T12:57:01.144Z".to_string());
        let stamped_events = stamped(events.clone(), at.clone());
        assert!(stamped_events.iter().all(|e| e.occurred_at == at));
        // Without a stamp nothing is touched, which is what leaves a live adapter's arrival time to
        // the daemon's clock.
        assert_eq!(stamped(events.clone(), None), events);
    }

    #[test]
    fn raw_unknown_lines_re_enables_the_debug_fallback() {
        let opts = TranscriptNormalizeOptions::raw(true);
        let out = unclassified_record("claude-tail", "{\"type\":\"mode\"}", "mode", &opts, None);
        assert_eq!(out[0].kind, EventKind::TranscriptLine);
        assert_eq!(out[0].data["raw"], json!("{\"type\":\"mode\"}"));
    }
}
