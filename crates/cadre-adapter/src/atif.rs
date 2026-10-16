//! The portable transcript as an ATIF trajectory: CADRE's normalized history events, mapped onto
//! Harbor's Agent Trajectory Interchange Format (RFC 0001).
//!
//! The format, and why it is shaped this way, is documented on the schema
//! (`packages/protocol/src/atif.ts`); this module is its one producer, and
//! `packages/client/src/crypto/portable-transcript.ts` its one reader. The contract between them is
//! that the mapping is **lossless**: every event is one `AtifCadreEvent` record, and whatever part
//! of its `data` an ATIF field can carry is *moved* into that field and named by the record's
//! `lift`, so the reader recovers the events exactly. The test at the bottom proves it by inverting
//! the mapping and comparing.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use base64::Engine as _;
use cadre_protocol::generated::{
    AtifAgent, AtifCadreAsset, AtifCadreAttachment, AtifCadreEvent, AtifCadreEvents, AtifCadreRoot,
    AtifLift, AtifLiftTarget, AtifObservationResult, AtifObservationResultExtra, AtifStep,
    AtifStepExtra, AtifStepExtraContextManagement, AtifStepObservation, AtifStepSource,
    AtifToolCall, AtifToolCallExtra, AtifTrajectory, AtifTrajectoryExtra, PortableTranscriptEvent,
};
use serde_json::{json, Value};

use crate::media::{Blob, MissingReason};

/// The ATIF version written. Mirrors `ATIF_SCHEMA_VERSION`.
pub const ATIF_SCHEMA_VERSION: &str = "ATIF-v1.7";

/// The status phase a promoted reasoning block carries (`claude::normalize::THINKING_PHASE`).
const THINKING_PHASE: &str = "thinking";

/// One image or file an event carries, before the bundle's budget decides whether its bytes go in.
#[derive(Clone, Debug)]
pub struct Attachment {
    pub media_type: String,
    pub name: Option<String>,
    pub content: Result<Arc<Blob>, MissingReason>,
    /// In band: the event's own `output` carries this blob's token (`crate::media::tokenize`).
    pub inband: bool,
    /// The bytes' SHA-256 when `content` is an error but they were seen: an in-band image too large
    /// to keep still has a token in `output`, and a reader needs its address to blank it.
    pub address: Option<String>,
}

/// The media of the events being mapped, by event `seq`.
#[derive(Clone, Debug, Default)]
pub struct EventMedia {
    pub by_seq: HashMap<i64, Vec<Attachment>>,
    /// Events the bundle made to carry media no event did (`AtifCadreEvent.synthetic`).
    pub synthetic: HashSet<i64>,
}

/// The ATIF image content part types: RFC 0001 Â§ContentPart allows these four and no others.
fn atif_image_extension(media_type: &str) -> Option<&'static str> {
    match media_type {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        _ => None,
    }
}

/// An attachment as the document carries it, and the ATIF content part that draws it, if ATIF can.
struct Placed {
    record: AtifCadreAttachment,
    part: Option<Value>,
}

/// Map `events` (oldest first) onto a trajectory carrying `root` as its `extra.cadre`, with the
/// media in `media` placed in the bundle up to `asset_budget` decoded bytes.
///
/// # The budget is spent newest first
///
/// As the history bound keeps the newest events, the asset budget keeps the newest media: walking
/// back from the end, each blob not already in the bundle goes in while it fits, and the rest are
/// listed as `over-budget`. A blob attached twice is stored once and costs once.
#[must_use]
pub fn trajectory(
    events: Vec<PortableTranscriptEvent>,
    mut root: AtifCadreRoot,
    session_id: &str,
    media: &EventMedia,
    asset_budget: usize,
) -> AtifTrajectory {
    let mut assets: BTreeMap<String, AtifCadreAsset> = BTreeMap::new();
    let mut placed: HashMap<i64, Vec<Placed>> = HashMap::new();
    let mut spent = 0usize;
    for event in events.iter().rev() {
        let Some(attachments) = media.by_seq.get(&event.seq) else {
            continue;
        };
        // Placed newest first, then listed in the event's own order.
        let mut out: Vec<Placed> = attachments
            .iter()
            .rev()
            .map(|attachment| place(attachment, &mut assets, &mut spent, asset_budget))
            .collect();
        out.reverse();
        placed.insert(event.seq, out);
    }

    let mut builder = Builder {
        placed,
        synthetic: media.synthetic.clone(),
        ..Builder::default()
    };
    for event in events {
        builder.push(event);
    }
    if !assets.is_empty() {
        root.assets = Some(assets);
    }
    let first_model = builder.first_model.clone();
    let mut steps: Vec<AtifStep> = builder.steps.into_iter().map(Draft::finish).collect();
    if steps.is_empty() {
        // ATIF requires one step. An empty history is one system step holding no events, which a
        // reader turns back into no events.
        steps.push(system_draft(None, String::new()).finish());
    }
    for (index, step) in steps.iter_mut().enumerate() {
        step.step_id = i64::try_from(index + 1).unwrap_or(i64::MAX);
    }
    let notes = (!root.coverage.complete).then(|| {
        format!(
            "The oldest {} events of this session's history were omitted to keep the projection \
             within its size bound; extra.cadre.coverage has the numbers.",
            root.coverage.omitted_events
        )
    });
    AtifTrajectory {
        schema_version: ATIF_SCHEMA_VERSION.to_owned(),
        session_id: Some(session_id.to_owned()),
        trajectory_id: None,
        agent: AtifAgent {
            name: agent_name(&root.provider).to_owned(),
            // The vendor transcript records its CLI version, but nothing in the normalized history
            // carries it, and ATIF requires the member.
            version: "unknown".to_owned(),
            model_name: first_model,
        },
        steps,
        notes,
        extra: AtifTrajectoryExtra { cadre: root },
    }
}

/// Decide one attachment: into the bundle while the budget allows, `missing` otherwise.
fn place(
    attachment: &Attachment,
    assets: &mut BTreeMap<String, AtifCadreAsset>,
    spent: &mut usize,
    budget: usize,
) -> Placed {
    let mut record = AtifCadreAttachment {
        media_type: attachment.media_type.clone(),
        name: attachment.name.clone(),
        size: None,
        asset: None,
        missing: None,
        inband: attachment.inband.then_some(true),
    };
    let blob = match &attachment.content {
        Ok(blob) => blob,
        Err(reason) => {
            record.missing = Some(reason.as_str().to_owned());
            record.asset.clone_from(&attachment.address);
            return Placed { record, part: None };
        }
    };
    record.size = Some(i64::try_from(blob.bytes.len()).unwrap_or(i64::MAX));
    // The address is named even when the bytes do not fit: an in-band token is that address, and a
    // reader has to find the token to blank it.
    record.asset = Some(blob.sha256.clone());
    let stored = assets.contains_key(&blob.sha256);
    if !stored && *spent + blob.bytes.len() > budget {
        record.missing = Some(MissingReason::OverBudget.as_str().to_owned());
        return Placed { record, part: None };
    }
    if !stored {
        *spent += blob.bytes.len();
        assets.insert(
            blob.sha256.clone(),
            AtifCadreAsset {
                media_type: attachment.media_type.clone(),
                size: i64::try_from(blob.bytes.len()).unwrap_or(i64::MAX),
                data: base64::engine::general_purpose::STANDARD.encode(&blob.bytes),
            },
        );
    }
    // The part names the type the blob is **stored** under, not this mention's: one blob attached
    // once as `image/png` and once as something else is one file, and an export writes it once, under
    // the stored type. A part that named another type would name a path the export never writes.
    let stored_type = assets
        .get(&blob.sha256)
        .map_or(attachment.media_type.as_str(), |asset| {
            asset.media_type.as_str()
        });
    let part = atif_image_extension(stored_type).map(|ext| {
        json!({
            "type": "image",
            "source": {
                "media_type": stored_type,
                "path": format!("images/{}.{ext}", blob.sha256),
            },
        })
    });
    Placed { record, part }
}

/// The ATIF `agent.name` for a provider: Harbor's own names where it has one.
fn agent_name(provider: &str) -> &str {
    match provider {
        "claude" => "claude-code",
        other => other,
    }
}

/// A step under construction: the message parts are kept apart until the end, when one becomes a
/// string and several a content-part array.
struct Draft {
    step: AtifStep,
    texts: Vec<String>,
    /// Image content parts, after the text parts: a lifted text's `index` counts texts only.
    parts: Vec<Value>,
    events: Vec<Value>,
    /// Results attached since the step opened: the model was called again after them.
    answered: bool,
}

impl Draft {
    fn finish(mut self) -> AtifStep {
        self.step.message = Some(match (self.texts.len(), self.parts.is_empty()) {
            (0, true) => self.step.message.take().unwrap_or_else(|| json!("")),
            (1, true) => Value::String(self.texts.remove(0)),
            _ => Value::Array(
                self.texts
                    .into_iter()
                    .map(|text| json!({ "type": "text", "text": text }))
                    .chain(self.parts)
                    .collect(),
            ),
        });
        if !self.events.is_empty() {
            self.step.extra.get_or_insert_with(empty_step_extra).cadre = Some(AtifCadreEvents {
                events: self.events,
            });
        }
        self.step
    }

    fn has_output(&self) -> bool {
        !self.texts.is_empty()
            || self.step.reasoning_content.is_some()
            || self.step.tool_calls.as_ref().is_some_and(|c| !c.is_empty())
    }
}

#[derive(Default)]
struct Builder {
    steps: Vec<Draft>,
    /// The agent step new output joins, if any.
    open_agent: Option<usize>,
    /// Which step holds each tool call, by `toolCallId`.
    call_owner: HashMap<String, usize>,
    /// Calls that already have their result.
    answered: HashSet<String>,
    model: Option<String>,
    effort: Option<String>,
    first_model: Option<String>,
    /// Each event's attachments, decided against the budget.
    placed: HashMap<i64, Vec<Placed>>,
    synthetic: HashSet<i64>,
}

impl Builder {
    /// Attach the event's media to its record, returning the content parts that draw it.
    fn attach(&mut self, record: &mut AtifCadreEvent) -> Vec<Value> {
        if self.synthetic.contains(&record.seq) {
            record.synthetic = Some(true);
        }
        let Some(placed) = self.placed.remove(&record.seq) else {
            return Vec::new();
        };
        let mut parts = Vec::new();
        let mut list = Vec::new();
        for Placed { record, part } in placed {
            list.push(record);
            parts.extend(part);
        }
        record.attachments = Some(list);
        parts
    }

    fn push(&mut self, event: PortableTranscriptEvent) {
        let kind = event.event.kind.clone();
        let data = event.event.data.clone();
        match kind.as_str() {
            "user_message" => self.user(event),
            "assistant_text" => self.assistant_text(event),
            "agent_thought_chunk" => self.reasoning(event, "text"),
            "status" if phase(data.as_ref()) == Some(THINKING_PHASE) => {
                self.reasoning(event, "detail");
            }
            "status" if matches!(phase(data.as_ref()), Some("compact_summary" | "compacted")) => {
                self.compaction(event);
            }
            "status" if phase(data.as_ref()) == Some("session_metadata") => {
                let data = data.as_ref();
                if let Some(model) = string_at(data, "model") {
                    self.first_model.get_or_insert_with(|| model.clone());
                    self.model = Some(model);
                }
                if let Some(effort) = string_at(data, "reasoningEffort") {
                    self.effort = Some(effort);
                }
                self.system(event);
            }
            "tool_call" => self.tool_call(event),
            "tool_result" => self.tool_result(event),
            "error" => {
                let (record, lifted) = lift(event, "message", AtifLiftTarget::Message, Some(0));
                let mut draft = system_draft(Some(record.ts.clone()), String::new());
                if let Some(text) = lifted {
                    draft.texts.push(text);
                }
                draft.events.push(to_value(&record));
                self.steps.push(draft);
            }
            _ => self.system(event),
        }
    }

    fn user(&mut self, event: PortableTranscriptEvent) {
        self.open_agent = None;
        let (mut record, lifted) = lift(event, "text", AtifLiftTarget::Message, Some(0));
        let parts = self.attach(&mut record);
        let mut draft = draft(AtifStepSource::User, Some(record.ts.clone()));
        // An empty lifted text (a synthetic image-only turn) is still the first text part, so the
        // lift's `index: 0` names it whatever follows.
        draft.texts.extend(lifted);
        draft.parts = parts;
        draft.events.push(to_value(&record));
        self.steps.push(draft);
    }

    fn assistant_text(&mut self, event: PortableTranscriptEvent) {
        let at = self.agent_step(&event.ts, false);
        let index = self.steps[at].texts.len();
        let (record, lifted) = lift(
            event,
            "text",
            AtifLiftTarget::Message,
            Some(i64::try_from(index).unwrap_or(i64::MAX)),
        );
        let draft = &mut self.steps[at];
        draft.texts.extend(lifted);
        draft.events.push(to_value(&record));
    }

    /// Reasoning opens a new step when the open one has already produced output: a model reasons
    /// before it answers, so reasoning after an answer is the next call.
    fn reasoning(&mut self, event: PortableTranscriptEvent, key: &str) {
        let at = self.agent_step(&event.ts, true);
        let (record, lifted) = lift(event, key, AtifLiftTarget::Reasoning, None);
        let draft = &mut self.steps[at];
        draft.step.reasoning_content = lifted;
        draft.events.push(to_value(&record));
    }

    fn tool_call(&mut self, event: PortableTranscriptEvent) {
        let data = event.event.data.as_ref();
        let id = string_at(data, "toolCallId");
        let name = string_at(data, "name");
        let (Some(id), Some(name)) = (id, name) else {
            // ATIF requires both; a call without them is recorded, not invented.
            return self.system(event);
        };
        if self.call_owner.contains_key(&id) {
            // A second call under one id would make `source_call_id` ambiguous.
            return self.system(event);
        }
        let at = self.agent_step(&event.ts, false);
        let input_is_object = data
            .and_then(|d| d.get("input"))
            .is_some_and(Value::is_object);
        let mut record = record(event);
        let mut arguments = std::collections::BTreeMap::new();
        if let Some(Value::Object(map)) = record.data.as_mut() {
            map.remove("toolCallId");
            map.remove("name");
            if input_is_object {
                if let Some(Value::Object(input)) = map.remove("input") {
                    arguments.extend(input);
                }
            }
        }
        record.lift = Some(AtifLift {
            to: AtifLiftTarget::ToolCall,
            key: input_is_object.then(|| "input".to_owned()),
            index: None,
        });
        self.steps[at]
            .step
            .tool_calls
            .get_or_insert_with(Vec::new)
            .push(AtifToolCall {
                tool_call_id: id.clone(),
                function_name: name,
                arguments,
                extra: Some(AtifToolCallExtra {
                    cadre: Some(AtifCadreEvents {
                        events: vec![to_value(&record)],
                    }),
                }),
            });
        self.call_owner.insert(id, at);
    }

    fn tool_result(&mut self, event: PortableTranscriptEvent) {
        let id = string_at(event.event.data.as_ref(), "toolCallId");
        let owner = id
            .as_ref()
            .filter(|id| !self.answered.contains(*id))
            .and_then(|id| self.call_owner.get(id).copied());
        self.open_agent = None;
        let (mut record, content) = lift(event, "output", AtifLiftTarget::Observation, None);
        let source_call_id = match owner {
            Some(_) => {
                if let Some(Value::Object(map)) = record.data.as_mut() {
                    map.remove("toolCallId");
                }
                // A result whose output was not a string still names its call through the lift.
                record.lift.get_or_insert(AtifLift {
                    to: AtifLiftTarget::Observation,
                    key: None,
                    index: None,
                });
                id.clone()
            }
            None => None,
        };
        let parts = self.attach(&mut record);
        // With images, `content` is a part array whose **first** part is the lifted text â the
        // rule a reader applies to find it â followed by the image parts.
        let content = match (content, parts.is_empty()) {
            (content, true) => content.map(Value::String),
            (Some(text), false) => Some(Value::Array(
                std::iter::once(json!({ "type": "text", "text": text }))
                    .chain(parts)
                    .collect(),
            )),
            (None, false) => Some(Value::Array(parts)),
        };
        let result = AtifObservationResult {
            source_call_id,
            content,
            extra: Some(AtifObservationResultExtra {
                cadre: Some(AtifCadreEvents {
                    events: vec![to_value(&record)],
                }),
            }),
        };
        let at = if let (Some(at), Some(id)) = (owner, id) {
            self.answered.insert(id);
            at
        } else {
            // A result whose call is outside the projection, or a second one for the same call:
            // an observation on a system step, which ATIF allows without a `source_call_id`.
            self.steps
                .push(system_draft(Some(record.ts.clone()), String::new()));
            self.steps.len() - 1
        };
        let draft = &mut self.steps[at];
        draft.answered = true;
        draft
            .step
            .observation
            .get_or_insert_with(|| AtifStepObservation {
                results: Vec::new(),
            })
            .results
            .push(result);
    }

    /// ATIF Â§VII: the boundary step's observation is the summary that replaced the context.
    fn compaction(&mut self, event: PortableTranscriptEvent) {
        self.open_agent = None;
        let label = label(&event);
        let (record, summary) = lift(event, "detail", AtifLiftTarget::Observation, None);
        let mut draft = system_draft(Some(record.ts.clone()), label);
        draft.step.extra = Some(AtifStepExtra {
            cadre: None,
            context_management: Some(AtifStepExtraContextManagement {
                r#type: "compaction".to_owned(),
                boundary: "replace".to_owned(),
            }),
        });
        draft.step.observation = Some(AtifStepObservation {
            results: vec![AtifObservationResult {
                source_call_id: None,
                content: summary.map(Value::String),
                extra: Some(AtifObservationResultExtra {
                    cadre: Some(AtifCadreEvents {
                        events: vec![to_value(&record)],
                    }),
                }),
            }],
        });
        self.steps.push(draft);
    }

    /// Everything ATIF has no field for: a system step whose message is a label, and whose
    /// `extra.cadre` is the whole event.
    fn system(&mut self, event: PortableTranscriptEvent) {
        let label = label(&event);
        let record = record(event);
        let mut draft = system_draft(Some(record.ts.clone()), label);
        draft.events.push(to_value(&record));
        self.steps.push(draft);
    }

    /// The agent step new output joins, opening one when there is none, when the open one has
    /// been answered (the model was called again), or â for reasoning â when it already has output.
    fn agent_step(&mut self, ts: &str, reasoning: bool) -> usize {
        if let Some(at) = self.open_agent {
            let draft = &self.steps[at];
            if !draft.answered && !(reasoning && draft.has_output()) {
                return at;
            }
        }
        let mut draft = draft(AtifStepSource::Agent, Some(ts.to_owned()));
        draft.step.model_name = self.model.clone();
        draft.step.reasoning_effort = self.effort.clone();
        self.steps.push(draft);
        let at = self.steps.len() - 1;
        self.open_agent = Some(at);
        at
    }
}

fn draft(source: AtifStepSource, timestamp: Option<String>) -> Draft {
    Draft {
        step: AtifStep {
            step_id: 0,
            timestamp,
            source,
            model_name: None,
            reasoning_effort: None,
            message: None,
            reasoning_content: None,
            tool_calls: None,
            observation: None,
            extra: None,
        },
        texts: Vec::new(),
        parts: Vec::new(),
        events: Vec::new(),
        answered: false,
    }
}

fn system_draft(timestamp: Option<String>, label: String) -> Draft {
    let mut draft = draft(AtifStepSource::System, timestamp);
    draft.step.message = Some(Value::String(label));
    draft
}

fn empty_step_extra() -> AtifStepExtra {
    AtifStepExtra {
        cadre: None,
        context_management: None,
    }
}

/// A system step's message: what happened, for an ATIF reader. Never content â a CADRE reader
/// ignores it unless a record's lift points at it.
fn label(event: &PortableTranscriptEvent) -> String {
    match phase(event.event.data.as_ref()) {
        Some(phase) if event.event.kind == "status" => format!("cadre:status/{phase}"),
        _ => format!("cadre:{}", event.event.kind),
    }
}

fn record(event: PortableTranscriptEvent) -> AtifCadreEvent {
    AtifCadreEvent {
        seq: event.seq,
        ts: event.ts,
        kind: event.event.kind,
        source_id: event.source_id,
        data: event.event.data,
        lift: None,
        attachments: None,
        synthetic: None,
    }
}

/// Move `data[key]` out of the event when it is a string, and say where it went.
fn lift(
    event: PortableTranscriptEvent,
    key: &str,
    to: AtifLiftTarget,
    index: Option<i64>,
) -> (AtifCadreEvent, Option<String>) {
    let mut record = record(event);
    let lifted = match record.data.as_mut() {
        Some(Value::Object(map)) if map.get(key).is_some_and(Value::is_string) => {
            map.remove(key).and_then(|v| v.as_str().map(str::to_owned))
        }
        _ => None,
    };
    if lifted.is_some() {
        record.lift = Some(AtifLift {
            to,
            key: Some(key.to_owned()),
            index,
        });
    }
    (record, lifted)
}

fn to_value(record: &AtifCadreEvent) -> Value {
    serde_json::to_value(record).unwrap_or(Value::Null)
}

fn phase(data: Option<&Value>) -> Option<&str> {
    data?.get("phase")?.as_str()
}

fn string_at(data: Option<&Value>, key: &str) -> Option<String> {
    data?.get(key)?.as_str().map(str::to_owned)
}

/// Invert [`trajectory`]: the events a reader recovers, ordered by `seq`. The production reader is
/// `packages/client/src/crypto/portable-transcript.ts`; this one exists to prove the mapping
/// loses nothing, and the two are held together by the shared fixture in `tests/fixtures/atif`.
#[cfg(test)]
pub(crate) fn recover(doc: &AtifTrajectory) -> Vec<PortableTranscriptEvent> {
    use cadre_protocol::generated::PortableTranscriptEventEvent;
    use serde_json::Map;

    fn restore(
        raw: &Value,
        step: &AtifStep,
        call: Option<&AtifToolCall>,
        result: Option<&AtifObservationResult>,
        assets: &BTreeMap<String, AtifCadreAsset>,
    ) -> Option<PortableTranscriptEvent> {
        let record: AtifCadreEvent = serde_json::from_value(raw.clone()).expect("a record");
        // Not a `session.history` event: the bundle made it to carry media.
        if record.synthetic == Some(true) {
            return None;
        }
        let mut data = record.data.clone();
        if let Some(lift) = &record.lift {
            let map: &mut Map<String, Value> = match data.get_or_insert_with(|| json!({})) {
                Value::Object(map) => map,
                other => panic!("a lifted record's data is an object, got {other}"),
            };
            match lift.to {
                AtifLiftTarget::Message => {
                    let text = match step.message.as_ref().expect("a message") {
                        Value::String(text) => text.clone(),
                        Value::Array(parts) => parts
                            [usize::try_from(lift.index.unwrap_or(0)).expect("index")]["text"]
                            .as_str()
                            .expect("a text part")
                            .to_owned(),
                        other => panic!("message {other}"),
                    };
                    map.insert(lift.key.clone().expect("key"), Value::String(text));
                }
                AtifLiftTarget::Reasoning => {
                    map.insert(
                        lift.key.clone().expect("key"),
                        Value::String(step.reasoning_content.clone().expect("reasoning")),
                    );
                }
                AtifLiftTarget::ToolCall => {
                    let call = call.expect("a tool call");
                    map.insert("toolCallId".into(), json!(call.tool_call_id));
                    map.insert("name".into(), json!(call.function_name));
                    if lift.key.as_deref() == Some("input") {
                        map.insert(
                            "input".into(),
                            Value::Object(call.arguments.clone().into_iter().collect()),
                        );
                    }
                }
                AtifLiftTarget::Observation => {
                    let result = result.expect("a result");
                    if let Some(id) = &result.source_call_id {
                        map.insert("toolCallId".into(), json!(id));
                    }
                    if let Some(key) = &lift.key {
                        let content = match result.content.clone().expect("content") {
                            Value::Array(parts) => parts[0]["text"].clone(),
                            other => other,
                        };
                        map.insert(key.clone(), content);
                    }
                }
            }
        }
        // In band: each token back to the base64 it replaced, or to nothing when it is missing.
        for attachment in record.attachments.iter().flatten() {
            if attachment.inband != Some(true) {
                continue;
            }
            let Some(Value::String(output)) = data.as_mut().and_then(|d| d.get_mut("output"))
            else {
                continue;
            };
            let sha = attachment.asset.clone().unwrap_or_default();
            let with = assets
                .get(&sha)
                .map(|asset| asset.data.clone())
                .unwrap_or_default();
            *output = output.replace(
                &format!("\"{}\"", crate::media::token(&sha)),
                &format!("\"{with}\""),
            );
        }
        Some(PortableTranscriptEvent {
            seq: record.seq,
            ts: record.ts,
            event: PortableTranscriptEventEvent {
                kind: record.kind,
                data,
            },
            source_id: record.source_id,
        })
    }

    let assets = doc.extra.cadre.assets.clone().unwrap_or_default();
    let mut out = Vec::new();
    for step in &doc.steps {
        let records =
            |extra: Option<&AtifCadreEvents>| extra.map(|e| e.events.clone()).unwrap_or_default();
        for raw in records(step.extra.as_ref().and_then(|e| e.cadre.as_ref())) {
            out.extend(restore(&raw, step, None, None, &assets));
        }
        for call in step.tool_calls.iter().flatten() {
            for raw in records(call.extra.as_ref().and_then(|e| e.cadre.as_ref())) {
                out.extend(restore(&raw, step, Some(call), None, &assets));
            }
        }
        for result in step.observation.iter().flat_map(|o| &o.results) {
            for raw in records(result.extra.as_ref().and_then(|e| e.cadre.as_ref())) {
                out.extend(restore(&raw, step, None, Some(result), &assets));
            }
        }
    }
    out.sort_by_key(|event| event.seq);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::{
        AtifCadreRootProducer, PortableExecutionEvidence, PortableTranscriptCoverage,
    };

    const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/atif");

    fn fixture_events() -> Vec<PortableTranscriptEvent> {
        let text = std::fs::read_to_string(format!("{FIXTURE}/events.json")).expect("fixture");
        serde_json::from_str(&text).expect("events")
    }

    fn root(complete: bool) -> AtifCadreRoot {
        AtifCadreRoot {
            format: "cadre.portable-transcript".to_owned(),
            version: 2,
            provider: "claude".to_owned(),
            revision: 1,
            produced_at: "2026-10-13T00:00:00.000Z".to_owned(),
            producer: AtifCadreRootProducer {
                name: "cadred test".to_owned(),
                reader: "cadre-adapter/history.read_full".to_owned(),
            },
            coverage: PortableTranscriptCoverage {
                complete,
                source_bytes: 4096,
                omitted_events: if complete { 0 } else { 3 },
            },
            evidence: vec![PortableExecutionEvidence {
                execution_id: "t1".to_owned(),
                source: "tool".to_owned(),
                call_seq: Some(22),
                result_seq: Some(40),
                succeeded: Some(false),
            }],
            assets: None,
        }
    }

    /// **The contract**: whatever the mapping does to the events, a reader recovers them exactly â
    /// every kind, every edge (a call with no id, a duplicate id, a result whose call was cut, a
    /// second result, non-string text and output, an event with no data, a kind nobody has heard
    /// of).
    #[test]
    fn every_event_survives_the_round_trip() {
        let events = fixture_events();
        let doc = trajectory(
            events.clone(),
            root(true),
            "s-1",
            &EventMedia::default(),
            usize::MAX,
        );
        assert_eq!(recover(&doc), events);
    }

    /// The golden document, which `packages/client/src/crypto/portable-transcript.test.ts` reads
    /// back with the production reader â so the two languages are held to one document. Rewrite it
    /// with `CADRE_UPDATE_GOLDEN=1` after a deliberate change, and re-run Harbor's validator on it
    /// (`python -m harbor.utils.trajectory_validator`).
    #[test]
    fn the_golden_trajectory_is_what_the_mapping_writes() {
        let doc = trajectory(
            fixture_events(),
            root(true),
            "s-1",
            &EventMedia::default(),
            usize::MAX,
        );
        let written = format!("{}\n", serde_json::to_string_pretty(&doc).expect("json"));
        let path = format!("{FIXTURE}/trajectory.json");
        if std::env::var_os("CADRE_UPDATE_GOLDEN").is_some() {
            std::fs::write(&path, &written).expect("write golden");
        }
        let golden = std::fs::read_to_string(&path).expect("golden; set CADRE_UPDATE_GOLDEN=1");
        // Compared as JSON, not as bytes: whether `serde_json` keeps insertion order depends on
        // which other crates the build unifies its features with, so the key order of `data` differs
        // between `-p cadre-adapter` and `--workspace` while the document does not.
        let golden: Value = serde_json::from_str(&golden).expect("golden is JSON");
        assert_eq!(
            serde_json::to_value(&doc).expect("json"),
            golden,
            "the mapping changed; see the doc comment"
        );
    }

    /// The ATIF a CADRE-blind consumer sees: real content in the real members.
    #[test]
    fn the_steps_carry_the_content_in_atif_members() {
        let doc = trajectory(
            fixture_events(),
            root(true),
            "s-1",
            &EventMedia::default(),
            usize::MAX,
        );
        let ids: Vec<i64> = doc.steps.iter().map(|s| s.step_id).collect();
        assert_eq!(
            ids,
            (1..=i64::try_from(ids.len()).expect("len")).collect::<Vec<_>>()
        );
        assert_eq!(doc.agent.model_name.as_deref(), Some("claude-opus-5-5"));

        let user = doc
            .steps
            .iter()
            .find(|s| s.source == AtifStepSource::User)
            .expect("a user step");
        assert_eq!(user.message, Some(json!("fix the build")));

        let agents: Vec<&AtifStep> = doc
            .steps
            .iter()
            .filter(|s| s.source == AtifStepSource::Agent)
            .collect();
        // The first inference: reasoning, text and a call, answered by its (failed) result â even
        // though a plan, a permission request and an approval came between.
        let first = agents[0];
        assert_eq!(
            first.reasoning_content.as_deref(),
            Some("The build fails on a.rs.")
        );
        assert_eq!(first.message, Some(json!("Let me look.")));
        assert_eq!(first.model_name.as_deref(), Some("claude-opus-5-5"));
        assert_eq!(first.reasoning_effort.as_deref(), Some("high"));
        let result = &first.observation.as_ref().expect("observation").results[0];
        assert_eq!(result.source_call_id.as_deref(), Some("t1"));
        assert_eq!(
            result.content,
            Some(json!("error[E0308]: mismatched types"))
        );
        // The second, after the result: two texts are two content parts, and a call whose input is
        // not an object has `{}` for arguments.
        let second = agents[1];
        assert_eq!(
            second.message,
            Some(json!([
                { "type": "text", "text": "A type mismatch." },
                { "type": "text", "text": "Fixing it now." }
            ]))
        );
        let calls = second.tool_calls.as_ref().expect("calls");
        assert_eq!(
            calls.len(),
            1,
            "the id-less and the duplicate call are system steps"
        );
        assert!(calls[0].arguments.is_empty());
        // Reasoning after output opens the next step.
        assert_eq!(
            agents.last().expect("last").reasoning_content.as_deref(),
            Some("Reasoning after output is the next call.")
        );

        // A compaction is ATIF's own boundary, with the summary as its observation.
        let compaction = doc
            .steps
            .iter()
            .find(|s| {
                s.extra
                    .as_ref()
                    .is_some_and(|e| e.context_management.is_some())
            })
            .expect("a compaction step");
        assert_eq!(compaction.source, AtifStepSource::System);
        assert_eq!(
            compaction.observation.as_ref().expect("summary").results[0].content,
            Some(json!("We fixed a type mismatch in a.rs."))
        );

        // System steps hold no agent-only member, which Harbor rejects.
        for step in doc
            .steps
            .iter()
            .filter(|s| s.source != AtifStepSource::Agent)
        {
            assert!(step.model_name.is_none() && step.reasoning_content.is_none());
            assert!(step.tool_calls.is_none() && step.reasoning_effort.is_none());
        }
        // An error's message is its step's message; everything else is a label.
        assert!(doc
            .steps
            .iter()
            .any(|s| s.message == Some(json!("rate limited"))));
        assert!(doc
            .steps
            .iter()
            .any(|s| s.message == Some(json!("cadre:acme.deploy"))));
    }

    /// ATIF requires one step, so an empty history is one system step that holds no events.
    #[test]
    fn an_empty_history_is_one_empty_system_step() {
        let doc = trajectory(
            Vec::new(),
            root(true),
            "s-1",
            &EventMedia::default(),
            usize::MAX,
        );
        assert_eq!(doc.steps.len(), 1);
        assert_eq!(doc.steps[0].source, AtifStepSource::System);
        assert_eq!(doc.steps[0].message, Some(json!("")));
        assert!(recover(&doc).is_empty());
    }

    /// A partial projection says so in `notes`, the member an ATIF-only reader has for it.
    #[test]
    fn a_partial_projection_says_so_in_notes() {
        let doc = trajectory(
            fixture_events(),
            root(false),
            "s-1",
            &EventMedia::default(),
            usize::MAX,
        );
        assert!(doc
            .notes
            .as_deref()
            .is_some_and(|n| n.contains("oldest 3 events")));
    }
}
