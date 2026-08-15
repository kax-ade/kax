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

use super::human_input::HumanInput;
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
        Self { raw_unknown_lines, on_unknown: None }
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
        let phase = injected.first().map_or("injected_input", |s| s.kind.as_str());
        return vec![NormalizedEvent::new(
            EventKind::Status,
            json!({ "phase": phase, "detail": full }),
        )];
    }
    // `text == full` rather than an empty `injected`: a slash command is *rewritten* to the line
    // the human typed without any of it being injected context, and the markup it replaced still
    // has to reach the wire.
    if text == full {
        return vec![NormalizedEvent::new(EventKind::UserMessage, json!({ "text": text }))];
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

/// Report an unrecognized record type **once per process**, not once per record: a transcript holds
/// thousands of lines of any given type, and dropping silently would make a *new* vendor record
/// type invisible.
fn warn_once(scope: &str, kind: &str) {
    static WARNED: Mutex<Option<HashSet<String>>> = Mutex::new(None);
    let id = format!("{scope} {kind}");
    let mut guard = WARNED.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let seen = guard.get_or_insert_with(HashSet::new);
    if seen.insert(id) {
        eprintln!("[cadre/adapter] {scope}: unrecognized transcript record type {kind:?} (dropped)");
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
        assert_eq!(events[0].data["injected"][0]["kind"], json!("system_reminder"));
    }

    #[test]
    fn a_fully_injected_turn_is_a_status_not_speech() {
        // The bug this exists to fix: a completion notice drawn as a right-aligned human bubble.
        let full = "<task-notification>done</task-notification>";
        let events = human_turn(full, extract_claude_human_input);
        assert_eq!(events[0].kind, EventKind::Status);
        assert_eq!(events[0].data["phase"], json!("task_notification"));
        assert_eq!(events[0].data["detail"], json!(full));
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

    #[test]
    fn raw_unknown_lines_re_enables_the_debug_fallback() {
        let opts = TranscriptNormalizeOptions::raw(true);
        let out = unclassified_record("claude-tail", "{\"type\":\"mode\"}", "mode", &opts, None);
        assert_eq!(out[0].kind, EventKind::TranscriptLine);
        assert_eq!(out[0].data["raw"], json!("{\"type\":\"mode\"}"));
    }
}
