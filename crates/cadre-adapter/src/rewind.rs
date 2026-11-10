//! Bounded original inputs after a user-side transcript cut.
//!
//! This is a pure recovery primitive, not a rewind operation. It neither stops an agent nor reads,
//! stages, sends or restores files. Callers must authorize the transcript and any referenced local
//! media before constructing its [`PortableSource`]. A future rewind transaction must additionally
//! freeze the source, preserve attribution and pending inputs, and require explicit resubmission.
//!
//! Reuses the archive's media join: Codex image echoes and image-only user records must follow the
//! same rules here as in an archive. Missing input media is a refusal, never text-only success.

use std::io::{self, Write};

use base64::Engine as _;
use cadre_protocol::generated::{EventKind, SessionHistoryEvent, SessionHistoryEventEvent};
use serde::Serialize;

use crate::branch::{Anchor, Cut, Side};
use crate::history::PortableSource;

/// The complete serialized recovery's UTF-8 JSON ceiling, including base64 and event metadata.
pub const RECOVERY_MAX_BYTES: usize = 2 * 1024 * 1024;
/// Selected prompt plus at most one hundred subsequent prompts. Nothing is silently truncated.
pub const RECOVERY_MAX_INPUTS: usize = 101;
/// A prompt's media count, including duplicate images deliberately sent more than once.
pub const RECOVERY_MAX_ATTACHMENTS: usize = 32;
/// Human-visible text per prompt, counted in Unicode scalar values as in the branch seed budget.
pub const RECOVERY_MAX_TEXT_CHARS: usize = 200_000;

const TOO_LARGE: &str = "the original inputs exceed the recovery limit";

/// Recoverable original media. Unavailable media causes the whole recovery to fail.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveredAttachment {
    pub media_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub base64: String,
}

/// The normalized event is retained intact, including `fullText`, injections and attribution.
/// Its `text` is the editable human text; `fullText` can contain vendor-injected instructions and
/// must not be substituted for it when composing a new prompt.
#[derive(Clone, Debug, Serialize)]
pub struct RecoveredInput {
    pub event: SessionHistoryEvent,
    pub attachments: Vec<RecoveredAttachment>,
}

/// The selected prompt followed by subsequent user inputs, in canonical transcript order.
/// This payload alone fits [`RECOVERY_MAX_BYTES`]; a caller must also bound its own envelope/seed.
#[derive(Clone, Debug, Serialize)]
pub struct RecoveredInputs {
    pub inputs: Vec<RecoveredInput>,
}

/// Recover a required user-side anchor from the already-resolved transcript. Returns the cut
/// calculated against that exact source, never a caller-supplied array index. The cut's indices
/// refer to `source.full.entries`, before synthetic image-only follow-ups are inserted.
///
/// # Errors
/// An assistant/latest/ambiguous anchor, missing original input media, or a recovery beyond the
/// input/text/media/serialized JSON bounds. No partial recovery is returned.
pub fn recover_inputs(
    source: &PortableSource,
    anchor: &Anchor,
) -> Result<(Cut, RecoveredInputs), String> {
    match anchor {
        Anchor::Seq {
            side: Side::User, ..
        }
        | Anchor::Prompt {
            side: Side::User, ..
        }
        | Anchor::TurnsFromEnd {
            side: Side::User, ..
        } => {}
        _ => return Err("input recovery requires a user-side prompt".to_owned()),
    }
    let cut = crate::branch::cut(&source.full.entries, anchor)?;
    let selected = source
        .full
        .entries
        .get(cut.keep)
        .ok_or("input recovery needs a user prompt")?;
    let selected_seq = selected.event.seq;
    let original_inputs = source
        .full
        .entries
        .iter()
        .filter(|entry| {
            entry.event.seq >= selected_seq && entry.event.event.kind == EventKind::UserMessage
        })
        .map(|entry| &entry.event)
        .take(RECOVERY_MAX_INPUTS + 1)
        .collect::<Vec<_>>();
    if original_inputs.len() > RECOVERY_MAX_INPUTS {
        return Err(TOO_LARGE.to_owned());
    }
    // Refuse oversized original metadata before cloning it into the media projection.
    within_limit(&original_inputs)?;
    // The join needs positions and timestamps from excluded history too. Bound that complete
    // skeleton through borrowed fields before allocating an event or cloning any timestamp.
    // Each tuple contributes bytes even with an empty timestamp, so event count is bounded too.
    let mut projection = Counter(0);
    for entry in &source.full.entries {
        serde_json::to_writer(
            &mut projection,
            &(entry.event.seq, &entry.event.ts, entry.event.event.kind),
        )
        .map_err(|_| TOO_LARGE.to_owned())?;
    }
    // The join needs earlier user media to disambiguate echoes, even though those inputs are not
    // recovered. Bound all user-media metadata through borrowed references before copying any of
    // it. Tool media is never copied. This intermediate limit can also refuse excessive metadata
    // in prior context; it never silently clips a name/type and changes the recovered input.
    let mut metadata = Counter(0);
    for record in &source.media {
        let mut has_user = false;
        let mut user_count = 0;
        for item in record
            .items
            .iter()
            .filter(|item| item.role == crate::media::MediaRole::User)
        {
            has_user = true;
            user_count += 1;
            serde_json::to_writer(&mut metadata, &(&item.media_type, &item.name))
                .map_err(|_| TOO_LARGE.to_owned())?;
        }
        if has_user {
            serde_json::to_writer(&mut metadata, &record.ts).map_err(|_| TOO_LARGE.to_owned())?;
        }
        if user_count > RECOVERY_MAX_ATTACHMENTS
            && (record.holds(selected_seq)
                || i64::try_from(record.offset).is_ok_and(|offset| offset >= selected_seq))
        {
            return Err(TOO_LARGE.to_owned());
        }
    }
    // Keep non-user positions for the archive join's record/echo rules, without scanning tool
    // output (which can hold large in-band images unrelated to recovered user inputs).
    let mut events = source
        .full
        .entries
        .iter()
        .map(|entry| {
            let event = SessionHistoryEvent {
                seq: entry.event.seq,
                ts: entry.event.ts.clone(),
                event: SessionHistoryEventEvent {
                    kind: entry.event.event.kind,
                    data: (entry.event.seq >= selected_seq
                        && entry.event.event.kind == EventKind::UserMessage)
                        .then(|| entry.event.event.data.clone())
                        .flatten(),
                },
            };
            // The media join does not use native record/turn IDs; do not copy unbounded identity
            // metadata merely to throw it away. Native cut IDs already came from branch::cut.
            crate::portable::portable_event(event, None)
        })
        .collect();
    let records = source
        .media
        .iter()
        .filter_map(|record| {
            let items = record
                .items
                .iter()
                .filter(|item| item.role == crate::media::MediaRole::User)
                .cloned()
                .collect::<Vec<_>>();
            (!items.is_empty()).then(|| crate::media::RecordMedia {
                offset: record.offset,
                len: record.len,
                ts: record.ts.clone(),
                items,
                echo: record.echo,
            })
        })
        .collect();
    let (media, unplaced_user) = crate::portable::gather_media_checked(&mut events, records);
    if unplaced_user
        .iter()
        .any(|offset| i64::try_from(*offset).map_or(true, |offset| offset >= selected_seq))
    {
        return Err("the original input media could not be attached to its prompt".to_owned());
    }
    let mut recovery = RecoveredInputs { inputs: Vec::new() };
    for event in events
        .into_iter()
        .filter(|event| event.seq >= selected_seq && event.event.kind == "user_message")
    {
        if recovery.inputs.len() == RECOVERY_MAX_INPUTS {
            return Err(TOO_LARGE.to_owned());
        }
        if event
            .event
            .data
            .as_ref()
            .and_then(|data| data.get("text"))
            .and_then(serde_json::Value::as_str)
            .is_some_and(|text| text.chars().count() > RECOVERY_MAX_TEXT_CHARS)
        {
            return Err(TOO_LARGE.to_owned());
        }
        let attachments = media.by_seq.get(&event.seq).map_or(&[][..], Vec::as_slice);
        if attachments.len() > RECOVERY_MAX_ATTACHMENTS {
            return Err(TOO_LARGE.to_owned());
        }
        // Check before base64 allocation, not after encoding an oversized input. Repeated bytes
        // count repeatedly because each original attachment must survive in the recovery payload.
        let mut encoded_bytes = 0usize;
        for attachment in attachments {
            let blob = attachment.content.as_ref().map_err(|reason| {
                format!(
                    "the original input contains unavailable media ({})",
                    reason.as_str()
                )
            })?;
            encoded_bytes =
                encoded_bytes.saturating_add(blob.bytes.len().div_ceil(3).saturating_mul(4));
            if encoded_bytes > RECOVERY_MAX_BYTES {
                return Err(TOO_LARGE.to_owned());
            }
        }
        let event = SessionHistoryEvent {
            seq: event.seq,
            ts: event.ts,
            event: SessionHistoryEventEvent {
                kind: EventKind::UserMessage,
                data: event.event.data,
            },
        };
        // Count the exact final JSON shape with empty base64 strings, then add their encoded
        // lengths (base64 has no JSON escapes). Refuse before allocating base64 or copying labels.
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct AttachmentSize<'a> {
            media_type: &'a str,
            #[serde(skip_serializing_if = "Option::is_none")]
            name: &'a Option<String>,
            base64: &'static str,
        }
        #[derive(Serialize)]
        struct InputSize<'a> {
            event: &'a SessionHistoryEvent,
            attachments: Vec<AttachmentSize<'a>>,
        }
        let size = InputSize {
            event: &event,
            attachments: attachments
                .iter()
                .map(|attachment| AttachmentSize {
                    media_type: &attachment.media_type,
                    name: &attachment.name,
                    base64: "",
                })
                .collect(),
        };
        let final_bytes = serialized_size(&recovery)?
            .saturating_add(serialized_size(&size)?)
            .saturating_add(encoded_bytes)
            .saturating_add(usize::from(!recovery.inputs.is_empty()));
        if final_bytes > RECOVERY_MAX_BYTES {
            return Err(TOO_LARGE.to_owned());
        }
        let attachments = attachments
            .iter()
            .map(|attachment| {
                Ok(RecoveredAttachment {
                    media_type: attachment.media_type.clone(),
                    name: attachment.name.clone(),
                    // Checked above; keeping this fallible avoids relying on an unchecked unwrap.
                    base64: attachment
                        .content
                        .as_ref()
                        .map(|blob| base64::engine::general_purpose::STANDARD.encode(&blob.bytes))
                        .map_err(|_| "the original input contains unavailable media".to_owned())?,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        recovery.inputs.push(RecoveredInput { event, attachments });
        within_limit(&recovery)?;
    }
    if recovery.inputs.is_empty() {
        return Err("the original prompt could not be recovered".to_owned());
    }
    Ok((cut, recovery))
}

/// Count actual JSON bytes, including escapes, without allocating another copy of the payload.
struct Counter(usize);
impl Write for Counter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 = self.0.saturating_add(buf.len());
        if self.0 > RECOVERY_MAX_BYTES {
            return Err(io::Error::other(TOO_LARGE));
        }
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn serialized_size(value: &impl Serialize) -> Result<usize, String> {
    let mut counter = Counter(0);
    serde_json::to_writer(&mut counter, value).map_err(|_| TOO_LARGE.to_owned())?;
    Ok(counter.0)
}

fn within_limit(value: &impl Serialize) -> Result<(), String> {
    serialized_size(value).map(|_| ())
}

#[cfg(test)]
mod tests;
