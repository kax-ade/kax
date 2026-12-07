use cadre_adapter::history::{
    read_opening_window, read_round_index_events, read_round_page_forward, read_window,
    HistoryCursor, HistoryRequest, RoundIndexEvent, HISTORY_MAX_BYTES_MAX, HISTORY_MAX_LINES_MAX,
};
use cadre_daemon_support::turn_attribution::SessionAttributions;
use cadre_protocol::generated::{
    EventKind, SessionHistoryEvent, SessionRoundSummary, SessionRoundSummaryOutcome,
    SessionRoundsCmd, SessionRoundsResult, Vendor,
};
use cadre_protocol::RECENT_ROUND_INDEX_CURSOR as RECENT_INDEX_CURSOR;
use serde_json::Value;
use std::collections::HashSet;
use std::hash::{Hash, Hasher};
use std::path::Path;

/// How many round summaries one `session.rounds` reply carries.
///
/// It was 32, which is a page size chosen for the *detail* read and never revisited for the index.
/// The two are not the same cost: a detail page is up to 8 MiB of resolved transcript, while an
/// index page is a summary per round — id, two 256-byte previews, a response capped at 32,000 bytes,
/// and counters. At 32 the client walked the index with `ceil(rounds / 32)` **sequential** awaited
/// round trips and nothing to overlap them, so a conversation of 1,894 rounds opened with 60 of
/// them — free on a loopback socket, and seconds over a relay. Both figures are the ones the
/// windowed-loading design records for this corpus
/// (`docs/superpowers/specs/2026-08-28-long-session-windowed-loading-design.md`), which is also
/// where the 1.3 KB median line and the 1,894-round session are measured.
///
/// **The summaries sent are the same either way — only the number of round trips through which they
/// are sent changes.** Asking for them in fewer, larger replies removes the wait between them
/// without adding work; what does differ is per-page overhead (a cursor and envelope per reply), so
/// the total on the wire is not byte-identical, only dominated by the same payload.
///
/// The bound that does move is the size of a *single* frame, and the honest worst case is larger
/// than it looks: [`preview`] truncates in bytes, and one round may carry a 32,000-byte `response`,
/// a `responses` list summing to another 32,000, and four notices of 8,000 each — about 96 KB, so a
/// pathological 256-round page approaches 25 MB. That is inside the transport's 64 MiB frame
/// ceiling, and typical pages are far smaller, but it is a spike rather than a non-event.
pub const ROUND_INDEX_PAGE: usize = 256;
const FORWARD_DETAIL_CURSOR: &str = "forward:";
const RECENT_INDEX_ROUNDS: usize = 12;
// Leave space for the result envelope and encryption. The newest round always fits logically;
// an exceptional individual summary can still use the transport's chunked reply.
const RECENT_INDEX_PREVIEW_BYTES: usize = 128 * 1024;
pub(crate) const OPENING_PREVIEW_CURSOR: &str = "recent:opening";
// Full small patches support the folded file card without loading the round's tool output.
const ROUND_EDIT_PREVIEW_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug)]
pub struct IndexedRound {
    pub summary: SessionRoundSummary,
    /// Cached JSON-serialized byte length of `summary`, reused by index pagination and cache accounting.
    pub summary_bytes: usize,
    pub start: u64,
    pub end: u64,
    pub event_seqs: HashSet<i64>,
    pub thread_markers: Vec<SessionHistoryEvent>,
    edit_preview: Option<(usize, Vec<SessionHistoryEvent>)>,
}

#[cfg(test)]
pub fn build_index(
    path: &Path,
    vendor: Vendor,
    session: &str,
) -> Result<Vec<IndexedRound>, String> {
    build_index_attributed(path, vendor, session, &SessionAttributions::default())
}

/// [`build_index`], with each turn's remembered attribution filled back in before its preview is
/// cut (#1133) — after, the prompt's text may be truncated and no longer match the row's hash.
pub fn build_index_attributed(
    path: &Path,
    vendor: Vendor,
    session: &str,
    attributions: &SessionAttributions,
) -> Result<Vec<IndexedRound>, String> {
    let events = read_round_index_events(path, vendor).map_err(|error| error.to_string())?;
    Ok(build_index_from_events(
        events,
        vendor,
        session,
        attributions,
    ))
}

fn build_index_from_events(
    events: Vec<RoundIndexEvent>,
    vendor: Vendor,
    session: &str,
    attributions: &SessionAttributions,
) -> Vec<IndexedRound> {
    let mut consumed = cadre_daemon_support::turn_attribution::Consumed::default();
    let mut rounds: Vec<IndexedRound> = Vec::new();
    for indexed in events {
        let mut event = indexed.event;
        if indexed.timestamp_fallback {
            if let Some(data) = event
                .event
                .data
                .as_mut()
                .and_then(serde_json::Value::as_object_mut)
            {
                data.insert("_historyUndated".into(), serde_json::json!(true));
            }
        }
        crate::history::recover_attribution(attributions, &mut event, &[], &mut consumed);
        let notice = event.event.kind == EventKind::Status
            && event
                .event
                .data
                .as_ref()
                .and_then(|d| d.get("phase"))
                .and_then(serde_json::Value::as_str)
                .is_some_and(|phase| matches!(phase, "compact_summary" | "session_summary"));
        if event.event.kind == EventKind::UserMessage || rounds.is_empty() {
            if let Some(previous) = rounds.last_mut() {
                previous.end = if event.seq as u64 > indexed.record_start {
                    indexed.record_end
                } else {
                    indexed.record_start
                };
                previous.summary.complete = true;
            }
            if rounds.is_empty()
                && !notice
                && !matches!(
                    event.event.kind,
                    EventKind::UserMessage | EventKind::AssistantText | EventKind::ToolCall
                )
            {
                continue;
            }
            let start = indexed.record_start;
            rounds.push(IndexedRound {
                start,
                end: indexed.record_end,
                summary_bytes: 0,
                event_seqs: HashSet::new(),
                thread_markers: Vec::new(),
                edit_preview: Some((0, Vec::new())),
                summary: SessionRoundSummary {
                    id: HistoryCursor {
                        offset: start,
                        session: session.to_owned(),
                    }
                    .encode(),
                    revision: None,
                    head: preview(event.clone(), 256, &mut false),
                    tail: preview(event.clone(), 256, &mut false),
                    prompt: None,
                    response: None,
                    responses: None,
                    notices: None,
                    started_at: event.ts.clone(),
                    ended_at: event.ts.clone(),
                    duration_ms: None,
                    tool_calls: 0,
                    complete: false,
                    outcome: None,
                    truncated: false,
                },
            });
        }
        let Some(round) = rounds.last_mut() else {
            continue;
        };
        round.end = indexed.record_end;
        round.event_seqs.insert(event.seq);
        // These markers are emitted by the full Claude DAG pass, not by any individual record.
        if vendor == Vendor::Claude
            && event.event.kind == EventKind::Status
            && event
                .event
                .data
                .as_ref()
                .and_then(|d| d.get("phase"))
                .and_then(|p| p.as_str())
                .is_some_and(|phase| matches!(phase, "rewound" | "subagent_start" | "subagent_end"))
        {
            round.thread_markers.push(event.clone());
        }
        if vendor == Vendor::Codex
            && matches!(
                event.event.kind,
                EventKind::ToolCall | EventKind::ToolResult
            )
        {
            if let Some(data) = &event.event.data {
                let native_call = event.event.kind == EventKind::ToolCall
                    && data.get("name").and_then(Value::as_str) == Some("fileChange");
                let native_result =
                    event.event.kind == EventKind::ToolResult && data.get("changes").is_some();
                if let Some((bytes, previews)) = &mut round.edit_preview {
                    if native_call || native_result {
                        let mut edit = event.clone();
                        if native_call {
                            edit.event.data = Some(serde_json::json!({
                                "name": "fileChange", "toolCallId": data.get("toolCallId")
                            }));
                        }
                        *bytes += serde_json::to_vec(&edit)
                            .map_or(ROUND_EDIT_PREVIEW_BYTES, |value| value.len());
                        if *bytes <= ROUND_EDIT_PREVIEW_BYTES {
                            previews.push(edit);
                        } else {
                            round.edit_preview = None;
                        }
                    }
                }
            }
        }
        round.summary.tail = preview(event.clone(), 256, &mut false);
        round.summary.ended_at = event.ts.clone();
        if notice {
            let mut event = event.clone();
            if let Some(detail) = event
                .event
                .data
                .as_ref()
                .and_then(|data| data.get("detail"))
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned)
            {
                if detail.len() > 8000 {
                    let mut end = 8000;
                    while !detail.is_char_boundary(end) {
                        end -= 1;
                    }
                    event.event.data.as_mut().unwrap()["detail"] =
                        serde_json::json!(&detail[..end]);
                    round.summary.truncated = true;
                }
            }
            let notices = round.summary.notices.get_or_insert_with(Vec::new);
            if notices.len() == 4 {
                notices.remove(0);
            }
            notices.push(event);
        }
        if let Some(reason) = indexed.stop_reason.as_deref() {
            if matches!(reason, "end_turn" | "max_tokens" | "refusal") {
                round.summary.complete = true;
                round.summary.outcome = Some(SessionRoundSummaryOutcome::Done);
            }
        }
        match event.event.kind {
            EventKind::UserMessage => {
                round.summary.prompt = Some(preview(event, 256, &mut round.summary.truncated))
            }
            EventKind::AssistantText => {
                let response = preview(event, 32_000, &mut round.summary.truncated);
                if let Some(previous) = round.summary.response.take() {
                    let responses = round
                        .summary
                        .responses
                        .get_or_insert_with(|| vec![previous]);
                    responses.push(response.clone());
                    let mut bytes: usize = responses
                        .iter()
                        .map(|event| {
                            event
                                .event
                                .data
                                .as_ref()
                                .and_then(|d| d.get("text"))
                                .and_then(serde_json::Value::as_str)
                                .map_or(0, str::len)
                        })
                        .sum();
                    while bytes > 32_000 && responses.len() > 1 {
                        let removed = responses.remove(0);
                        bytes -= removed
                            .event
                            .data
                            .as_ref()
                            .and_then(|d| d.get("text"))
                            .and_then(serde_json::Value::as_str)
                            .map_or(0, str::len);
                        round.summary.truncated = true;
                    }
                }
                round.summary.response = Some(response);
            }
            EventKind::ToolCall => {
                round.summary.tool_calls += 1;
                round.summary.response = None;
                round.summary.responses = None;
            }
            EventKind::StateUpdate => {
                let data = event.event.data.as_ref();
                if data
                    .and_then(|d| d.get("state"))
                    .and_then(serde_json::Value::as_str)
                    == Some("idle")
                {
                    round.summary.complete = true;
                    let outcome = match data
                        .and_then(|d| d.get("stopReason"))
                        .and_then(serde_json::Value::as_str)
                    {
                        Some("end_turn" | "max_tokens" | "max_turn_requests" | "refusal") => {
                            SessionRoundSummaryOutcome::Done
                        }
                        Some("cancelled" | "_exited" | "_stopped" | "_rebound") => {
                            SessionRoundSummaryOutcome::Cancelled
                        }
                        Some("_error") => SessionRoundSummaryOutcome::Failed,
                        _ => SessionRoundSummaryOutcome::Unknown,
                    };
                    if outcome != SessionRoundSummaryOutcome::Unknown
                        || round.summary.outcome.is_none()
                    {
                        round.summary.outcome = Some(outcome);
                    }
                } else {
                    round.summary.complete = false;
                    round.summary.outcome = None;
                    round.summary.duration_ms = None;
                }
            }
            EventKind::Status => {
                let data = event.event.data.as_ref();
                let phase = data
                    .and_then(|data| data.get("phase"))
                    .and_then(serde_json::Value::as_str);
                if matches!(phase, Some("task_started" | "turn/started")) {
                    round.summary.duration_ms = None;
                } else if matches!(
                    phase,
                    Some("task_complete" | "turn_aborted" | "turn/completed")
                ) {
                    let duration_ms = data
                        .and_then(|data| {
                            if phase == Some("turn/completed") {
                                data.pointer("/detail/turn/durationMs")
                            } else {
                                data.get("durationMs")
                            }
                        })
                        .and_then(serde_json::Value::as_i64)
                        .filter(|ms| *ms >= 0);
                    round.summary.duration_ms = duration_ms.or(round.summary.duration_ms);
                }
                if matches!(
                    phase,
                    Some(
                        "result"
                            | "turn_complete"
                            | "turn/completed"
                            | "task_complete"
                            | "completed"
                            | "turn_aborted"
                            | "interrupted"
                            | "exited"
                    )
                ) {
                    round.summary.complete = true;
                    let turn_status = data
                        .and_then(|d| d.pointer("/detail/turn/status"))
                        .and_then(serde_json::Value::as_str);
                    let outcome =
                        if matches!(phase, Some("turn_aborted" | "interrupted" | "exited"))
                            || turn_status == Some("interrupted")
                        {
                            SessionRoundSummaryOutcome::Cancelled
                        } else if turn_status == Some("failed") {
                            SessionRoundSummaryOutcome::Failed
                        } else {
                            SessionRoundSummaryOutcome::Done
                        };
                    if outcome != SessionRoundSummaryOutcome::Done
                        || matches!(
                            round.summary.outcome,
                            None | Some(SessionRoundSummaryOutcome::Unknown)
                        )
                    {
                        round.summary.outcome = Some(outcome);
                    }
                }
            }
            _ => {}
        }
    }
    for round in &mut rounds {
        if let Some((_, edits)) = round.edit_preview.take() {
            if !edits.is_empty() {
                round
                    .summary
                    .notices
                    .get_or_insert_with(Vec::new)
                    .extend(edits);
            }
        }
        let mut seqs: Vec<_> = round.event_seqs.iter().copied().collect();
        seqs.sort_unstable();
        let mut hash = std::collections::hash_map::DefaultHasher::new();
        seqs.hash(&mut hash);
        round.summary.revision = Some(format!("{:x}", hash.finish()));
        round.summary_bytes = serde_json::to_vec(&round.summary).map_or(usize::MAX, |v| v.len());
    }
    rounds
}

/// Display only. Do not use this suffix as a canonical index or issue detail cursors from it.
pub(crate) fn opening_preview(
    cmd: &SessionRoundsCmd,
    path: &Path,
    vendor: Vendor,
    attributions: &SessionAttributions,
) -> SessionRoundsResult {
    let mut result = failure(cmd, "");
    result.error = None;
    if !matches!(vendor, Vendor::Codex | Vendor::Claude | Vendor::Gemini) {
        return result;
    }
    let mut rounds = Vec::new();
    // Widen `max_lines` alongside `max_bytes`: keeping the default 500-line cap made the 4 MiB
    // pass re-read the exact same 500 tool-burst lines and return empty on busy rollouts.
    for (max_bytes, max_lines) in [
        (1024 * 1024, 2_000),
        (4 * 1024 * 1024, HISTORY_MAX_LINES_MAX),
        (HISTORY_MAX_BYTES_MAX, HISTORY_MAX_LINES_MAX),
    ] {
        let request = HistoryRequest {
            max_bytes,
            max_lines,
            ..HistoryRequest::default()
        };
        let Ok(window) = read_opening_window(path, vendor, &request) else {
            break;
        };
        let more = window.has_more;
        let events = window
            .events
            .into_iter()
            .map(|event| RoundIndexEvent {
                record_start: event.seq.max(0) as u64,
                record_end: (event.seq.max(0) as u64).saturating_add(1),
                stop_reason: None,
                timestamp_fallback: false,
                event,
            })
            .collect();
        rounds = build_index_from_events(events, vendor, &cmd.session_id, attributions);
        let has_answer = rounds
            .iter()
            .rev()
            .any(|round| round.summary.response.is_some());
        if has_answer || !more {
            break;
        }
    }
    // Keep the newest substantive round; if it is an in-progress prompt/tool burst with no
    // response yet, also include the immediately preceding answered round so the viewport has a
    // readable answer immediately while the full index loads.
    let substantive: Vec<_> = rounds
        .into_iter()
        .filter(|round| round.summary.prompt.is_some() || round.summary.response.is_some())
        .collect();
    let mut selected = Vec::new();
    if let Some(last) = substantive.last() {
        if last.summary.response.is_none() {
            if let Some(prev_answered) = substantive[..substantive.len() - 1]
                .iter()
                .rev()
                .find(|round| round.summary.response.is_some())
            {
                selected.push(prev_answered.summary.clone());
            }
        }
        selected.push(last.summary.clone());
    }
    let text_only = |event: &mut SessionHistoryEvent| {
        if let Some(data) = event.event.data.as_mut().and_then(Value::as_object_mut) {
            data.retain(|key, _| matches!(key.as_str(), "text" | "_historyUndated"));
        }
    };
    for mut summary in selected {
        // Suffix records don't have canonical boundaries. Never let a preview ID match a
        // detail lookup, even if a client sends one despite the presentation-only contract.
        summary.id = format!("opening:{}", summary.id);
        summary.notices = None;
        for event in [&mut summary.head, &mut summary.tail]
            .into_iter()
            .chain(summary.prompt.iter_mut())
            .chain(summary.response.iter_mut())
            .chain(summary.responses.iter_mut().flatten())
        {
            text_only(event);
        }
        result.rounds.push(summary);
    }
    result.count = result.rounds.len() as i64;
    result
}

pub fn carry_forward_revisions(previous: &[IndexedRound], current: &mut [IndexedRound]) {
    let previous: std::collections::HashMap<_, _> = previous
        .iter()
        .map(|round| (&round.summary.id, round))
        .collect();
    for round in current {
        if let Some(older) = previous.get(&round.summary.id) {
            if round.event_seqs.is_superset(&older.event_seqs) {
                round.summary.revision.clone_from(&older.summary.revision);
                round.summary_bytes =
                    serde_json::to_vec(&round.summary).map_or(usize::MAX, |v| v.len());
            }
        }
    }
}

fn preview(
    mut event: SessionHistoryEvent,
    limit: usize,
    shortened: &mut bool,
) -> SessionHistoryEvent {
    if matches!(
        event.event.kind,
        EventKind::UserMessage | EventKind::AssistantText
    ) {
        if let Some(data) = event
            .event
            .data
            .as_mut()
            .and_then(serde_json::Value::as_object_mut)
        {
            if data.contains_key("fullText") {
                *shortened = true;
            }
            data.retain(|key, _| {
                matches!(
                    key.as_str(),
                    "text"
                        | "userId"
                        | "name"
                        | "automation"
                        | "origin"
                        | "pluginOrigin"
                        | "attachments"
                        | "_historyUndated"
                )
            });
            if let Some(attachments) = data.get_mut("attachments").and_then(Value::as_array_mut) {
                let mut available = 16 * 1024;
                attachments.retain(|attachment| {
                    let size =
                        serde_json::to_vec(attachment).map_or(usize::MAX, |value| value.len());
                    if size > available {
                        return false;
                    }
                    available -= size;
                    true
                });
            }
        }
    }
    if let Some(data) = event
        .event
        .data
        .as_mut()
        .and_then(serde_json::Value::as_object_mut)
    {
        if event.event.kind == EventKind::ToolCall {
            data.retain(|key, _| matches!(key.as_str(), "toolCallId" | "name" | "_historyUndated"));
        } else if matches!(
            event.event.kind,
            EventKind::Status | EventKind::ToolResult | EventKind::StateUpdate | EventKind::Error
        ) {
            data.retain(|key, _| {
                matches!(
                    key.as_str(),
                    "toolCallId" | "phase" | "state" | "stopReason" | "_historyUndated"
                )
            });
        }
    }
    if let Some(text) = event
        .event
        .data
        .as_ref()
        .and_then(|data| data.get("text"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
    {
        if text.len() > limit {
            let mut end = limit;
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            if let Some(data) = event.event.data.as_mut() {
                data["text"] = serde_json::json!(&text[..end]);
            }
            *shortened = true;
        }
    }
    event
}

pub fn reply(
    cmd: &SessionRoundsCmd,
    path: &Path,
    vendor: Vendor,
    index: &[IndexedRound],
) -> SessionRoundsResult {
    let mut result = failure(cmd, "");
    result.error = None;
    result.count = i64::try_from(index.len()).unwrap_or(i64::MAX);
    if let Some(id) = &cmd.round_id {
        let Some(round) = index.iter().find(|round| &round.summary.id == id) else {
            return failure(cmd, "that round is no longer in this session");
        };
        if let Some(raw) = cmd
            .cursor
            .as_deref()
            .and_then(|raw| raw.strip_prefix(FORWARD_DETAIL_CURSOR))
        {
            let start = if raw.is_empty() {
                round.start
            } else {
                match HistoryCursor::parse(raw) {
                    Some(cursor)
                        if cursor.session == cmd.session_id
                            && cursor.offset > round.start
                            && cursor.offset < round.end =>
                    {
                        cursor.offset
                    }
                    _ => return failure(cmd, "invalid round detail cursor"),
                }
            };
            let (events, next) = match read_round_page_forward(path, vendor, start, round.end, 500)
            {
                Ok(page) => page,
                Err(error) => return failure(cmd, &error.to_string()),
            };
            if next == start && start < round.end {
                return failure(
                    cmd,
                    "a transcript record exceeds the 8 MiB detail page limit",
                );
            }
            result.events = events
                .into_iter()
                .filter(|event| round.event_seqs.contains(&event.seq))
                .collect();
            result.events.extend(
                round
                    .thread_markers
                    .iter()
                    .filter(|event| (event.seq as u64) >= start && (event.seq as u64) < next)
                    .cloned(),
            );
            result.events.sort_unstable_by_key(|event| event.seq);
            result.has_more = next < round.end;
            result.cursor = result.has_more.then(|| {
                let cursor = HistoryCursor {
                    offset: next,
                    session: cmd.session_id.clone(),
                };
                format!("{FORWARD_DETAIL_CURSOR}{}", cursor.encode())
            });
            return result;
        }
        let upper = match &cmd.cursor {
            None => round.end,
            Some(raw) => match HistoryCursor::parse(raw) {
                Some(cursor)
                    if cursor.session == cmd.session_id
                        && cursor.offset > round.start
                        && cursor.offset <= round.end =>
                {
                    cursor.offset
                }
                _ => return failure(cmd, "invalid round detail cursor"),
            },
        };
        let request = HistoryRequest {
            before: Some(upper),
            max_bytes: (upper - round.start).min(HISTORY_MAX_BYTES_MAX),
            max_lines: 500.min(HISTORY_MAX_LINES_MAX),
        };
        match read_window(path, vendor, &request) {
            Ok(window) => {
                if window.start >= upper && upper > round.start {
                    return failure(
                        cmd,
                        "a transcript record exceeds the 8 MiB detail page limit",
                    );
                }
                result.events = window
                    .events
                    .into_iter()
                    .filter(|event| round.event_seqs.contains(&event.seq))
                    .collect();
                result.has_more = window.start > round.start;
                result.cursor = result.has_more.then(|| {
                    HistoryCursor {
                        offset: window.start,
                        session: cmd.session_id.clone(),
                    }
                    .encode()
                });
            }
            Err(error) => return failure(cmd, &error.to_string()),
        }
    } else if let Some(raw) = cmd
        .cursor
        .as_deref()
        .and_then(|cursor| cursor.strip_prefix(RECENT_INDEX_CURSOR))
    {
        // The first reply is just the opening viewport. Subsequent cursors walk backwards
        // from a fixed boundary; appending to the transcript does not shift that boundary.
        let (end, page_size) = if raw.is_empty() {
            (index.len(), RECENT_INDEX_ROUNDS)
        } else {
            match HistoryCursor::parse(raw) {
                Some(cursor) if cursor.session == cmd.session_id => (
                    usize::try_from(cursor.offset).unwrap_or(usize::MAX),
                    ROUND_INDEX_PAGE,
                ),
                _ => return failure(cmd, "invalid round index cursor"),
            }
        };
        if end > index.len() {
            return failure(cmd, "round index changed; reload the index");
        }
        let mut start = end;
        let mut bytes = 0usize;
        while start > end.saturating_sub(page_size) {
            let size = index[start - 1].summary_bytes.saturating_add(1);
            let total = bytes.saturating_add(size);
            if start < end && total > RECENT_INDEX_PREVIEW_BYTES {
                break;
            }
            start -= 1;
            bytes = total;
        }
        result.rounds = index[start..end]
            .iter()
            .map(|round| round.summary.clone())
            .collect();
        result.has_more = start > 0;
        result.cursor = result.has_more.then(|| {
            let cursor = HistoryCursor {
                offset: start as u64,
                session: cmd.session_id.clone(),
            };
            format!("{RECENT_INDEX_CURSOR}{}", cursor.encode())
        });
    } else {
        let start = match &cmd.cursor {
            None => 0,
            Some(raw) => match HistoryCursor::parse(raw) {
                Some(cursor) if cursor.session == cmd.session_id => {
                    usize::try_from(cursor.offset).unwrap_or(usize::MAX)
                }
                _ => return failure(cmd, "invalid round index cursor"),
            },
        };
        if start > index.len() {
            return failure(cmd, "round index changed; reload the index");
        }
        let end = (start + ROUND_INDEX_PAGE).min(index.len());
        result.rounds = index[start..end]
            .iter()
            .map(|round| round.summary.clone())
            .collect();
        result.has_more = end < index.len();
        result.cursor = result.has_more.then(|| {
            HistoryCursor {
                offset: end as u64,
                session: cmd.session_id.clone(),
            }
            .encode()
        });
    }
    result
}

pub fn failure(cmd: &SessionRoundsCmd, error: &str) -> SessionRoundsResult {
    SessionRoundsResult {
        r#type: SessionRoundsResult::TYPE.to_owned(),
        request_id: cmd.request_id.clone(),
        machine_id: cmd.machine_id.clone(),
        session_id: cmd.session_id.clone(),
        round_id: cmd.round_id.clone(),
        count: 0,
        rounds: Vec::new(),
        events: Vec::new(),
        has_more: false,
        cursor: None,
        error: Some(error.to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    fn fixture(records: Vec<Value>) -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transcript.jsonl");
        let mut file = std::fs::File::create(&path).unwrap();
        for record in records {
            writeln!(file, "{record}").unwrap();
        }
        (dir, path)
    }

    fn codex(kind: &str, payload: Value) -> Value {
        json!({ "type": kind, "timestamp": "2026-10-01T10:00:00.000Z", "payload": payload })
    }

    fn cmd(round_id: Option<String>, cursor: Option<String>) -> SessionRoundsCmd {
        SessionRoundsCmd {
            r#type: SessionRoundsCmd::TYPE.to_owned(),
            machine_id: "m".into(),
            session_id: "s".into(),
            request_id: "r".into(),
            round_id,
            cursor,
        }
    }

    fn text(event: &SessionHistoryEvent) -> &str {
        event
            .event
            .data
            .as_ref()
            .and_then(|d| d.get("text"))
            .and_then(Value::as_str)
            .unwrap_or_default()
    }

    #[test]
    fn only_undated_previews_carry_the_fallback_marker() {
        for undated in [false, true] {
            let mut records = vec![
                codex("session_meta", json!({"id":"s"})),
                codex(
                    "event_msg",
                    json!({"type":"user_message","message":"prompt"}),
                ),
                codex(
                    "response_item",
                    json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":"answer"}]}),
                ),
            ];
            if undated {
                for record in &mut records {
                    record.as_object_mut().unwrap().remove("timestamp");
                }
            }
            let (_dir, path) = fixture(records);
            let index = build_index(&path, Vendor::Codex, "s").unwrap();
            for preview in [&index[0].summary.prompt, &index[0].summary.response] {
                let marker = preview
                    .as_ref()
                    .unwrap()
                    .event
                    .data
                    .as_ref()
                    .unwrap()
                    .get("_historyUndated");
                assert_eq!(marker, undated.then_some(&Value::Bool(true)));
            }
            let details = reply(
                &cmd(Some(index[0].summary.id.clone()), None),
                &path,
                Vendor::Codex,
                &index,
            );
            assert!(!details.events.is_empty());
            assert!(details.events.iter().all(|event| {
                event
                    .event
                    .data
                    .as_ref()
                    .and_then(|data| data.get("_historyUndated"))
                    .is_none()
            }));
        }
    }

    #[test]
    fn revisions_survive_appends_but_change_when_work_under_the_same_prompt_is_removed() {
        let (_dir, path) = fixture(vec![
            codex("session_meta", json!({"id":"s"})),
            codex(
                "event_msg",
                json!({"type":"user_message","message":"prompt"}),
            ),
            codex(
                "response_item",
                json!({"type":"function_call","call_id":"a","name":"Read","arguments":"{}"}),
            ),
        ]);
        let original = build_index(&path, Vendor::Codex, "s").unwrap();
        let mut appended = original.clone();
        appended[0].event_seqs.insert(99999);
        appended[0].summary.revision = Some("appended".into());
        carry_forward_revisions(&original, &mut appended);
        assert_eq!(appended[0].summary.revision, original[0].summary.revision);
        let mut rewound = appended.clone();
        let removed = *original[0].event_seqs.iter().max().unwrap();
        rewound[0].event_seqs.remove(&removed);
        rewound[0].summary.revision = Some("rewound".into());
        carry_forward_revisions(&appended, &mut rewound);
        assert_eq!(rewound[0].summary.revision.as_deref(), Some("rewound"));
    }

    #[test]
    fn final_response_preserves_all_text_blocks_after_the_last_tool_call() {
        let (_dir, path) = fixture(vec![
            json!({"type":"user","uuid":"u","parentUuid":null,"timestamp":"2026-10-01T10:00:00.000Z","message":{"role":"user","content":"prompt"}}),
            json!({"type":"assistant","uuid":"a","parentUuid":"u","timestamp":"2026-10-01T10:01:00.000Z","message":{"role":"assistant","stop_reason":"end_turn","content":[
                {"type":"tool_use","id":"a","name":"Read","input":{}},
                {"type":"text","text":"first block"},{"type":"text","text":"second block"}
            ]}}),
        ]);
        let index = build_index(&path, Vendor::Claude, "s").unwrap();
        let responses = index[0].summary.responses.as_ref().unwrap();
        assert_eq!(
            responses.iter().map(text).collect::<Vec<_>>(),
            vec!["first block", "second block"]
        );
    }

    #[test]
    fn a_huge_round_keeps_all_dots_and_loads_only_its_own_detail_pages() {
        let mut records = vec![codex("session_meta", json!({"id":"s"}))];
        for turn in 0..3 {
            records.push(codex(
                "event_msg",
                json!({ "type": "user_message", "message": format!("prompt {turn}") }),
            ));
            if turn == 1 {
                for call in 0..1200 {
                    records.push(codex("response_item", json!({ "type": "function_call", "call_id": format!("t{call}"), "name": "exec_command", "arguments": "{\"cmd\":\"echo hello\"}" })));
                    records.push(codex("response_item", json!({ "type": "function_call_output", "call_id": format!("t{call}"), "output": "x".repeat(4096) })));
                }
            }
            records.push(codex("response_item", json!({ "type": "message", "role": "assistant", "content": [{ "type": "output_text", "text": format!("answer {turn}") }] })));
            records.push(codex(
                "event_msg",
                json!({ "type": "task_complete", "duration_ms": 82_777 + turn }),
            ));
            records.push(codex("event_msg", json!({ "type": "task_complete" })));
        }
        let (_dir, path) = fixture(records);
        let index = build_index(&path, Vendor::Codex, "s").unwrap();
        assert_eq!(index.len(), 3);
        assert_eq!(index[1].summary.tool_calls, 1200);
        assert_eq!(index[1].summary.duration_ms, Some(82_778));
        let summary = reply(&cmd(None, None), &path, Vendor::Codex, &index);
        assert_eq!(summary.count, 3);
        assert!(summary.events.is_empty());
        assert!(serde_json::to_vec(&summary).unwrap().len() < 6000);
        assert_eq!(
            text(index[1].summary.response.as_ref().unwrap()),
            "answer 1"
        );
        assert!(index.iter().all(|round| round.summary.complete));
        let opening = opening_preview(
            &cmd(None, Some(OPENING_PREVIEW_CURSOR.into())),
            &path,
            Vendor::Codex,
            &SessionAttributions::default(),
        );
        assert_eq!(opening.rounds.len(), 1);
        assert!(opening.rounds[0].id.starts_with("opening:"));
        assert!(opening.cursor.is_none() && opening.events.is_empty());
        assert_eq!(
            text(opening.rounds[0].response.as_ref().unwrap()),
            "answer 2"
        );
        assert!(opening.rounds[0].notices.is_none());
    }

    #[test]
    fn opening_preview_survives_tool_heavy_codex_tail_and_keeps_preceding_answer() {
        let mut records = vec![
            codex("session_meta", json!({ "id": "s" })),
            codex(
                "event_msg",
                json!({ "type": "user_message", "message": "older prompt" }),
            ),
            codex(
                "response_item",
                json!({ "type": "message", "role": "assistant", "content": [{ "type": "output_text", "text": "older final answer" }] }),
            ),
            codex(
                "event_msg",
                json!({ "type": "task_complete", "duration_ms": 500 }),
            ),
            // In-progress trailing prompt followed by >500 lines of tool traffic (> old 500-line cap).
            codex(
                "event_msg",
                json!({ "type": "user_message", "message": "busy prompt" }),
            ),
        ];
        for call in 0..320 {
            records.push(codex("response_item", json!({ "type": "function_call", "call_id": format!("t{call}"), "name": "exec_command", "arguments": "{\"cmd\":\"ls\"}" })));
            records.push(codex("response_item", json!({ "type": "function_call_output", "call_id": format!("t{call}"), "output": "ok" })));
        }
        let (_dir, path) = fixture(records);
        let opening = opening_preview(
            &cmd(None, Some(OPENING_PREVIEW_CURSOR.into())),
            &path,
            Vendor::Codex,
            &SessionAttributions::default(),
        );
        assert!(opening.error.is_none());
        assert_eq!(
            opening.rounds.len(),
            2,
            "expected preceding answered round + in-progress round"
        );
        assert!(opening.rounds.iter().all(|r| r.id.starts_with("opening:")));
        assert!(opening.rounds.iter().all(|r| r.notices.is_none()));
        assert_eq!(
            text(
                opening.rounds[0]
                    .response
                    .as_ref()
                    .expect("preceding answer")
            ),
            "older final answer"
        );
        assert_eq!(
            text(
                opening.rounds[1]
                    .prompt
                    .as_ref()
                    .expect("in-progress prompt")
            ),
            "busy prompt"
        );
        assert!(opening.rounds[1].response.is_none());
    }

    #[test]
    fn opening_preview_supports_claude_transcripts() {
        let (_dir, path) = fixture(vec![
            json!({ "type":"user", "uuid":"u1", "parentUuid":null, "timestamp":"2026-10-01T10:00:00.000Z", "message":{"role":"user","content":"first claude prompt"} }),
            json!({ "type":"assistant", "uuid":"a1", "parentUuid":"u1", "timestamp":"2026-10-01T10:00:05.000Z", "message":{"role":"assistant","model":"claude","stop_reason":"end_turn","content":[{"type":"text","text":"first claude answer"}]} }),
            json!({ "type":"user", "uuid":"u2", "parentUuid":"a1", "timestamp":"2026-10-01T10:01:00.000Z", "message":{"role":"user","content":"latest claude prompt"} }),
            json!({ "type":"assistant", "uuid":"a2", "parentUuid":"u2", "timestamp":"2026-10-01T10:01:05.000Z", "message":{"role":"assistant","model":"claude","stop_reason":"end_turn","content":[{"type":"text","text":"latest claude answer"}]} }),
        ]);
        let opening = opening_preview(
            &cmd(None, Some(OPENING_PREVIEW_CURSOR.into())),
            &path,
            Vendor::Claude,
            &SessionAttributions::default(),
        );
        assert!(opening.error.is_none());
        assert_eq!(opening.rounds.len(), 1);
        assert!(opening.rounds[0].id.starts_with("opening:"));
        assert!(opening.rounds[0].notices.is_none());
        assert_eq!(
            text(
                opening.rounds[0]
                    .response
                    .as_ref()
                    .expect("claude preview answer")
            ),
            "latest claude answer"
        );
    }

    #[test]
    fn a_huge_round_detail_pages_match_full_transcript() {
        // Split out from the opening_preview assertions above so the existing huge-round check stays intact.
        let mut records = vec![codex("session_meta", json!({ "id": "s" }))];
        for turn in 0..3 {
            records.push(codex(
                "event_msg",
                json!({ "type": "user_message", "message": format!("prompt {turn}") }),
            ));
            if turn == 1 {
                for call in 0..1200 {
                    records.push(codex("response_item", json!({ "type": "function_call", "call_id": format!("t{call}"), "name": "exec_command", "arguments": "{\"cmd\":\"echo hello\"}" })));
                    records.push(codex("response_item", json!({ "type": "function_call_output", "call_id": format!("t{call}"), "output": "x".repeat(4096) })));
                }
            }
            records.push(codex("response_item", json!({ "type": "message", "role": "assistant", "content": [{ "type": "output_text", "text": format!("answer {turn}") }] })));
            records.push(codex(
                "event_msg",
                json!({ "type": "task_complete", "duration_ms": 82_777 + turn }),
            ));
            records.push(codex("event_msg", json!({ "type": "task_complete" })));
        }
        let (_dir, path) = fixture(records);
        let index = build_index(&path, Vendor::Codex, "s").unwrap();
        assert_eq!(index.len(), 3);

        let full = cadre_adapter::history::read_full(&path, Vendor::Codex).unwrap();
        let expected: Vec<_> = full
            .entries
            .into_iter()
            .map(|entry| entry.event)
            .filter(|event| index[1].event_seqs.contains(&event.seq))
            .collect();
        let id = index[1].summary.id.clone();
        let first = reply(&cmd(Some(id.clone()), None), &path, Vendor::Codex, &index);
        assert!(first.error.is_none());
        assert!(first.has_more);
        assert!(first.events.len() <= 500);
        assert_eq!(
            text(
                first
                    .events
                    .iter()
                    .find(|e| e.event.kind == EventKind::AssistantText)
                    .unwrap()
            ),
            "answer 1"
        );
        let mut events = first.events;
        let mut cursor = first.cursor;
        let mut pages = 1;
        while let Some(before) = cursor {
            let page = reply(
                &cmd(Some(id.clone()), Some(before.clone())),
                &path,
                Vendor::Codex,
                &index,
            );
            assert!(page.error.is_none(), "{:?}", page.error);
            assert_ne!(page.cursor.as_ref(), Some(&before));
            events.splice(0..0, page.events);
            cursor = page.cursor;
            pages += 1;
            assert!(pages < 20);
        }
        assert!(pages > 3);
        assert_eq!(events, expected);
        assert!(events
            .iter()
            .filter(|e| e.event.kind == EventKind::UserMessage)
            .all(|e| text(e) == "prompt 1"));
    }

    #[test]
    fn claude_multi_event_record_offsets_and_completion_match_original_details() {
        let (_dir, path) = fixture(vec![
            json!({ "type":"user", "uuid":"u", "parentUuid":null, "timestamp":"2026-10-01T10:00:00.000Z", "message":{"role":"user","content":"prompt"} }),
            json!({ "type":"assistant", "uuid":"a", "parentUuid":"u", "timestamp":"2026-10-01T10:01:00.000Z", "message":{"role":"assistant","model":"claude", "stop_reason":"end_turn", "content":[
                {"type":"thinking","thinking":"private reasoning"},
                {"type":"tool_use","id":"todo","name":"TodoWrite","input":{"todos":[{"content":"Check","status":"completed","activeForm":"Checking"}]}},
                {"type":"text","text":"reply"}
            ]} }),
        ]);
        let index = build_index(&path, Vendor::Claude, "s").unwrap();
        assert_eq!(index.len(), 1);
        assert!(index[0].summary.complete);
        assert_eq!(
            index[0].summary.outcome,
            Some(SessionRoundSummaryOutcome::Done)
        );
        let full = cadre_adapter::history::read_full(&path, Vendor::Claude).unwrap();
        let expected: Vec<_> = full.entries.into_iter().map(|entry| entry.event).collect();
        let details = reply(
            &cmd(Some(index[0].summary.id.clone()), None),
            &path,
            Vendor::Claude,
            &index,
        );
        assert_eq!(details.events, expected);
        assert_eq!(
            index[0].summary.response.as_ref().unwrap().seq,
            details
                .events
                .iter()
                .find(|e| e.event.kind == EventKind::AssistantText)
                .unwrap()
                .seq
        );
    }

    #[test]
    fn previews_are_utf8_safe_and_head_is_small_and_incomplete_eof_is_ignored() {
        let (_dir, path) = fixture(vec![
            codex("session_meta", json!({"id":"s"})),
            codex(
                "event_msg",
                json!({"type":"user_message","message":"界".repeat(20_000)}),
            ),
            codex(
                "response_item",
                json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":"界".repeat(20_000)}]}),
            ),
            codex("event_msg", json!({"type":"turn_aborted"})),
        ]);
        write!(
            std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap(),
            "{{\"type\":"
        )
        .unwrap();
        let index = build_index(&path, Vendor::Codex, "s").unwrap();
        assert_eq!(index.len(), 1);
        assert!(index[0].summary.truncated);
        assert!(text(&index[0].summary.head).len() <= 256);
        assert!(text(index[0].summary.response.as_ref().unwrap()).len() <= 32_000);
        assert_eq!(
            index[0].summary.outcome,
            Some(SessionRoundSummaryOutcome::Cancelled)
        );
        let details = reply(
            &cmd(Some(index[0].summary.id.clone()), None),
            &path,
            Vendor::Codex,
            &index,
        );
        assert!(details.error.is_none());
        assert_eq!(
            text(
                details
                    .events
                    .iter()
                    .find(|e| e.event.kind == EventKind::AssistantText)
                    .unwrap()
            )
            .len(),
            60_000
        );
    }

    #[test]
    fn forward_detail_pages_cover_only_the_requested_round_in_file_order() {
        let mut records = vec![
            codex("session_meta", json!({"id":"s"})),
            codex(
                "event_msg",
                json!({"type":"user_message","message":"prompt"}),
            ),
        ];
        for i in 0..510 {
            records.push(codex(
                "event_msg",
                json!({"type":"agent_message","message":format!("work {i}")}),
            ));
        }
        records.push(codex(
            "event_msg",
            json!({"type":"user_message","message":"next prompt"}),
        ));
        let (_dir, path) = fixture(records);
        let index = build_index(&path, Vendor::Codex, "s").unwrap();
        let id = Some(index[0].summary.id.clone());
        let first = reply(
            &cmd(id.clone(), Some(FORWARD_DETAIL_CURSOR.into())),
            &path,
            Vendor::Codex,
            &index,
        );
        assert_eq!(first.error, None);
        assert!(first.has_more);
        assert_eq!(first.events.len(), 500);
        assert_eq!(text(&first.events[0]), "prompt");
        assert_eq!(text(first.events.last().unwrap()), "work 498");
        let last = reply(&cmd(id, first.cursor), &path, Vendor::Codex, &index);
        assert_eq!(last.error, None);
        assert!(!last.has_more);
        assert_eq!(last.events.len(), 11);
        assert_eq!(text(&last.events[0]), "work 499");
        assert_eq!(text(last.events.last().unwrap()), "work 509");
    }

    #[test]
    fn forward_claude_pages_keep_indexed_thread_markers_and_exclude_pruned_records() {
        let assistant = |id: &str, parent: &str, body: &str| {
            json!({
                "type":"assistant", "uuid":id, "parentUuid":parent,
                "message":{"id":id,"role":"assistant","content":[{"type":"text","text":body}]}
            })
        };
        let mut side = assistant("side", "prompt", "subagent work");
        side["isSidechain"] = json!(true);
        side["agentId"] = json!("agent-1");
        let mut records = vec![
            json!({"type":"user", "uuid":"prompt", "parentUuid":null, "message":{"role":"user","content":"prompt"}}),
            side,
        ];
        records.extend((0..498).map(|_| json!({"type":"file-history-snapshot"})));
        records.push(assistant("discarded", "prompt", "discarded response"));
        records.push(assistant("answer", "prompt", "final answer"));
        let (_dir, path) = fixture(records);
        let index = build_index(&path, Vendor::Claude, "s").unwrap();
        let id = Some(index[0].summary.id.clone());
        let first = reply(
            &cmd(id.clone(), Some(FORWARD_DETAIL_CURSOR.into())),
            &path,
            Vendor::Claude,
            &index,
        );
        assert_eq!(first.error, None);
        assert!(first.has_more);
        let last = reply(&cmd(id, first.cursor), &path, Vendor::Claude, &index);
        assert_eq!(last.error, None);
        assert!(!last.has_more);
        let labels: Vec<_> = first
            .events
            .iter()
            .chain(&last.events)
            .map(|event| {
                event
                    .event
                    .data
                    .as_ref()
                    .and_then(|data| data.get("phase"))
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| text(event))
            })
            .collect();
        assert_eq!(
            labels,
            [
                "prompt",
                "subagent_start",
                "subagent work",
                "subagent_end",
                "final answer"
            ]
        );
    }

    #[test]
    fn index_pages_and_detail_cursors_are_session_scoped() {
        // One page plus a remainder, so the cursor is still exercised now that a page is 256 rounds
        // rather than 32. 70 rounds was two pages at the old size and would be a single page here,
        // which would have left the cursor assertions passing without ever taking the `has_more`
        // branch.
        const ROUNDS: usize = ROUND_INDEX_PAGE + 8;
        let mut records = vec![codex("session_meta", json!({"id":"s"}))];
        for turn in 0..ROUNDS {
            records.push(codex(
                "event_msg",
                json!({"type":"user_message","message":format!("prompt {turn}")}),
            ));
        }
        let (_dir, path) = fixture(records);
        let index = build_index(&path, Vendor::Codex, "s").unwrap();
        let first = reply(&cmd(None, None), &path, Vendor::Codex, &index);
        assert_eq!(first.count, ROUNDS as i64);
        assert_eq!(first.rounds.len(), ROUND_INDEX_PAGE);
        // Asserted rather than implied by the second page answering: a page that returned a good
        // cursor while claiming `has_more: false` would leave the client walking nothing, and the
        // prompt assertion below would still pass.
        assert!(first.has_more, "a full page with more behind it says so");
        assert!(first.cursor.is_some(), "and carries the cursor to fetch it");
        let second = reply(&cmd(None, first.cursor), &path, Vendor::Codex, &index);
        assert_eq!(
            text(second.rounds[0].prompt.as_ref().unwrap()),
            format!("prompt {ROUND_INDEX_PAGE}")
        );
        assert!(!second.has_more, "the remainder fits in one page");
        let recent = reply(
            &cmd(None, Some(RECENT_INDEX_CURSOR.into())),
            &path,
            Vendor::Codex,
            &index,
        );
        assert_eq!(recent.count, ROUNDS as i64);
        assert_eq!(recent.rounds.len(), RECENT_INDEX_ROUNDS);
        assert_eq!(
            text(recent.rounds.last().unwrap().prompt.as_ref().unwrap()),
            format!("prompt {}", ROUNDS - 1)
        );
        assert!(recent.has_more);
        let older = reply(&cmd(None, recent.cursor), &path, Vendor::Codex, &index);
        assert!(!older.has_more);
        assert_eq!(older.rounds.len(), ROUNDS - RECENT_INDEX_ROUNDS);
        assert_eq!(
            text(older.rounds.last().unwrap().prompt.as_ref().unwrap()),
            format!("prompt {}", ROUNDS - RECENT_INDEX_ROUNDS - 1)
        );
        for command in [
            cmd(None, Some("32:other".into())),
            cmd(None, Some("recent:32:other".into())),
            cmd(Some(index[0].summary.id.clone()), Some("1:other".into())),
            cmd(Some("0:other".into()), None),
        ] {
            assert!(reply(&command, &path, Vendor::Codex, &index)
                .error
                .is_some());
        }
    }

    #[test]
    fn recent_index_pages_bound_preview_bytes_and_keep_every_round() {
        let mut records = vec![codex("session_meta", json!({"id":"s"}))];
        for turn in 0..14 {
            records.push(codex(
                "event_msg",
                json!({"type":"user_message","message":format!("prompt {turn}")}),
            ));
            records.push(codex(
                "event_msg",
                json!({"type":"agent_message","message":"x".repeat(32_000)}),
            ));
        }
        let (_dir, path) = fixture(records);
        let index = build_index(&path, Vendor::Codex, "s").unwrap();
        assert_eq!(index.len(), 14);
        let mut cursor = Some(RECENT_INDEX_CURSOR.to_owned());
        let mut end = index.len();
        while let Some(next) = cursor {
            let page = reply(&cmd(None, Some(next)), &path, Vendor::Codex, &index);
            assert!(page.error.is_none());
            assert!(!page.rounds.is_empty());
            assert!(page.rounds.len() < RECENT_INDEX_ROUNDS);
            assert!(
                serde_json::to_vec(&page.rounds).unwrap().len() <= RECENT_INDEX_PREVIEW_BYTES + 1
            );
            let start = end - page.rounds.len();
            assert!(page
                .rounds
                .iter()
                .map(|round| &round.id)
                .eq(index[start..end].iter().map(|round| &round.summary.id)));
            end = start;
            cursor = page.cursor;
        }
        assert_eq!(end, 0);
    }

    #[test]
    fn codex_round_previews_keep_clipboard_paths_and_native_edit_pairs() {
        let (_dir, path) = fixture(vec![
            codex("session_meta", json!({"id":"s"})),
            codex(
                "event_msg",
                json!({"type":"item_completed","item":{
                    "type":"UserMessage","id":"u","content":[{"type":"local_image","path":"C:/Temp/paste.png"},{"type":"text","text":"fix it"}]
                }}),
            ),
            codex(
                "event_msg",
                json!({"type":"item_completed","item":{
                    "type":"FileChange","id":"exec-a","status":"completed","changes":{
                        "z.ts":{"type":"update","unified_diff":"@@ -1 +1 @@\n-a\n+b"},
                        "a.ts":{"type":"add","content":"new\n"}
                    }
                }}),
            ),
            codex(
                "event_msg",
                json!({"type":"agent_message","message":"done"}),
            ),
        ]);
        let index = build_index(&path, Vendor::Codex, "s").unwrap();
        let round = &index[0].summary;
        assert_eq!(
            round.prompt.as_ref().unwrap().event.data.as_ref().unwrap()["attachments"][0]["path"],
            "C:/Temp/paste.png"
        );
        let edits = round.notices.as_ref().unwrap();
        assert_eq!(edits.len(), 2);
        assert_eq!(edits[0].event.kind, EventKind::ToolCall);
        assert_eq!(edits[1].event.kind, EventKind::ToolResult);
        assert_eq!(
            edits[1].event.data.as_ref().unwrap()["changes"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn claude_rewinds_prune_abandoned_rounds_and_keep_compaction_summaries_in_previews() {
        let (_dir, path) = fixture(vec![
            json!({"type":"attachment", "uuid":"root", "parentUuid":null}),
            json!({"type":"user", "uuid":"draft", "parentUuid":"root", "message":{"role":"user","content":"abandoned"}}),
            json!({"type":"user", "uuid":"sent", "parentUuid":"root", "message":{"role":"user","content":"sent prompt"}}),
            json!({"type":"user", "uuid":"compact", "parentUuid":"sent", "isCompactSummary":true, "message":{"role":"user","content":"# Session summary\n\nEarlier context"}}),
            json!({"type":"assistant", "uuid":"answer", "parentUuid":"compact", "message":{"role":"assistant", "stop_reason":"end_turn", "content":[{"type":"text","text":"final answer"}]}}),
        ]);
        let index = build_index(&path, Vendor::Claude, "s").unwrap();
        assert_eq!(index.len(), 1);
        assert_eq!(
            text(index[0].summary.prompt.as_ref().unwrap()),
            "sent prompt"
        );
        assert_eq!(
            index[0].summary.notices.as_ref().unwrap()[0]
                .event
                .data
                .as_ref()
                .unwrap()["detail"],
            "# Session summary\n\nEarlier context"
        );
        let details = reply(
            &cmd(Some(index[0].summary.id.clone()), None),
            &path,
            Vendor::Claude,
            &index,
        );
        assert!(details
            .events
            .iter()
            .all(|event| text(event) != "abandoned"));
    }
}
