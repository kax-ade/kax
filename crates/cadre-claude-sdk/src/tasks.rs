//! The session's running tasks — subagents, workflows and background shells — as the CLI reports
//! them on `system/task_*` frames.
//!
//! # Why this crate keeps a table at all
//!
//! Because [`crate::Session::initialize`] declares `perTaskStopAffordance`, and that declaration is
//! a promise. Without it the CLI **fails closed**: every `interrupt` kills the session's background
//! agents and workflows, including the interrupts a client sends for reasons of its own (a queue
//! flush, a model rebind). With it, an interrupt spares them — and then the only thing that can stop
//! one is a `stop_task` naming it. A client that declares the flag and cannot name its tasks has
//! made them unstoppable short of killing the process, which is the exact runaway the vendor's
//! fail-closed default exists to prevent. This table is what lets "stop everything" be said
//! *explicitly*, one `stop_task` per task, rather than by leaning on a default we have switched off.
//!
//! # What was measured (claude 2.1.280, stream-json, 2026-09-28)
//!
//! - Without the flag, an `interrupt` sent while idle killed the background `local_agent` and the
//!   Bash command it owned; a background `local_bash` survived until stdin closed.
//! - With the flag, the same `interrupt` killed nothing, and `stop_task` then killed exactly the
//!   named agent (and the Bash it owned).
//!
//! So [`RunningTask::is_session_stop_target`] answers agents and workflows — the set the vendor's
//! own fail-closed interrupt kills — plus the shells a subagent owns (`owned_by_subagent`), and not
//! the parent's own background shells, which an interrupt never touched. The owned shells are named
//! because an agent can report `completed` while it stays parked on a shell it started, and the
//! wire does not say which agent owns which task: the old interrupt reached that shell through its
//! parked owner, and a `stop_task` naming the shell reaches it directly.
//!
//! # Edges, not the level
//!
//! `background_tasks_changed` is the vendor's level signal, but it lists background tasks only and
//! its ordering against the edge frames is unspecified, so pruning on it could drop a task that is
//! still running. It is used only to **add** tasks the edges never announced (a missed
//! `task_started`, the snapshot a re-`initialize` receives). The cost of the opposite mistake — an
//! entry for a task that has already ended — is one `stop_task` the CLI refuses, which
//! [`crate::Session::stop_all_tasks`] tolerates; a missing entry would be an agent Stop does not stop.

use std::collections::BTreeMap;

use serde_json::Value;

use crate::wire::SystemMessage;

/// One task the CLI reported as started and has not reported as ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunningTask {
    /// The CLI's id. For a subagent this is its `agentId` — the id in `subagents/agent-<id>.jsonl`
    /// and the one `stop_task` takes.
    pub task_id: String,
    /// `local_agent`, `local_workflow`, `local_bash`, `mcp_task`, … Open-ended, so a string.
    /// `None` when the CLI did not say.
    pub task_type: Option<String>,
    /// The `tool_use` block that started it — what `background_tasks` takes to background it.
    pub tool_use_id: Option<String>,
    /// Whether it runs in the background (a foreground one blocks its spawning tool call).
    pub is_backgrounded: bool,
    /// `owned_by_subagent` on its `task_started`: a shell a subagent started, which dies with it.
    pub owned_by_subagent: bool,
}

impl RunningTask {
    /// Whether this is one of the tasks the CLI's own fail-closed `interrupt` would have killed:
    /// a subagent or a workflow. See the module docs for the measurement.
    pub fn is_agent_or_workflow(&self) -> bool {
        self.task_type
            .as_deref()
            .is_some_and(|t| t.ends_with("_agent") || t.ends_with("_workflow"))
    }

    /// Whether stopping the whole session names this task: every agent and workflow, and every
    /// shell a subagent owns. See the module docs.
    pub fn is_session_stop_target(&self) -> bool {
        self.is_agent_or_workflow() || self.owned_by_subagent
    }
}

/// The running-task map, fed from `system/*` frames by the session's reader.
#[derive(Debug, Default)]
pub(crate) struct TaskTable {
    tasks: BTreeMap<String, RunningTask>,
}

/// The `task_updated` statuses after which a task is no longer running.
const ENDED: &[&str] = &["completed", "failed", "killed"];

impl TaskTable {
    /// Fold one `system` frame in. Frames that are not about tasks are ignored.
    pub(crate) fn observe(&mut self, system: &SystemMessage) {
        let extra = &system.extra;
        let task_id = || {
            extra
                .get("task_id")
                .and_then(Value::as_str)
                .map(str::to_string)
        };
        match system.subtype.as_str() {
            "task_started" => {
                let Some(task_id) = task_id() else { return };
                // A second `task_started` for the same id is a resume (the model's `SendMessage` to
                // a finished agent) and is a new run: replace, never merge.
                self.tasks.insert(
                    task_id.clone(),
                    RunningTask {
                        task_id,
                        task_type: str_field(extra, "task_type"),
                        tool_use_id: str_field(extra, "tool_use_id"),
                        is_backgrounded: extra
                            .get("is_backgrounded")
                            .and_then(Value::as_bool)
                            .unwrap_or(false),
                        owned_by_subagent: extra
                            .get("owned_by_subagent")
                            .and_then(Value::as_bool)
                            .unwrap_or(false),
                    },
                );
            }
            "task_updated" => {
                let Some(task_id) = task_id() else { return };
                let Some(patch) = extra.get("patch") else {
                    return;
                };
                if patch
                    .get("status")
                    .and_then(Value::as_str)
                    .is_some_and(|s| ENDED.contains(&s))
                {
                    self.tasks.remove(&task_id);
                } else if let Some(bg) = patch.get("is_backgrounded").and_then(Value::as_bool) {
                    if let Some(task) = self.tasks.get_mut(&task_id) {
                        task.is_backgrounded = bg;
                    }
                }
            }
            "task_notification" => {
                if let Some(task_id) = task_id() {
                    self.tasks.remove(&task_id);
                }
            }
            "background_tasks_changed" => {
                let Some(listed) = extra.get("tasks").and_then(Value::as_array) else {
                    return;
                };
                for entry in listed {
                    let Some(task_id) = entry.get("task_id").and_then(Value::as_str) else {
                        continue;
                    };
                    let task_type = entry
                        .get("task_type")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    self.tasks
                        .entry(task_id.to_string())
                        .and_modify(|t| {
                            t.is_backgrounded = true;
                            // The level can classify a task its edge left unclassified; an
                            // unclassified agent would otherwise be one no Stop names.
                            if t.task_type.is_none() {
                                t.task_type.clone_from(&task_type);
                            }
                        })
                        .or_insert_with(|| RunningTask {
                            task_id: task_id.to_string(),
                            task_type,
                            tool_use_id: None,
                            is_backgrounded: true,
                            owned_by_subagent: false,
                        });
                }
            }
            _ => {}
        }
    }

    pub(crate) fn snapshot(&self) -> Vec<RunningTask> {
        self.tasks.values().cloned().collect()
    }

    #[cfg(test)]
    pub(crate) fn get(&self, task_id: &str) -> Option<RunningTask> {
        self.tasks.get(task_id).cloned()
    }
}

fn str_field(extra: &serde_json::Map<String, Value>, key: &str) -> Option<String> {
    extra.get(key).and_then(Value::as_str).map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn system(value: Value) -> SystemMessage {
        serde_json::from_value(value).expect("a system frame")
    }

    fn table(frames: &[Value]) -> TaskTable {
        let mut table = TaskTable::default();
        for frame in frames {
            table.observe(&system(frame.clone()));
        }
        table
    }

    fn started(id: &str, kind: &str, bg: bool) -> Value {
        json!({"type":"system","subtype":"task_started","task_id":id,"task_type":kind,
               "tool_use_id":format!("toolu_{id}"),"is_backgrounded":bg,"description":"d"})
    }

    #[test]
    fn a_started_task_runs_until_its_notification() {
        let mut t = table(&[started("a1", "local_agent", true)]);
        assert_eq!(t.snapshot().len(), 1);
        assert_eq!(
            t.get("a1").unwrap().tool_use_id.as_deref(),
            Some("toolu_a1")
        );
        t.observe(&system(
            json!({"type":"system","subtype":"task_notification","task_id":"a1",
            "status":"stopped","output_file":"","summary":"s"}),
        ));
        assert!(t.snapshot().is_empty());
    }

    #[test]
    fn a_killed_patch_ends_it_and_a_background_patch_moves_it() {
        let mut t = table(&[
            started("a1", "local_agent", false),
            started("a2", "local_agent", false),
        ]);
        t.observe(&system(
            json!({"type":"system","subtype":"task_updated","task_id":"a1",
            "patch":{"status":"killed"}}),
        ));
        t.observe(&system(
            json!({"type":"system","subtype":"task_updated","task_id":"a2",
            "patch":{"is_backgrounded":true}}),
        ));
        assert!(t.get("a1").is_none());
        assert!(t.get("a2").unwrap().is_backgrounded);
    }

    #[test]
    fn the_level_signal_adds_what_the_edges_missed_and_never_prunes() {
        let t = table(&[
            started("a1", "local_agent", true),
            json!({"type":"system","subtype":"background_tasks_changed",
                   "tasks":[{"task_id":"w1","task_type":"local_workflow","description":"d"}]}),
        ]);
        let ids: Vec<_> = t.snapshot().into_iter().map(|t| t.task_id).collect();
        assert_eq!(ids, ["a1", "w1"]);
    }

    #[test]
    fn the_level_signal_classifies_a_task_its_edge_left_unclassified() {
        let t = table(&[
            json!({"type":"system","subtype":"task_started","task_id":"a1","description":"d"}),
            json!({"type":"system","subtype":"background_tasks_changed",
                   "tasks":[{"task_id":"a1","task_type":"local_agent","description":"d"}]}),
        ]);
        assert!(t.get("a1").unwrap().is_session_stop_target());
    }

    #[test]
    fn a_shell_a_subagent_owns_is_a_session_stop_target_and_the_parents_is_not() {
        let mut owned = started("b2", "local_bash", false);
        owned["owned_by_subagent"] = json!(true);
        let t = table(&[started("b1", "local_bash", true), owned]);
        assert!(!t.get("b1").unwrap().is_session_stop_target());
        assert!(t.get("b2").unwrap().is_session_stop_target());
    }

    #[test]
    fn only_agents_and_workflows_are_what_an_interrupt_used_to_kill() {
        let t = table(&[
            started("a1", "local_agent", true),
            started("w1", "local_workflow", true),
            started("b1", "local_bash", true),
            started("m1", "mcp_task", true),
        ]);
        let stoppable: Vec<_> = t
            .snapshot()
            .into_iter()
            .filter(RunningTask::is_agent_or_workflow)
            .map(|t| t.task_id)
            .collect();
        assert_eq!(stoppable, ["a1", "w1"]);
    }
}
