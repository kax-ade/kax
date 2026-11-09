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
    AtifCadreRootSubagents, AtifFinalMetrics, AtifLift, AtifLiftTarget, AtifMetrics,
    AtifMetricsExtra, AtifObservationResult, AtifObservationResultExtra, AtifStep, AtifStepExtra,
    AtifStepExtraContextManagement, AtifStepObservation, AtifStepSource, AtifSubagentTrajectoryRef,
    AtifToolCall, AtifToolCallExtra, AtifTrajectory, AtifTrajectoryExtra, PortableTranscriptEvent,
};
use serde_json::{json, Value};

use crate::media::{Blob, MissingReason};

/// The ATIF version written. Mirrors `ATIF_SCHEMA_VERSION`.
pub const ATIF_SCHEMA_VERSION: &str = "ATIF-v1.7";

/// Whether an event with this `seq` came from the record at `offset` of length `len`, by the same
/// rule the history reader numbers events with.
pub(crate) fn holds(offset: u64, len: u64, seq: i64) -> bool {
    u64::try_from(seq).is_ok_and(|seq| seq >= offset && seq < offset + len)
}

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

/// What the vendor recorded about the calls behind the events: usage, and the subagents spawned.
///
/// Usage marks are placed once every step exists (see [`Builder::assign_usage`]);
/// a subagent link is looked up by the event that names its spawn.
#[derive(Clone, Debug, Default)]
pub struct EventFacts {
    /// The vendor CLI's own version, off the transcript's records.
    pub version: Option<String>,
    /// One entry per model call, in `after` order.
    pub usage: Vec<crate::facts::UsageMark>,
    pub subagents: Vec<crate::facts::SubagentLink>,
    /// Everything embedded under `subagent_trajectories`, built by the caller: the link's `id` and
    /// the child's own trajectory.
    pub trajectories: HashMap<String, AtifTrajectory>,
}

/// The ATIF image content part types: RFC 0001 §ContentPart allows these four and no others.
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
    facts: &EventFacts,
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
        usage: facts.usage.clone(),
        subagents: facts.subagents.clone(),
        embedded: facts.trajectories.clone(),
        ..Builder::default()
    };
    for event in events {
        builder.push(event);
    }
    builder.assign_usage();
    if !assets.is_empty() {
        root.assets = Some(assets);
    }
    let subagents = builder.subagents_embedded.clone();
    let embedded_count = i64::try_from(subagents.len()).unwrap_or(i64::MAX);
    let omitted =
        i64::try_from(facts.subagents.len().saturating_sub(subagents.len())).unwrap_or(i64::MAX);
    if !facts.subagents.is_empty() {
        root.subagents = Some(AtifCadreRootSubagents {
            embedded: embedded_count,
            omitted,
        });
    }
    let first_model = builder.first_model.clone();
    let final_metrics = builder.final_metrics();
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
            // The vendor CLI's own version, off the transcript's records. ATIF requires the member,
            // so a transcript that does not carry one — or does not carry it in a shape this build
            // reads — says so rather than leaving it out.
            version: facts
                .version
                .clone()
                .unwrap_or_else(|| "unknown".to_owned()),
            model_name: first_model,
        },
        steps,
        notes,
        final_metrics,
        subagent_trajectories: (!subagents.is_empty()).then(|| {
            subagents
                .into_iter()
                .map(|trajectory| serde_json::to_value(trajectory).unwrap_or(Value::Null))
                .collect()
        }),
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
    /// The calls' usage, oldest first: placed by [`Builder::assign_usage`] once every step exists.
    usage: Vec<crate::facts::UsageMark>,
    /// Where each agent step started, as `(seq, Some(step index))`, and where each turn boundary
    /// (a user message, a compaction) is, as `(seq, None)`.
    agent_starts: Vec<(i64, Option<usize>)>,
    /// The subagents spawned, so the delegating result can name the right trajectory.
    subagents: Vec<crate::facts::SubagentLink>,
    /// The subagent trajectories this document embeds, by the link's `id`.
    embedded: HashMap<String, AtifTrajectory>,
    /// The trajectories actually referenced, in the order their links were met.
    subagents_embedded: Vec<AtifTrajectory>,
    /// The ids of those, so a call that matches a link more than once embeds it once.
    referenced: HashSet<String>,
}

impl Builder {
    /// Put each call's usage on the agent step that call produced.
    ///
    /// # The rule: the last agent step that **started** before the mark
    ///
    /// A mark is written after its call's output, so the call that consumed it is the newest agent
    /// step already open when it was written. That holds for both vendors' orderings, which differ:
    /// Claude repeats usage on the call's own records, while Codex writes `token_count` after the
    /// call's **tool result** — so a rule keyed on when a step *closes* gives Codex usage to the next
    /// call, or drops it, which an earlier version did.
    ///
    /// It also drops what it should. A mark whose call was trimmed by the history bound has no kept
    /// agent step started before it, so it lands nowhere rather than on the oldest kept call; the
    /// totals then describe exactly the steps the document holds. And a turn boundary — a user
    /// message, a compaction — counts as a start that owns nothing: a call after it that produced
    /// no step (only redacted thinking, or a compaction's own summary call) is dropped rather than
    /// charged to the agent step of the turn before.
    ///
    /// Several marks on one step are several calls whose output could not be told apart: they are
    /// summed, and `llm_call_count` says how many.
    fn assign_usage(&mut self) {
        let marks = std::mem::take(&mut self.usage);
        self.agent_starts.sort_unstable();
        let mut per_step: HashMap<usize, (crate::facts::Usage, i64)> = HashMap::new();
        for mark in marks {
            // `agent_starts` is in increasing `seq` order: the last start before the mark.
            let at = self
                .agent_starts
                .partition_point(|(start, _)| *start < mark.after);
            let Some(&(_, Some(step))) = at.checked_sub(1).and_then(|i| self.agent_starts.get(i))
            else {
                continue;
            };
            let entry = per_step.entry(step).or_default();
            entry.0.add(&mark.usage);
            entry.1 += 1;
        }
        for (step, (usage, calls)) in per_step {
            let draft = &mut self.steps[step].step;
            draft.metrics = Some(AtifMetrics {
                prompt_tokens: Some(usage.prompt),
                completion_tokens: Some(usage.completion),
                cached_tokens: Some(usage.cached),
                extra: (usage.cache_creation.is_some() || usage.reasoning.is_some()).then_some(
                    AtifMetricsExtra {
                        cache_creation_input_tokens: usage.cache_creation,
                        reasoning_output_tokens: usage.reasoning,
                    },
                ),
            });
            draft.llm_call_count = Some(calls);
        }
    }

    /// The subagent a record spawned, when its transcript is embedded in this document. The first
    /// call that names it embeds it; a later call matching the same link references it again.
    fn subagent_ref(&mut self, seq: i64) -> Option<AtifSubagentTrajectoryRef> {
        let link = self
            .subagents
            .iter()
            .find(|link| holds(link.offset, link.len, seq))?;
        let trajectory = self.embedded.get(&link.id)?.clone();
        let session_id = trajectory.session_id.clone();
        if self.referenced.insert(link.id.clone()) {
            self.subagents_embedded.push(trajectory);
        }
        Some(AtifSubagentTrajectoryRef {
            trajectory_id: link.id.clone(),
            session_id,
        })
    }

    /// The steps' metrics and counts, summed and stated as the document's totals.
    fn final_metrics(&self) -> Option<AtifFinalMetrics> {
        let steps: Vec<&AtifStep> = self.steps.iter().map(|draft| &draft.step).collect();
        let sum = |f: fn(&AtifMetrics) -> Option<i64>| -> Option<i64> {
            let mut total: Option<i64> = None;
            for step in &steps {
                if let Some(value) = step.metrics.as_ref().and_then(f) {
                    total = Some(total.unwrap_or(0) + value);
                }
            }
            total
        };
        let total_steps = i64::try_from(steps.len()).unwrap_or(i64::MAX);
        let prompt = sum(|m| m.prompt_tokens);
        let completion = sum(|m| m.completion_tokens);
        let cached = sum(|m| m.cached_tokens);
        (prompt.is_some() || completion.is_some() || cached.is_some()).then_some(AtifFinalMetrics {
            total_prompt_tokens: prompt,
            total_completion_tokens: completion,
            total_cached_tokens: cached,
            total_steps: Some(total_steps),
        })
    }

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
        self.agent_starts.push((event.seq, None));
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
        let at = self.agent_step(&event.ts, false, event.seq);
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
        let at = self.agent_step(&event.ts, true, event.seq);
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
        let at = self.agent_step(&event.ts, false, event.seq);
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
        // With images, `content` is a part array whose **first** part is the lifted text — the
        // rule a reader applies to find it — followed by the image parts.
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
            // The call that delegated names the subagent's trajectory, when the document holds it.
            subagent_trajectory_ref: self
                .subagent_ref(record.seq)
                .map(|reference| vec![reference]),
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

    /// ATIF §VII: the boundary step's observation is the summary that replaced the context.
    fn compaction(&mut self, event: PortableTranscriptEvent) {
        self.open_agent = None;
        self.agent_starts.push((event.seq, None));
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
                subagent_trajectory_ref: None,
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
        // A spawn that is not a tool result — Codex's `SubAgentActivity`, which the normalizer
        // draws as a status — names its subagent from an observation on its own system step, which
        // ATIF allows. Without this a Codex child is never referenced, so never embedded.
        if let Some(reference) = self.subagent_ref(record.seq) {
            draft.step.observation = Some(AtifStepObservation {
                results: vec![AtifObservationResult {
                    source_call_id: None,
                    content: None,
                    subagent_trajectory_ref: Some(vec![reference]),
                    extra: None,
                }],
            });
        }
        draft.events.push(to_value(&record));
        self.steps.push(draft);
    }

    /// The agent step new output joins, opening one when there is none, when the open one has
    /// been answered (the model was called again), or — for reasoning — when it already has output.
    /// The agent step new output joins, opening one when there is none, when the open one has
    /// been answered (the model was called again), or (for reasoning) when it already has output.
    ///
    /// `seq` is the event prompting this: where the new step starts, for [`Builder::assign_usage`].
    fn agent_step(&mut self, ts: &str, reasoning: bool, seq: i64) -> usize {
        if let Some(at) = self.open_agent {
            let draft = &self.steps[at];
            if !(draft.answered || (reasoning && draft.has_output())) {
                return at;
            }
        }
        let mut draft = draft(AtifStepSource::Agent, Some(ts.to_owned()));
        draft.step.model_name = self.model.clone();
        draft.step.reasoning_effort = self.effort.clone();
        self.steps.push(draft);
        let at = self.steps.len() - 1;
        self.open_agent = Some(at);
        self.agent_starts.push((seq, Some(at)));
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
            metrics: None,
            llm_call_count: None,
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

/// A system step's message: what happened, for an ATIF reader. Never content — a CADRE reader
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
        PortableTranscriptEventEvent,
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
            subagents: None,
        }
    }

    /// **The contract**: whatever the mapping does to the events, a reader recovers them exactly —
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
            &EventFacts::default(),
            usize::MAX,
        );
        assert_eq!(recover(&doc), events);
    }

    /// The golden document, which `packages/client/src/crypto/portable-transcript.test.ts` reads
    /// back with the production reader — so the two languages are held to one document. Rewrite it
    /// with `CADRE_UPDATE_GOLDEN=1` after a deliberate change, and re-run Harbor's validator on it
    /// (`python -m harbor.utils.trajectory_validator`).
    #[test]
    fn the_golden_trajectory_is_what_the_mapping_writes() {
        let doc = trajectory(
            fixture_events(),
            root(true),
            "s-1",
            &EventMedia::default(),
            &EventFacts::default(),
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
            &EventFacts::default(),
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
        // The first inference: reasoning, text and a call, answered by its (failed) result — even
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
            &EventFacts::default(),
            usize::MAX,
        );
        assert_eq!(doc.steps.len(), 1);
        assert_eq!(doc.steps[0].source, AtifStepSource::System);
        assert_eq!(doc.steps[0].message, Some(json!("")));
        assert!(recover(&doc).is_empty());
    }

    /// A partial projection says so in `notes`, the member an ATIF-only reader has for it.
    /// The CLI's version, off the transcript, reaches `agent.version`; a transcript that carries
    /// none says `unknown` rather than leaving the required member out.
    #[test]
    fn the_agents_version_comes_from_the_transcript() {
        let doc = trajectory(
            fixture_events(),
            root(true),
            "s-1",
            &EventMedia::default(),
            &EventFacts {
                version: Some("2.1.280".to_owned()),
                ..EventFacts::default()
            },
            usize::MAX,
        );
        assert_eq!(doc.agent.version, "2.1.280");
        let unknown = trajectory(
            fixture_events(),
            root(true),
            "s-1",
            &EventMedia::default(),
            &EventFacts::default(),
            usize::MAX,
        );
        assert_eq!(unknown.agent.version, "unknown");
    }

    /// One event of a given kind at a given `seq`, which stands in for the byte offset.
    fn at(seq: i64, kind: &str, data: Value) -> PortableTranscriptEvent {
        PortableTranscriptEvent {
            seq,
            ts: "2026-10-01T00:00:00.000Z".to_owned(),
            event: PortableTranscriptEventEvent {
                kind: kind.to_owned(),
                data: Some(data),
            },
            source_id: None,
        }
    }

    /// Each call's usage lands on the step the call produced, and the document totals them.
    ///
    /// Two calls: one that answers with text and a tool call, and one that answers with text. The
    /// marks sit right after each call's last record, as a vendor writes them.
    #[test]
    fn usage_lands_on_the_step_it_paid_for() {
        let usage = |prompt: i64, completion: i64| crate::facts::Usage {
            prompt,
            completion,
            cached: prompt / 2,
            cache_creation: Some(10),
            reasoning: None,
        };
        let events = vec![
            at(0, "user_message", json!({ "text": "hi" })),
            at(100, "assistant_text", json!({ "text": "one" })),
            at(
                200,
                "tool_call",
                json!({ "toolCallId": "t1", "name": "Bash", "input": {} }),
            ),
            // Call 1's usage is recorded once the call's records are written.
            at(
                300,
                "tool_result",
                json!({ "toolCallId": "t1", "output": "ok", "isError": false }),
            ),
            at(400, "assistant_text", json!({ "text": "two" })),
            at(500, "user_message", json!({ "text": "bye" })),
        ];
        let facts = EventFacts {
            usage: vec![
                crate::facts::UsageMark {
                    after: 300,
                    usage: usage(100, 20),
                },
                crate::facts::UsageMark {
                    after: 450,
                    usage: usage(300, 40),
                },
            ],
            ..EventFacts::default()
        };
        let doc = trajectory(
            events,
            root(true),
            "s-1",
            &EventMedia::default(),
            &facts,
            usize::MAX,
        );
        let with_metrics: Vec<(&AtifStep, &AtifMetrics)> = doc
            .steps
            .iter()
            .filter_map(|step| step.metrics.as_ref().map(|metrics| (step, metrics)))
            .collect();
        assert_eq!(with_metrics.len(), 2, "one step per call");
        assert_eq!(with_metrics[0].1.prompt_tokens, Some(100));
        assert_eq!(with_metrics[1].1.prompt_tokens, Some(300));
        assert_eq!(with_metrics[0].0.llm_call_count, Some(1));
        assert_eq!(with_metrics[1].0.llm_call_count, Some(1));
        let totals = doc.final_metrics.expect("totals");
        assert_eq!(totals.total_prompt_tokens, Some(400));
        assert_eq!(totals.total_completion_tokens, Some(60));
        assert_eq!(totals.total_cached_tokens, Some(200));
    }

    /// Codex writes a call's `token_count` after the call's **tool result**, so the mark comes
    /// after the step has been answered. It still belongs to that call, not the next one, and the
    /// last call's mark is not lost when nothing follows it.
    #[test]
    fn codex_usage_after_the_tool_result_stays_with_its_call() {
        let usage = |prompt: i64| crate::facts::Usage {
            prompt,
            ..crate::facts::Usage::default()
        };
        let events = vec![
            at(0, "user_message", json!({ "text": "hi" })),
            at(
                100,
                "tool_call",
                json!({ "toolCallId": "a", "name": "Bash", "input": {} }),
            ),
            at(
                200,
                "tool_result",
                json!({ "toolCallId": "a", "output": "ok", "isError": false }),
            ),
            // token_count(100) at 250
            at(300, "assistant_text", json!({ "text": "b" })),
            // token_count(200) at 350, then EOF
        ];
        let facts = EventFacts {
            usage: vec![
                crate::facts::UsageMark {
                    after: 250,
                    usage: usage(100),
                },
                crate::facts::UsageMark {
                    after: 350,
                    usage: usage(200),
                },
            ],
            ..EventFacts::default()
        };
        let doc = trajectory(
            events,
            root(true),
            "s-1",
            &EventMedia::default(),
            &facts,
            usize::MAX,
        );
        let calls: Vec<(Option<i64>, Option<i64>)> = doc
            .steps
            .iter()
            .filter_map(|step| {
                step.metrics
                    .as_ref()
                    .map(|metrics| (metrics.prompt_tokens, step.llm_call_count))
            })
            .collect();
        assert_eq!(calls, vec![(Some(100), Some(1)), (Some(200), Some(1))]);
    }

    /// A mark whose call the history bound trimmed lands nowhere: not on the oldest kept call, and
    /// not in the totals.
    #[test]
    fn a_trimmed_calls_usage_is_dropped() {
        let usage = |prompt: i64| crate::facts::Usage {
            prompt,
            ..crate::facts::Usage::default()
        };
        // The events kept start at 500; call A (100..300) was trimmed, its mark at 300 survives.
        let events = vec![
            at(500, "user_message", json!({ "text": "again" })),
            at(600, "assistant_text", json!({ "text": "b" })),
        ];
        let facts = EventFacts {
            usage: vec![
                crate::facts::UsageMark {
                    after: 300,
                    usage: usage(100),
                },
                crate::facts::UsageMark {
                    after: 650,
                    usage: usage(200),
                },
            ],
            ..EventFacts::default()
        };
        let doc = trajectory(
            events,
            root(false),
            "s-1",
            &EventMedia::default(),
            &facts,
            usize::MAX,
        );
        let step = doc
            .steps
            .iter()
            .find(|s| s.metrics.is_some())
            .expect("call b");
        assert_eq!(step.metrics.as_ref().unwrap().prompt_tokens, Some(200));
        assert_eq!(step.llm_call_count, Some(1));
        assert_eq!(
            doc.final_metrics.expect("totals").total_prompt_tokens,
            Some(200)
        );
    }

    /// A call after a turn boundary that produced no step of its own — only redacted thinking, or a
    /// compaction's summary — is not charged to the agent step of the turn before.
    #[test]
    fn usage_does_not_cross_a_turn_boundary_backwards() {
        let usage = |prompt: i64| crate::facts::Usage {
            prompt,
            ..crate::facts::Usage::default()
        };
        let events = vec![
            at(0, "user_message", json!({ "text": "hi" })),
            at(100, "assistant_text", json!({ "text": "a" })),
            // usage(A) at 150
            at(200, "user_message", json!({ "text": "continue" })),
            // B: a call whose only output is redacted, so no event; usage(B) at 250
            at(
                300,
                "status",
                json!({ "phase": "compacted", "detail": "s" }),
            ),
            // the summary call's usage at 350, then EOF
        ];
        let facts = EventFacts {
            usage: vec![
                crate::facts::UsageMark {
                    after: 150,
                    usage: usage(100),
                },
                crate::facts::UsageMark {
                    after: 250,
                    usage: usage(50),
                },
                crate::facts::UsageMark {
                    after: 350,
                    usage: usage(7),
                },
            ],
            ..EventFacts::default()
        };
        let doc = trajectory(
            events,
            root(true),
            "s-1",
            &EventMedia::default(),
            &facts,
            usize::MAX,
        );
        let calls: Vec<(Option<i64>, Option<i64>)> = doc
            .steps
            .iter()
            .filter_map(|step| {
                step.metrics
                    .as_ref()
                    .map(|metrics| (metrics.prompt_tokens, step.llm_call_count))
            })
            .collect();
        assert_eq!(calls, vec![(Some(100), Some(1))]);
    }

    /// A subagent whose transcript the document holds is embedded, named by the delegating result,
    /// and counted; one whose transcript is gone is counted as omitted and referenced by nothing.
    #[test]
    fn subagents_are_embedded_and_referenced() {
        let mut embedded = trajectory(
            fixture_events(),
            root(true),
            "child",
            &EventMedia::default(),
            &EventFacts::default(),
            usize::MAX,
        );
        embedded.session_id = Some("child".to_owned());
        // Two links whose ranges each hold exactly one record: the delegating result at 300, and a
        // spawn at 600 whose transcript is not on this machine.
        let link = |id: &str, offset: u64| crate::facts::SubagentLink {
            id: id.to_owned(),
            offset,
            len: 20,
            path: None,
        };
        let events = vec![
            at(0, "user_message", json!({ "text": "hi" })),
            at(
                100,
                "tool_call",
                json!({ "toolCallId": "t1", "name": "Agent", "input": {} }),
            ),
            at(
                300,
                "tool_result",
                json!({ "toolCallId": "t1", "output": "done", "isError": false }),
            ),
            at(
                600,
                "tool_result",
                json!({ "toolCallId": "t2", "output": "gone", "isError": false }),
            ),
        ];
        let facts = EventFacts {
            subagents: vec![link("agent-1", 300), link("agent-2", 600)],
            trajectories: [("agent-1".to_owned(), embedded)].into_iter().collect(),
            ..EventFacts::default()
        };
        let doc = trajectory(
            events,
            root(true),
            "s-1",
            &EventMedia::default(),
            &facts,
            usize::MAX,
        );
        let counts = doc.extra.cadre.subagents.as_ref().expect("counts");
        assert_eq!((counts.embedded, counts.omitted), (1, 1));
        let trajectories = doc.subagent_trajectories.as_ref().expect("embedded");
        assert_eq!(trajectories.len(), 1);
        assert_eq!(trajectories[0]["session_id"], json!("child"));
        // Exactly the result at 300 names it; the one at 600 names the subagent whose transcript is
        // gone, so it has no reference.
        let refs: Vec<&AtifObservationResult> = doc
            .steps
            .iter()
            .flat_map(|step| step.observation.iter().flat_map(|o| &o.results))
            .filter(|result| result.subagent_trajectory_ref.is_some())
            .collect();
        assert_eq!(refs.len(), 1);
        let reference = &refs[0].subagent_trajectory_ref.as_ref().expect("ref")[0];
        assert_eq!(reference.trajectory_id, "agent-1");
        assert_eq!(reference.session_id.as_deref(), Some("child"));
    }

    #[test]
    fn a_partial_projection_says_so_in_notes() {
        let doc = trajectory(
            fixture_events(),
            root(false),
            "s-1",
            &EventMedia::default(),
            &EventFacts::default(),
            usize::MAX,
        );
        assert!(doc
            .notes
            .as_deref()
            .is_some_and(|n| n.contains("oldest 3 events")));
    }
}
