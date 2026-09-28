//! Codex's sub-agents as `subagent` events, from the child threads' own notifications and the
//! parent's `collabAgentToolCall` items.
//!
//! A Codex sub-agent is a real thread. What CADRE learns about it arrives in two places and has to
//! be joined: the **child's** own stream (`thread/started` with its nickname, role and depth,
//! `turn/*`, `item/*`, `thread/tokenUsage/updated`, `thread/closed`) and the **parent's**
//! `collabAgentToolCall` item, which is the only place the brief and the spawning call are named,
//! and whose `agentsStates` is the parent's view of each child's status. The router in
//! `adapter.rs` sends each notification to the matching half; this keeps one
//! `cadre_protocol::generated::SubagentData` per child and emits it whole whenever it changes.
//!
//! It also knows each child's **active turn**, which is what makes a per-agent Stop possible here:
//! `turn/interrupt` on a child's thread is always accepted by the app-server (the direct-input
//! check that v2 applies to `turn/start` is skipped for an interrupt), so `canStop` is true exactly
//! while the child has a turn to interrupt. There is no background move for Codex: a spawn already
//! returns without waiting for the child.

use std::collections::HashMap;
use std::time::Instant;

use cadre_protocol::generated::{EventKind, SubagentData, SubagentStatus};
use cadre_protocol::lifecycle::truncate_subagent_prompt;
use serde_json::Value;

use crate::types::NormalizedEvent;

#[derive(Debug)]
struct Child {
    data: SubagentData,
    started: Instant,
    active_turn: Option<String>,
}

/// Every child thread this session has seen.
#[derive(Debug, Default)]
pub struct CodexSubagents {
    children: HashMap<String, Child>,
}

impl CodexSubagents {
    /// A notification for the child thread `child`, which the router has already tagged and
    /// normalized. Returns the child's new snapshot when it changed.
    pub fn on_child(
        &mut self,
        method: &str,
        params: &Value,
        child: &str,
        own: &str,
    ) -> Vec<NormalizedEvent> {
        match method {
            "thread/started" => {
                let thread = params.get("thread").unwrap_or(&Value::Null);
                let spawn = thread.pointer("/source/subAgent/thread_spawn");
                let pick = |own_key: &str, spawn_key: &str| {
                    thread
                        .get(own_key)
                        .and_then(Value::as_str)
                        .or_else(|| spawn.and_then(|s| s.get(spawn_key)).and_then(Value::as_str))
                        .map(str::to_string)
                };
                let entry = self.entry(child);
                entry.data.name =
                    pick("agentNickname", "agent_nickname").or(entry.data.name.take());
                entry.data.agent_type =
                    pick("agentRole", "agent_role").or(entry.data.agent_type.take());
                entry.data.depth = spawn
                    .and_then(|s| s.get("depth"))
                    .and_then(Value::as_i64)
                    .or(entry.data.depth);
                // Nested: a child's child names its parent thread, which is not this session.
                entry.data.parent_subagent_id =
                    pick("parentThreadId", "parent_thread_id").filter(|parent| parent != own);
                entry.data.status = SubagentStatus::Running;
            }
            "turn/started" => {
                let entry = self.entry(child);
                entry.active_turn = params
                    .pointer("/turn/id")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                entry.data.status = SubagentStatus::Running;
            }
            "turn/completed" => {
                let entry = self.entry(child);
                entry.active_turn = None;
                entry.data.status = match params.pointer("/turn/status").and_then(Value::as_str) {
                    Some("interrupted") => SubagentStatus::Cancelled,
                    Some("failed") => SubagentStatus::Failed,
                    _ => SubagentStatus::Completed,
                };
                if let Some(message) = params
                    .pointer("/turn/error/message")
                    .and_then(Value::as_str)
                {
                    entry.data.error = Some(message.to_string());
                }
            }
            "item/started" => {
                let Some(tool) = tool_name(params.get("item").unwrap_or(&Value::Null)) else {
                    return Vec::new();
                };
                let entry = self.entry(child);
                entry.data.tool_uses = Some(entry.data.tool_uses.unwrap_or(0) + 1);
                entry.data.last_tool_name = Some(tool);
            }
            "item/completed" => {
                // The child's latest words are its activity line, as the TUI's agent row shows.
                let item = params.get("item").unwrap_or(&Value::Null);
                if item["type"] != "agentMessage" {
                    return Vec::new();
                }
                let Some(text) = item["text"]
                    .as_str()
                    .map(first_line)
                    .filter(|t| !t.is_empty())
                else {
                    return Vec::new();
                };
                self.entry(child).data.summary = Some(text);
            }
            "thread/tokenUsage/updated" => {
                let Some(total) = params
                    .pointer("/tokenUsage/total/totalTokens")
                    .and_then(Value::as_i64)
                else {
                    return Vec::new();
                };
                self.entry(child).data.total_tokens = Some(total);
            }
            "thread/closed" => {
                let entry = self.entry(child);
                entry.active_turn = None;
                if entry.data.status == SubagentStatus::Running {
                    entry.data.status = SubagentStatus::Completed;
                }
            }
            _ => return Vec::new(),
        }
        vec![self.snapshot(child)]
    }

    /// The parent's `collabAgentToolCall`, started or completed: the brief and the spawning call
    /// for a `spawnAgent`, and the parent's view of every receiver's status.
    pub fn on_parent_item(&mut self, item: &Value) -> Vec<NormalizedEvent> {
        if item["type"] != "collabAgentToolCall" {
            return Vec::new();
        }
        let receivers: Vec<String> = item["receiverThreadIds"]
            .as_array()
            .map(|r| {
                r.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let is_spawn = item["tool"] == "spawnAgent";
        let mut touched = Vec::new();
        for child in receivers {
            let entry = self.entry(&child);
            if is_spawn {
                if let Some(id) = item["id"].as_str() {
                    entry.data.tool_call_id = Some(id.to_string());
                }
                if let Some(prompt) = item["prompt"].as_str() {
                    let (prompt, truncated) = truncate_subagent_prompt(prompt);
                    entry
                        .data
                        .description
                        .get_or_insert_with(|| first_line(&prompt));
                    entry.data.prompt = Some(prompt);
                    entry.data.prompt_truncated = truncated.then_some(true);
                }
                entry.data.background = Some(true);
            }
            if let Some(state) = item.pointer(&format!("/agentsStates/{child}")) {
                let message = state["message"].as_str().map(str::to_string);
                match state["status"].as_str() {
                    Some("completed" | "shutdown") => {
                        entry.data.status = SubagentStatus::Completed;
                        if let Some(message) = message {
                            entry.data.summary = Some(first_line(&message));
                        }
                    }
                    Some("errored") => {
                        entry.data.status = SubagentStatus::Failed;
                        entry.data.error = message;
                    }
                    Some("interrupted") => entry.data.status = SubagentStatus::Cancelled,
                    Some("pendingInit" | "running") => entry.data.status = SubagentStatus::Running,
                    // `notFound`, or a status this build does not know: says nothing about the
                    // child that the child's own stream will not say better.
                    _ => {}
                }
            }
            touched.push(child);
        }
        touched.iter().map(|child| self.snapshot(child)).collect()
    }

    /// The turn a per-agent Stop would interrupt, if the child has one.
    pub fn active_turn(&self, child: &str) -> Option<String> {
        self.children.get(child)?.active_turn.clone()
    }

    /// Every child with a turn in flight, for the session-level Stop.
    pub fn active_turns(&self) -> Vec<(String, String)> {
        self.children
            .iter()
            .filter_map(|(id, c)| Some((id.clone(), c.active_turn.clone()?)))
            .collect()
    }

    fn entry(&mut self, child: &str) -> &mut Child {
        self.children
            .entry(child.to_string())
            .or_insert_with(|| Child {
                data: SubagentData {
                    subagent_id: child.to_string(),
                    tool_call_id: None,
                    parent_subagent_id: None,
                    agent_type: None,
                    name: None,
                    description: None,
                    prompt: None,
                    prompt_truncated: None,
                    background: None,
                    depth: None,
                    status: SubagentStatus::Running,
                    total_tokens: None,
                    tool_uses: None,
                    duration_ms: None,
                    last_tool_name: None,
                    summary: None,
                    error: None,
                    ambient: None,
                    can_stop: None,
                    can_background: None,
                },
                started: Instant::now(),
                active_turn: None,
            })
    }

    fn snapshot(&self, child: &str) -> NormalizedEvent {
        let Some(entry) = self.children.get(child) else {
            return NormalizedEvent::new(EventKind::Subagent, Value::Null);
        };
        let mut data = entry.data.clone();
        // Elapsed by this adapter's clock: the app-server reports no duration for a thread.
        data.duration_ms = i64::try_from(entry.started.elapsed().as_millis()).ok();
        data.can_stop = Some(entry.active_turn.is_some());
        data.can_background = Some(false);
        NormalizedEvent::new(
            EventKind::Subagent,
            serde_json::to_value(data).unwrap_or(Value::Null),
        )
    }
}

/// The name a child's tool call goes by, or `None` for an item that is not a tool call.
fn tool_name(item: &Value) -> Option<String> {
    match item["type"].as_str()? {
        "mcpToolCall" => Some(format!(
            "mcp__{}__{}",
            item["server"].as_str().unwrap_or("?"),
            item["tool"].as_str().unwrap_or("?")
        )),
        kind @ ("commandExecution"
        | "fileChange"
        | "webSearch"
        | "imageView"
        | "collabAgentToolCall") => Some(kind.to_string()),
        _ => None,
    }
}

fn first_line(text: &str) -> String {
    text.lines()
        .next()
        .unwrap_or("")
        .trim()
        .chars()
        .take(200)
        .collect()
}
