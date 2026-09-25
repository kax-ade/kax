//! `claude-tail/thread.ts` — reconstructing the conversation out of a Claude transcript's
//! `uuid`/`parentUuid` graph, so a mirror shows the thread the human is in rather than every line
//! the file happens to hold.
//!
//! A transcript is **not** a list of turns. Records carry `uuid` and `parentUuid`, and the result
//! is a tree: rewinding a conversation (edit the prompt, escape and re-send, interrupt and
//! continue) leaves the abandoned branch in the file and hangs the new one off an older parent.
//! Read in file order — which is what a plain tail does — the two branches interleave, and the
//! reader sees the same prompt three times followed by a reply to one of them.
//!
//! Measured over the 418 main transcripts in `~/.claude/projects` on the development machine
//! (Claude Code 2.1.x, 108k+ records), the graph has four properties the naive reading of "walk
//! parentUuid to a leaf" gets wrong:
//!
//! - **Most forks are not branches.** An assistant message with N `tool_use` blocks is written as N
//!   chained `assistant` records that all share one `message.id`, and each `tool_result` attaches to
//!   the record holding *its* `tool_use`. So a perfectly linear turn forks: 54 of 60 sampled files
//!   contain such a fork, and the leaf-to-root path through one of them drops whole tool calls.
//! - **Late children attach to old parents.** Claude Code flushes chains of `system` records minutes
//!   after the turn they annotate, parented far back up the thread. Treating those as a fork would
//!   delete the intervening turns.
//! - **A real rewind looks like this and only this:** two or more `user`/`assistant` records that
//!   share a parent, are not part of one API message, and are not tool results. Applying that rule
//!   to the corpus prunes 81 of 75,076 records (0.11%), in 23 files, and every pruned record is a
//!   human turn that was edited and re-sent (plus the attachments hanging off it).
//! - **Sidechains are a separate graph.** `isSidechain: true` records have their own roots
//!   (`parentUuid: null`). Claude Code 2.1.x writes them to `<session>/subagents/agent-*.jsonl`
//!   rather than inline — 0 of 418 main transcripts contain one — but older versions inlined them,
//!   and a sidechain root sharing "the root" with the main thread would let one delete the other.
//!
//! Hence: keep file order, drop only what a fork superseded, and never let a sidechain and the main
//! thread compete.
//!
//! **Streaming.** A tail is append-only and a fork is only knowable once the winning sibling
//! arrives, so pruning is retroactive by nature. The caller batches: everything the tailer has
//! already produced is resolved together (the backfill window is one batch, so a reader attaching
//! to a rewound conversation sees only the surviving thread), and a fork that supersedes something
//! already on the wire — a rewind that happens while someone is watching — cannot be unsent, so it
//! is announced with a `rewound` marker instead of silently interleaving. Nothing is buffered
//! waiting for a parent that may never come.
//!
//! **Roots never compete, and neither do orphans.** Pruning needs a parent to compete under, and a
//! record with `parentUuid: null` — or one whose parent is older than the window — has none. That
//! is deliberate rather than an oversight: no `user` or `assistant` record in 250 measured files is
//! a main-lane root (a transcript opens with an `attachment` and the first turn hangs off it), so a
//! virtual root would be a rule with no observed input and a severe failure mode, since the
//! plausible producers of a second root — a compaction boundary, a session resumed into the same
//! file — are *continuations* whose predecessor it would delete.
//!
//! **Bounded.** At most `max_nodes` records are remembered. Beyond that the oldest are forgotten and
//! their later children read as orphans, which is the same degradation as attaching mid-file: an
//! orphan is always emitted, never dropped. Measured parent->child distance is 1 line at the median,
//! 10 at p99.9 and 354 at the maximum, so the default leaves an order of magnitude of headroom.

use std::collections::HashMap;

use serde_json::Value;

/// What a batch resolved to, in the order it should reach the wire.
#[derive(Clone, Debug, PartialEq)]
pub enum ThreadItem {
    /// A transcript line that survives, with its parsed form when it was JSON.
    Record { line: String, record: Option<Value> },
    /// An aside about the *shape* of the thread, which the adapter maps to `status`.
    Marker {
        phase: MarkerPhase,
        detail: Option<String>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MarkerPhase {
    Rewound,
    SubagentStart,
    SubagentEnd,
}

impl MarkerPhase {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Rewound => "rewound",
            Self::SubagentStart => "subagent_start",
            Self::SubagentEnd => "subagent_end",
        }
    }
}

/// How many records to remember. See the bounding note above.
pub const DEFAULT_MAX_NODES: usize = 4096;
/// The lane of everything that is not a subagent turn.
const MAIN_LANE: &str = "";

#[derive(Debug)]
struct Node {
    uuid: String,
    /// Main thread, or the subagent this record belongs to. Lanes never compete.
    lane: String,
    is_assistant: bool,
    /// `message.id` of an assistant record: the API message its records reassemble.
    message_id: Option<String>,
    children: Vec<String>,
    /// The most recent child that continued the conversation from here.
    competing_child: Option<String>,
    pruned: bool,
    emitted: bool,
}

#[derive(Debug)]
struct Pending {
    line: String,
    record: Option<Value>,
    uuid: Option<String>,
}

#[derive(Debug)]
pub struct ClaudeThread {
    /// Insertion-ordered, so eviction drops the oldest record first.
    nodes: HashMap<String, Node>,
    order: Vec<String>,
    pending_items: Vec<Pending>,
    /// Per winning record, how many already-emitted records its arrival superseded.
    markers: HashMap<String, usize>,
    max_nodes: usize,
    /// Lane of the last record emitted, so a subagent run is bracketed once.
    lane: String,
    /// The lane this transcript *is*: [`MAIN_LANE`] for a conversation, the agent's own lane for a
    /// subagent transcript (`<session>/subagents/agent-*.jsonl`), whose every record is flagged and
    /// whose first record is a sidechain root. Decided by the first record linked, so a file that is
    /// nothing but one subagent is read as that subagent's conversation - no bracketing markers, and
    /// its first human turn is *its* first prompt - while an inline sidechain in a main transcript
    /// is still bracketed against the main lane it interrupts.
    home: String,
}

impl Default for ClaudeThread {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_NODES)
    }
}

impl ClaudeThread {
    #[must_use]
    pub fn new(max_nodes: usize) -> Self {
        Self {
            nodes: HashMap::new(),
            order: Vec::new(),
            pending_items: Vec::new(),
            markers: HashMap::new(),
            max_nodes: max_nodes.max(1),
            lane: MAIN_LANE.to_string(),
            home: MAIN_LANE.to_string(),
        }
    }

    /// Records held since the last flush.
    #[must_use]
    pub fn pending(&self) -> usize {
        self.pending_items.len()
    }

    /// Records remembered, for the bound's sake.
    #[must_use]
    pub fn size(&self) -> usize {
        self.nodes.len()
    }

    /// Take one transcript line. Nothing is decided until [`ClaudeThread::flush`].
    pub fn push(&mut self, line: String) {
        // A line this class cannot read is still a line it must pass on: the normalizer downstream
        // owns what an unparseable line becomes.
        let record = serde_json::from_str::<Value>(&line)
            .ok()
            .filter(Value::is_object);
        let uuid = record
            .as_ref()
            .and_then(|r| r.get("uuid"))
            .and_then(Value::as_str)
            .map(str::to_string);
        self.pending_items.push(Pending { line, record, uuid });
    }

    /// Resolve everything pushed since the last call: link it into the graph, prune the branches a
    /// fork superseded, and return what survives in file order.
    pub fn flush(&mut self) -> Vec<ThreadItem> {
        if self.pending_items.is_empty() {
            return Vec::new();
        }
        let batch = std::mem::take(&mut self.pending_items);

        // Pass 1 links the whole batch before anything is emitted, which is what lets a fork prune
        // a sibling that arrived earlier in the same batch — the backfill case, where the abandoned
        // branch never has to reach the wire at all.
        for item in &batch {
            if let (Some(uuid), Some(record)) = (&item.uuid, &item.record) {
                self.link(uuid.clone(), record);
            }
        }

        let mut out = Vec::new();
        for item in batch {
            let node_state = item.uuid.as_ref().and_then(|u| {
                self.nodes
                    .get(u)
                    .map(|n| (n.pruned, n.lane.clone(), n.uuid.clone()))
            });
            // A record with no uuid is session bookkeeping (`mode`, `file-history-*`, an
            // unparseable line). It is not in the graph, so it passes through in place and the
            // normalizer decides what it is worth.
            let Some((pruned, lane, uuid)) = node_state else {
                out.push(ThreadItem::Record {
                    line: item.line,
                    record: item.record,
                });
                continue;
            };
            if pruned {
                continue;
            }
            if let Some(shown) = self.markers.remove(&uuid) {
                let plural = if shown == 1 { "" } else { "s" };
                let verb = if shown == 1 { "is" } else { "are" };
                out.push(ThreadItem::Marker {
                    phase: MarkerPhase::Rewound,
                    detail: Some(format!(
                        "the conversation was rewound to an earlier turn; {shown} record{plural} \
                         already shown {verb} no longer part of it"
                    )),
                });
            }
            out.extend(self.lane_change(&lane));
            if let Some(node) = self.nodes.get_mut(&uuid) {
                node.emitted = true;
            }
            out.push(ThreadItem::Record {
                line: item.line,
                record: item.record,
            });
        }
        // Markers whose record was itself pruned before it could be emitted are moot.
        self.markers.clear();
        self.evict();
        out
    }

    /// Enter or leave a subagent's lane, so its turns are never read as the human's.
    fn lane_change(&mut self, lane: &str) -> Vec<ThreadItem> {
        if lane == self.lane {
            return Vec::new();
        }
        let mut out = Vec::new();
        if self.lane != self.home {
            out.push(ThreadItem::Marker {
                phase: MarkerPhase::SubagentEnd,
                detail: Some(self.lane.clone()),
            });
        }
        if lane != self.home {
            out.push(ThreadItem::Marker {
                phase: MarkerPhase::SubagentStart,
                detail: Some(lane.to_string()),
            });
        }
        self.lane = lane.to_string();
        out
    }

    fn link(&mut self, uuid: String, record: &Value) {
        // A uuid seen twice is a corrupt or rewritten record (none in the 150 files measured).
        // Keeping the first linkage bounds `children` and, more to the point, stops the second copy
        // from being read as a fork of itself — which would prune the node both copies share and
        // lose the record entirely.
        if self.nodes.contains_key(&uuid) {
            return;
        }
        let parent_uuid = record
            .get("parentUuid")
            .and_then(Value::as_str)
            .map(str::to_string);
        // The first record decides what this transcript is (see `home`). A sidechain *root* - flagged,
        // with no parent - opening the file is a subagent's own transcript; a flagged record with a
        // parent, or any unflagged record, is a conversation.
        if self.nodes.is_empty() && parent_uuid.is_none() {
            let lane = lane_of(record);
            if lane != MAIN_LANE {
                self.home = lane.clone();
                self.lane = lane;
            }
        }
        // Looked up before the node is inserted, so a record claiming itself as its own parent
        // becomes an orphan rather than a cycle.
        let parent_state = parent_uuid
            .as_ref()
            .and_then(|p| self.nodes.get(p))
            .map(|p| {
                (
                    p.uuid.clone(),
                    p.pruned,
                    p.lane.clone(),
                    p.is_assistant,
                    p.message_id.clone(),
                )
            });

        let node = Node {
            uuid: uuid.clone(),
            lane: lane_of(record),
            is_assistant: record.get("type") == Some(&Value::String("assistant".into())),
            message_id: message_id_of(record),
            children: Vec::new(),
            competing_child: None,
            pruned: parent_state.as_ref().is_some_and(|(_, pruned, ..)| *pruned),
            emitted: false,
        };
        let node_is_pruned = node.pruned;
        let node_lane = node.lane.clone();
        let node_is_assistant = node.is_assistant;
        let node_message_id = node.message_id.clone();
        self.nodes.insert(uuid.clone(), node);
        self.order.push(uuid.clone());

        let Some((parent_uuid, _, parent_lane, parent_is_assistant, parent_message_id)) =
            parent_state
        else {
            return;
        };
        if let Some(parent) = self.nodes.get_mut(&parent_uuid) {
            parent.children.push(uuid.clone());
        }
        if node_is_pruned
            || !competes(
                record,
                &node_lane,
                node_is_assistant,
                node_message_id.as_deref(),
                &parent_lane,
                parent_is_assistant,
                parent_message_id.as_deref(),
            )
        {
            return;
        }

        let superseded = match self.nodes.get_mut(&parent_uuid) {
            Some(parent) => parent.competing_child.replace(uuid.clone()),
            None => None,
        };
        let Some(superseded) = superseded else { return };
        // Two records continue the conversation from the same point: the later one is where the
        // human went, and everything under the earlier one is a branch they left. Announce it only
        // if some of it is already on the wire — inside one batch the loser is dropped before
        // anyone sees it.
        //
        // A debt owed by the loser is inherited, not forgotten: three siblings in one batch means
        // the second is pruned before it could carry the first's marker, and the reader would
        // otherwise be moved twice and told nothing.
        let shown = self.prune(&superseded) + self.markers.remove(&superseded).unwrap_or(0);
        if shown > 0 {
            self.markers.insert(uuid, shown);
        }
    }

    /// Prune a subtree. Returns how much of it the reader has already been shown — including
    /// anything a record inside it had itself superseded but not yet reported, since that debt would
    /// otherwise be dropped when this branch goes.
    fn prune(&mut self, root: &str) -> usize {
        let mut shown = 0;
        let mut stack = vec![root.to_string()];
        while let Some(uuid) = stack.pop() {
            let Some(node) = self.nodes.get_mut(&uuid) else {
                continue;
            };
            if node.pruned {
                continue;
            }
            node.pruned = true;
            if node.emitted {
                shown += 1;
            }
            let children = node.children.clone();
            shown += self.markers.remove(&uuid).unwrap_or(0);
            stack.extend(children);
        }
        shown
    }

    fn evict(&mut self) {
        while self.nodes.len() > self.max_nodes && !self.order.is_empty() {
            let oldest = self.order.remove(0);
            self.nodes.remove(&oldest);
        }
    }
}

fn lane_of(record: &Value) -> String {
    if record.get("isSidechain") != Some(&Value::Bool(true)) {
        return MAIN_LANE.to_string();
    }
    record
        .get("agentId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .unwrap_or("subagent")
        .to_string()
}

fn message_id_of(record: &Value) -> Option<String> {
    if record.get("type") != Some(&Value::String("assistant".into())) {
        return None;
    }
    record
        .get("message")?
        .get("id")?
        .as_str()
        .map(str::to_string)
}

/// Does this record continue the conversation from its parent — such that a second one doing the
/// same means the first was abandoned?
///
/// Everything excluded here is excluded because the corpus says it forks the graph without forking
/// the conversation:
///
/// - **another lane** — a sidechain root shares `parentUuid: null` with the main thread's root and
///   is not an alternative to it;
/// - **anything but `user`/`assistant`** — `attachment` and `system` records hang off the turn they
///   belong to, and `system` chains in particular are flushed late against an ancestor several
///   turns back;
/// - **an assistant record under an assistant record** — an assistant message with several content
///   blocks is chained across records that all carry one `message.id` (present on all 77,869
///   assistant records measured). Records whose ids are *missing* are treated the same way rather
///   than as a branch: a wrong prune here deletes a tool call for good, and sparing them costs
///   nothing, since no assistant record in the corpus is pruned by this clause;
/// - **a tool result** — it answers a `tool_use` rather than continuing from it, and parallel calls
///   make several of them siblings of the chain. Recognised by content shape rather than by matching
///   `tool_use_id` against the parent, so a result that hangs off a record other than the one
///   holding its call can still never be mistaken for a branch.
#[allow(clippy::too_many_arguments)]
fn competes(
    record: &Value,
    node_lane: &str,
    node_is_assistant: bool,
    node_message_id: Option<&str>,
    parent_lane: &str,
    parent_is_assistant: bool,
    parent_message_id: Option<&str>,
) -> bool {
    if node_lane != parent_lane {
        return false;
    }
    let kind = record.get("type").and_then(Value::as_str);
    if kind != Some("user") && kind != Some("assistant") {
        return false;
    }
    if node_is_assistant
        && parent_is_assistant
        && !separate_messages(node_message_id, parent_message_id)
    {
        return false;
    }
    if kind == Some("user") && is_tool_result(record) {
        return false;
    }
    true
}

/// Two assistant records *known* to belong to different API messages.
fn separate_messages(a: Option<&str>, b: Option<&str>) -> bool {
    matches!((a, b), (Some(a), Some(b)) if a != b)
}

fn is_tool_result(record: &Value) -> bool {
    record
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)
        .is_some_and(|blocks| {
            blocks
                .iter()
                .any(|b| b.get("type") == Some(&Value::String("tool_result".into())))
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rec(value: serde_json::Value) -> String {
        value.to_string()
    }

    fn lines(items: &[ThreadItem]) -> Vec<String> {
        items
            .iter()
            .filter_map(|i| match i {
                ThreadItem::Record { record, .. } => Some(
                    record
                        .as_ref()
                        .and_then(|r| r.get("uuid"))
                        .and_then(Value::as_str)
                        .unwrap_or("?")
                        .to_string(),
                ),
                ThreadItem::Marker { .. } => None,
            })
            .collect()
    }

    #[test]
    fn a_linear_conversation_survives_intact() {
        let mut thread = ClaudeThread::default();
        thread.push(rec(
            json!({ "uuid": "a", "type": "user", "parentUuid": null }),
        ));
        thread.push(rec(json!({ "uuid": "b", "type": "assistant", "parentUuid": "a", "message": { "id": "m1" } })));
        thread.push(rec(
            json!({ "uuid": "c", "type": "user", "parentUuid": "b" }),
        ));
        assert_eq!(lines(&thread.flush()), vec!["a", "b", "c"]);
    }

    #[test]
    fn a_parallel_tool_call_chain_is_not_read_as_a_fork() {
        // 54 of 60 sampled files contain one of these, and a leaf-to-root walk through it drops
        // whole tool calls.
        let mut thread = ClaudeThread::default();
        thread.push(rec(
            json!({ "uuid": "u", "type": "user", "parentUuid": null }),
        ));
        // One API message written as two chained assistant records sharing `message.id`.
        thread.push(rec(json!({ "uuid": "a1", "type": "assistant", "parentUuid": "u", "message": { "id": "m1" } })));
        thread.push(rec(json!({ "uuid": "a2", "type": "assistant", "parentUuid": "a1", "message": { "id": "m1" } })));
        // Two tool results, siblings of the chain.
        thread.push(rec(
            json!({ "uuid": "r1", "type": "user", "parentUuid": "a1",
            "message": { "content": [{ "type": "tool_result", "tool_use_id": "t1" }] } }),
        ));
        thread.push(rec(
            json!({ "uuid": "r2", "type": "user", "parentUuid": "a1",
            "message": { "content": [{ "type": "tool_result", "tool_use_id": "t2" }] } }),
        ));
        assert_eq!(lines(&thread.flush()), vec!["u", "a1", "a2", "r1", "r2"]);
    }

    #[test]
    fn a_late_system_record_against_an_old_parent_does_not_delete_the_turns_between() {
        // Claude Code flushes chains of `system` records minutes after the turn they annotate.
        let mut thread = ClaudeThread::default();
        thread.push(rec(
            json!({ "uuid": "u1", "type": "user", "parentUuid": null }),
        ));
        thread.push(rec(json!({ "uuid": "a1", "type": "assistant", "parentUuid": "u1", "message": { "id": "m1" } })));
        thread.push(rec(
            json!({ "uuid": "u2", "type": "user", "parentUuid": "a1" }),
        ));
        thread.push(rec(
            json!({ "uuid": "s1", "type": "system", "parentUuid": "u1" }),
        ));
        assert_eq!(lines(&thread.flush()), vec!["u1", "a1", "u2", "s1"]);
    }

    #[test]
    fn a_real_rewind_prunes_the_abandoned_branch_inside_one_batch_with_no_marker() {
        // The backfill case: a reader attaching to a rewound conversation gets the surviving thread
        // and is not told about a branch they never saw.
        let mut thread = ClaudeThread::default();
        thread.push(rec(
            json!({ "uuid": "root", "type": "attachment", "parentUuid": null }),
        ));
        thread.push(rec(
            json!({ "uuid": "old", "type": "user", "parentUuid": "root" }),
        ));
        thread.push(rec(json!({ "uuid": "old-reply", "type": "assistant", "parentUuid": "old", "message": { "id": "m1" } })));
        thread.push(rec(
            json!({ "uuid": "new", "type": "user", "parentUuid": "root" }),
        ));
        let items = thread.flush();
        assert_eq!(lines(&items), vec!["root", "new"]);
        assert!(!items.iter().any(|i| matches!(
            i,
            ThreadItem::Marker {
                phase: MarkerPhase::Rewound,
                ..
            }
        )));
    }

    #[test]
    fn a_rewind_that_supersedes_something_already_shown_is_announced() {
        // It cannot be unsent, so silently interleaving is the one thing that must not happen.
        let mut thread = ClaudeThread::default();
        thread.push(rec(
            json!({ "uuid": "root", "type": "attachment", "parentUuid": null }),
        ));
        thread.push(rec(
            json!({ "uuid": "old", "type": "user", "parentUuid": "root" }),
        ));
        assert_eq!(lines(&thread.flush()), vec!["root", "old"]);

        thread.push(rec(
            json!({ "uuid": "new", "type": "user", "parentUuid": "root" }),
        ));
        let items = thread.flush();
        let marker = items
            .iter()
            .find_map(|i| match i {
                ThreadItem::Marker {
                    phase: MarkerPhase::Rewound,
                    detail,
                } => detail.clone(),
                _ => None,
            })
            .expect("a rewound marker");
        assert!(
            marker.contains("1 record already shown is no longer part of it"),
            "{marker}"
        );
        assert_eq!(lines(&items), vec!["new"]);
    }

    #[test]
    fn a_debt_owed_by_a_pruned_sibling_is_inherited_rather_than_dropped() {
        // Three siblings: the second is pruned before it could carry the first's marker, and the
        // reader would otherwise be moved twice and told nothing.
        let mut thread = ClaudeThread::default();
        thread.push(rec(
            json!({ "uuid": "root", "type": "attachment", "parentUuid": null }),
        ));
        thread.push(rec(
            json!({ "uuid": "one", "type": "user", "parentUuid": "root" }),
        ));
        assert_eq!(lines(&thread.flush()), vec!["root", "one"]);

        thread.push(rec(
            json!({ "uuid": "two", "type": "user", "parentUuid": "root" }),
        ));
        thread.push(rec(
            json!({ "uuid": "three", "type": "user", "parentUuid": "root" }),
        ));
        let items = thread.flush();
        assert_eq!(lines(&items), vec!["three"]);
        let marker = items
            .iter()
            .find_map(|i| match i {
                ThreadItem::Marker {
                    phase: MarkerPhase::Rewound,
                    detail,
                } => detail.clone(),
                _ => None,
            })
            .expect("the inherited marker");
        assert!(marker.contains("1 record"), "{marker}");
    }

    #[test]
    fn a_sidechain_never_competes_with_the_main_thread() {
        // Both are roots. Letting them compete would let one delete the other.
        let mut thread = ClaudeThread::default();
        thread.push(rec(
            json!({ "uuid": "main", "type": "user", "parentUuid": null }),
        ));
        thread.push(rec(json!({ "uuid": "side", "type": "user", "parentUuid": null, "isSidechain": true, "agentId": "agent-1" })));
        let items = thread.flush();
        assert_eq!(lines(&items), vec!["main", "side"]);
        assert!(items.iter().any(|i| matches!(
            i,
            ThreadItem::Marker {
                phase: MarkerPhase::SubagentStart,
                ..
            }
        )));
    }

    #[test]
    fn a_subagent_run_is_bracketed_once_on_the_way_in_and_once_on_the_way_out() {
        let mut thread = ClaudeThread::default();
        thread.push(rec(
            json!({ "uuid": "m1", "type": "user", "parentUuid": null }),
        ));
        thread.push(rec(json!({ "uuid": "s1", "type": "user", "parentUuid": null, "isSidechain": true, "agentId": "a" })));
        thread.push(rec(json!({ "uuid": "s2", "type": "assistant", "parentUuid": "s1", "isSidechain": true, "agentId": "a", "message": { "id": "x" } })));
        thread.push(rec(
            json!({ "uuid": "m2", "type": "user", "parentUuid": "m1" }),
        ));
        let items = thread.flush();
        let markers: Vec<_> = items
            .iter()
            .filter_map(|i| match i {
                ThreadItem::Marker { phase, .. } => Some(*phase),
                _ => None,
            })
            .collect();
        assert_eq!(
            markers,
            vec![MarkerPhase::SubagentStart, MarkerPhase::SubagentEnd]
        );
    }

    /// A file that *is* a subagent's transcript (`<session>/subagents/agent-*.jsonl`) opens with a
    /// sidechain root and flags every record. Read as that subagent's own conversation: no marker
    /// brackets it - there is no main thread here for it to interrupt - and its records flow through.
    /// The old reading emitted one `subagent_start` and never an end, because nothing ever returned to
    /// a main lane the file did not have.
    #[test]
    fn a_transcript_that_is_all_one_subagent_is_that_subagents_conversation() {
        let mut thread = ClaudeThread::default();
        thread.push(rec(json!({ "uuid": "s1", "type": "user", "parentUuid": null, "isSidechain": true, "agentId": "a" })));
        thread.push(rec(json!({ "uuid": "s2", "type": "assistant", "parentUuid": "s1", "isSidechain": true, "agentId": "a", "message": { "id": "x" } })));
        thread.push(rec(json!({ "uuid": "s3", "type": "user", "parentUuid": "s2", "isSidechain": true, "agentId": "a" })));
        let items = thread.flush();
        assert!(
            items.iter().all(|i| matches!(i, ThreadItem::Record { .. })),
            "{items:?}"
        );
        assert_eq!(lines(&items), vec!["s1", "s2", "s3"]);
    }

    /// …and a grandchild inlined into such a file is still bracketed, against the child's lane.
    #[test]
    fn a_nested_subagent_inside_a_subagents_transcript_is_still_bracketed() {
        let mut thread = ClaudeThread::default();
        thread.push(rec(json!({ "uuid": "s1", "type": "user", "parentUuid": null, "isSidechain": true, "agentId": "a" })));
        thread.push(rec(json!({ "uuid": "g1", "type": "user", "parentUuid": null, "isSidechain": true, "agentId": "b" })));
        thread.push(rec(json!({ "uuid": "s2", "type": "user", "parentUuid": "s1", "isSidechain": true, "agentId": "a" })));
        let markers: Vec<_> = thread
            .flush()
            .iter()
            .filter_map(|i| match i {
                ThreadItem::Marker { phase, detail } => Some((*phase, detail.clone())),
                _ => None,
            })
            .collect();
        assert_eq!(
            markers,
            vec![
                (MarkerPhase::SubagentStart, Some("b".into())),
                (MarkerPhase::SubagentEnd, Some("b".into()))
            ]
        );
    }

    #[test]
    fn a_record_with_no_uuid_passes_through_in_place() {
        // Session bookkeeping is not in the graph; the normalizer decides what it is worth.
        let mut thread = ClaudeThread::default();
        thread.push(rec(json!({ "type": "mode", "mode": "plan" })));
        thread.push("{not json".to_string());
        let items = thread.flush();
        assert_eq!(items.len(), 2);
        assert!(matches!(&items[1], ThreadItem::Record { record: None, .. }));
    }

    #[test]
    fn a_record_claiming_itself_as_its_parent_becomes_an_orphan_not_a_cycle() {
        let mut thread = ClaudeThread::default();
        thread.push(rec(
            json!({ "uuid": "a", "type": "user", "parentUuid": "a" }),
        ));
        assert_eq!(lines(&thread.flush()), vec!["a"]);
    }

    #[test]
    fn a_duplicated_uuid_keeps_the_first_linkage_and_never_prunes_itself() {
        // A second copy read as a fork of itself would prune the node both copies share and lose
        // the record entirely.
        let mut thread = ClaudeThread::default();
        thread.push(rec(
            json!({ "uuid": "root", "type": "attachment", "parentUuid": null }),
        ));
        thread.push(rec(
            json!({ "uuid": "a", "type": "user", "parentUuid": "root" }),
        ));
        thread.push(rec(
            json!({ "uuid": "a", "type": "user", "parentUuid": "root" }),
        ));
        assert_eq!(lines(&thread.flush()), vec!["root", "a", "a"]);
    }

    #[test]
    fn the_graph_is_bounded_and_a_forgotten_parent_leaves_an_orphan_that_is_still_emitted() {
        let mut thread = ClaudeThread::new(2);
        for i in 0..10u32 {
            thread.push(rec(json!({ "uuid": format!("u{i}"), "type": "user", "parentUuid": format!("u{}", i.saturating_sub(1)) })));
        }
        let items = thread.flush();
        assert_eq!(
            items.len(),
            10,
            "an orphan is always emitted, never dropped"
        );
        assert!(thread.size() <= 2);
    }
}
