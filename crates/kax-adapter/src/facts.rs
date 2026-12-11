//! What a vendor transcript records about its own run that its normalized events do not carry: the
//! CLI's version, each model call's token usage, and the subagents it spawned.
//!
//! The portable transcript's ATIF document has a member for each — `agent.version`, a step's
//! `metrics` and `llm_call_count`, `subagent_trajectories` — and the history readers drop all three,
//! correctly, because a live transcript has no use for them. So they are read here, from the same
//! lines, positioned by byte offset exactly as [`crate::media`] positions media: a record's events
//! have `offset <= seq < offset + len`.
//!
//! **Cost is not here, deliberately.** Neither vendor writes one. A cost computed from a price
//! table would be a number this module made up, stale the day a price changed, and ATIF's
//! `cost_usd` is better absent than wrong.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::claude_tail::{ClaudeThread, ThreadItem};
use crate::history::WindowLine;

/// One model call's token usage, as the vendor recorded it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Usage {
    /// Every prompt token, cached ones included (ATIF's `prompt_tokens`).
    pub prompt: i64,
    /// Every completion token, reasoning included.
    pub completion: i64,
    /// The part of `prompt` read from a cache.
    pub cached: i64,
    /// Claude: the part of `prompt` written to the cache.
    pub cache_creation: Option<i64>,
    /// Codex: the part of `completion` spent reasoning.
    pub reasoning: Option<i64>,
}

impl Usage {
    /// Add another call's usage to this one's.
    pub fn add(&mut self, other: &Self) {
        self.prompt += other.prompt;
        self.completion += other.completion;
        self.cached += other.cached;
        self.cache_creation = sum(self.cache_creation, other.cache_creation);
        self.reasoning = sum(self.reasoning, other.reasoning);
    }
}

fn sum(a: Option<i64>, b: Option<i64>) -> Option<i64> {
    match (a, b) {
        (None, None) => None,
        (a, b) => Some(a.unwrap_or(0) + b.unwrap_or(0)),
    }
}

/// A model call's usage, and where in the file it was recorded: it belongs to the agent output the
/// events up to `after` produced.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UsageMark {
    /// The end of the record that carries the usage: every event with `seq < after` came before it.
    pub after: i64,
    pub usage: Usage,
}

/// A subagent the session spawned, and where its own transcript is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SubagentLink {
    /// The id ATIF's `trajectory_id` gets: Claude's `agentId`, Codex's thread id.
    pub id: String,
    /// The byte offset of the record that names the spawn, so its event can carry the reference.
    pub offset: u64,
    pub len: u64,
    /// The child's transcript on this machine, if it is there.
    pub path: Option<PathBuf>,
}

/// Everything this module reads from one transcript.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Facts {
    /// The vendor CLI's version, from the transcript's own records.
    pub version: Option<String>,
    pub usage: Vec<UsageMark>,
    pub subagents: Vec<SubagentLink>,
}

/* ------------------------------------------------------------------ *
 * Claude
 * ------------------------------------------------------------------ */

/// A Claude transcript's version, usage and subagents.
///
/// # One usage per call, on the call's last record
///
/// Claude Code writes one record per content block of a response, and **every one repeats the
/// response's `message.usage`**: summing per record would count a call once per block. So usage is
/// keyed by `message.id`, taken from the call's *last* surviving record (whose `output_tokens` is the
/// final count), and placed after it.
///
/// Only records that survived reconstruction count, through the same `ClaudeThread` the history read
/// uses: a rewound draft's call did happen and was paid for, but the draft is not in the history, so
/// there is no step to put its usage on.
///
/// # Subagents
///
/// Claude writes a subagent's transcript beside the session's, at
/// `<session>/subagents/agent-<agentId>.jsonl`, and the delegating call's result names the
/// `agentId` (the normalizer forwards it on the `tool_result`). The link is that record.
pub(crate) fn claude(lines: &[WindowLine], transcript: &Path) -> Facts {
    let mut facts = Facts {
        version: lines.iter().find_map(|line| claude_version(&line.text)),
        ..Facts::default()
    };
    let mut thread = ClaudeThread::new(lines.len().max(4096));
    for line in lines {
        thread.push(line.text.clone());
    }
    let subagent_dir = transcript.with_extension("").join("subagents");
    let mut cursor = 0usize;
    // `message.id` -> index into `facts.usage`, so a later record of the same call replaces it.
    let mut by_call: HashMap<String, usize> = HashMap::new();
    for item in thread.flush() {
        let ThreadItem::Record { line, record } = item else {
            continue;
        };
        while cursor < lines.len() && lines[cursor].text != line {
            cursor += 1;
        }
        let Some(found) = lines.get(cursor) else {
            break;
        };
        cursor += 1;
        let Some(record) = record else { continue };
        let after = i64::try_from(found.offset + found.text.len() as u64).unwrap_or(i64::MAX);
        if record.get("type").and_then(Value::as_str) == Some("assistant") {
            let message = record.get("message");
            let usage = message.and_then(|m| m.get("usage")).and_then(claude_usage);
            let id = message.and_then(|m| m.get("id")).and_then(Value::as_str);
            if let (Some(usage), Some(id)) = (usage, id) {
                let mark = UsageMark { after, usage };
                match by_call.get(id) {
                    Some(&at) => facts.usage[at] = mark,
                    None => {
                        by_call.insert(id.to_owned(), facts.usage.len());
                        facts.usage.push(mark);
                    }
                }
            }
        }
        if let Some(agent) = claude_spawned_agent(&record) {
            let path = subagent_dir.join(format!("agent-{agent}.jsonl"));
            facts.subagents.push(SubagentLink {
                path: claude_subagent_is_real(&subagent_dir, &path).then_some(path),
                id: agent,
                offset: found.offset,
                len: found.text.len() as u64,
            });
        }
    }
    // A call whose last record moved its mark later keeps its first index, so the list is no longer
    // in file order; the builder walks marks in order.
    facts.usage.sort_by_key(|mark| mark.after);
    facts
}

/// Whether the subagent transcript at `path` is a regular file in a regular `<session>/subagents/`
/// directory. None of the three may be a symlink: the transcript is read and embedded in a document
/// that leaves the machine, and a link would let it carry any file the user can read.
fn claude_subagent_is_real(subagent_dir: &Path, path: &Path) -> bool {
    let not_link_dir =
        |p: &Path| std::fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_dir());
    subagent_dir.parent().is_some_and(not_link_dir)
        && not_link_dir(subagent_dir)
        && std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_file())
}

/// The longest version string kept. A real one is a few characters; anything longer is not one, and
/// it would sit outside the events the history bound can trim.
const VERSION_MAX: usize = 64;

/// A version as a transcript records it, if it looks like one.
fn version(value: &str) -> Option<String> {
    (!value.is_empty() && value.len() <= VERSION_MAX && value.chars().all(|c| c.is_ascii_graphic()))
        .then(|| value.to_owned())
}

fn claude_version(line: &str) -> Option<String> {
    if !line.contains("\"version\"") {
        return None;
    }
    let record: Value = serde_json::from_str(line.trim()).ok()?;
    record
        .get("version")
        .and_then(Value::as_str)
        .and_then(version)
}

fn claude_usage(usage: &Value) -> Option<Usage> {
    let field = |key: &str| usage.get(key).and_then(Value::as_i64);
    let input = field("input_tokens")?;
    let creation = field("cache_creation_input_tokens").unwrap_or(0);
    let read = field("cache_read_input_tokens").unwrap_or(0);
    Some(Usage {
        prompt: input + creation + read,
        completion: field("output_tokens").unwrap_or(0),
        cached: read,
        cache_creation: Some(creation),
        reasoning: None,
    })
}

/// The `agentId` a user record's tool result names, when the call it answers spawned a subagent.
fn claude_spawned_agent(record: &Value) -> Option<String> {
    if record.get("type").and_then(Value::as_str) != Some("user") {
        return None;
    }
    record
        .get("toolUseResult")
        .and_then(|r| r.get("agentId"))
        .and_then(Value::as_str)
        .filter(|id| is_safe_id(id))
        .map(str::to_owned)
}

/* ------------------------------------------------------------------ *
 * Codex
 * ------------------------------------------------------------------ */

/// A Codex rollout's version, usage and subagents.
///
/// - **Version**: `session_meta.cli_version`, which is the rollout's first line — the one the
///   history read does not resolve, so the caller passes it as `meta`.
/// - **Usage**: each `token_count` event's `last_token_usage` is one model call's, written after
///   the call's output.
/// - **Subagents**: a `SubAgentActivity` item of `kind: "started"` names the child's thread, whose
///   rollout is in the same sessions tree as `rollout-<when>-<thread id>.jsonl`.
pub(crate) fn codex(lines: &[WindowLine], meta: Option<&Value>, transcript: &Path) -> Facts {
    let mut facts = Facts {
        version: meta
            .and_then(|m| m.get("payload"))
            .and_then(|p| p.get("cli_version"))
            .and_then(Value::as_str)
            .and_then(version),
        ..Facts::default()
    };
    for line in lines {
        let text = &line.text;
        let tokens = text.contains("\"token_count\"");
        let spawn = text.contains("SubAgentActivity");
        if !(tokens || spawn) {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(text.trim()) else {
            continue;
        };
        let Some(payload) = record.get("payload") else {
            continue;
        };
        let after = i64::try_from(line.offset + text.len() as u64).unwrap_or(i64::MAX);
        if tokens && payload.get("type").and_then(Value::as_str) == Some("token_count") {
            if let Some(usage) = payload
                .get("info")
                .and_then(|i| i.get("last_token_usage"))
                .and_then(codex_usage)
            {
                facts.usage.push(UsageMark { after, usage });
            }
        }
        if spawn {
            let item = payload.get("item");
            let started = item.and_then(|i| i.get("type")).and_then(Value::as_str)
                == Some("SubAgentActivity")
                && item.and_then(|i| i.get("kind")).and_then(Value::as_str) == Some("started");
            if let Some(thread) = item
                .filter(|_| started)
                .and_then(|i| i.get("agent_thread_id"))
                .and_then(Value::as_str)
                .filter(|id| is_safe_id(id))
            {
                facts.subagents.push(SubagentLink {
                    path: None,
                    id: thread.to_owned(),
                    offset: line.offset,
                    len: text.len() as u64,
                });
            }
        }
    }
    if !facts.subagents.is_empty() {
        if let Some(root) = codex_sessions_root(transcript) {
            let wanted: HashSet<&str> = facts.subagents.iter().map(|s| s.id.as_str()).collect();
            let (found, _) = find_rollouts(&root, &wanted, ROLLOUT_SCAN_MAX);
            for link in &mut facts.subagents {
                link.path = found.get(&link.id).cloned();
            }
        }
    }
    facts
}

fn codex_usage(usage: &Value) -> Option<Usage> {
    let field = |key: &str| usage.get(key).and_then(Value::as_i64);
    Some(Usage {
        prompt: field("input_tokens")?,
        completion: field("output_tokens").unwrap_or(0),
        cached: field("cached_input_tokens").unwrap_or(0),
        cache_creation: None,
        reasoning: field("reasoning_output_tokens"),
    })
}

/// `~/.codex/sessions`, from a rollout at `sessions/YYYY/MM/DD/rollout-….jsonl`, or `None` when the
/// rollout is not in that layout: a relocated rollout must not send the search through some other
/// tree.
fn codex_sessions_root(transcript: &Path) -> Option<PathBuf> {
    let day = transcript.parent()?;
    let month = day.parent()?;
    let year = month.parent()?;
    let root = year.parent()?;
    let digits = |p: &Path, n: usize| {
        p.file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|name| name.len() == n && name.bytes().all(|b| b.is_ascii_digit()))
    };
    // `sessions` itself must not be a link either: the walk below follows nothing, and a linked
    // root would hand it another tree to start from.
    let real_dir = std::fs::symlink_metadata(root).is_ok_and(|m| m.file_type().is_dir());
    (digits(year, 4)
        && digits(month, 2)
        && digits(day, 2)
        && root.file_name().is_some_and(|n| n == "sessions")
        && real_dir)
        .then(|| root.to_path_buf())
}

/// The most directory entries one transcript's subagent search looks at. A sessions tree is a few
/// thousand rollouts; this is far past that, and bounds the work a strange tree can cost.
const ROLLOUT_SCAN_MAX: usize = 200_000;

/// The rollouts named `rollout-<when>-<thread>.jsonl` under `sessions/YYYY/MM/DD/`, for each thread
/// in `wanted`, in **one** walk however many there are.
///
/// Nothing is followed through a symlink — a directory or a file — for the same reason as
/// [`claude_subagent_is_real`], and the walk stops after `max` entries — past it, not even a
/// directory is opened. Returns what it found and how many directories it opened.
fn find_rollouts(
    root: &Path,
    wanted: &HashSet<&str>,
    max: usize,
) -> (HashMap<String, PathBuf>, usize) {
    let mut found: HashMap<String, PathBuf> = HashMap::new();
    let mut visited = 0usize;
    let opened = std::cell::Cell::new(0usize);
    let entries = |p: &Path, visited: &mut usize| -> Vec<std::fs::DirEntry> {
        let mut out = Vec::new();
        if *visited >= max {
            return out;
        }
        opened.set(opened.get() + 1);
        for entry in std::fs::read_dir(p).into_iter().flatten().flatten() {
            if *visited >= max {
                break;
            }
            *visited += 1;
            out.push(entry);
        }
        out
    };
    let is = |e: &std::fs::DirEntry, dir: bool| {
        e.file_type()
            .is_ok_and(|t| if dir { t.is_dir() } else { t.is_file() })
    };
    for year in entries(root, &mut visited) {
        if !is(&year, true) {
            continue;
        }
        for month in entries(&year.path(), &mut visited) {
            if !is(&month, true) {
                continue;
            }
            for day in entries(&month.path(), &mut visited) {
                if !is(&day, true) {
                    continue;
                }
                for file in entries(&day.path(), &mut visited) {
                    let name = file.file_name();
                    let Some(stem) = name
                        .to_str()
                        .and_then(|n| n.strip_prefix("rollout-"))
                        .and_then(|n| n.strip_suffix(".jsonl"))
                    else {
                        continue;
                    };
                    // The thread id is whatever follows one of the stem's dashes.
                    let thread = stem
                        .match_indices('-')
                        .map(|(at, _)| &stem[at + 1..])
                        .find(|tail| wanted.contains(tail));
                    if let Some(thread) = thread {
                        if is(&file, false) && !found.contains_key(thread) {
                            found.insert(thread.to_owned(), file.path());
                        }
                    }
                }
                if found.len() == wanted.len() || visited >= max {
                    return (found, opened.get());
                }
            }
        }
    }
    (found, opened.get())
}

/// An id that is safe to put in a path: the ids both vendors write are hex and dashes, and anything
/// else — a `/`, a `..` — is a record this must not turn into a path to read.
fn is_safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn lines(records: &[Value]) -> Vec<WindowLine> {
        let mut offset = 0u64;
        records
            .iter()
            .map(|record| {
                let text = record.to_string();
                let line = WindowLine {
                    offset,
                    text: text.clone(),
                };
                offset += text.len() as u64 + 1;
                line
            })
            .collect()
    }

    fn assistant(uuid: &str, parent: &str, id: &str, output: i64) -> Value {
        json!({ "type": "assistant", "uuid": uuid, "parentUuid": parent, "version": "2.1.280",
            "message": { "id": id, "role": "assistant", "content": [{ "type": "text", "text": "x" }],
                "usage": { "input_tokens": 10, "cache_creation_input_tokens": 100,
                    "cache_read_input_tokens": 1000, "output_tokens": output } } })
    }

    /// Claude repeats a call's usage on every content block's record: one call is counted once,
    /// with its last record's output count, and a second call is its own.
    #[test]
    fn claude_usage_is_one_per_call_from_its_last_record() {
        let records = [
            json!({ "type": "user", "uuid": "u", "parentUuid": null,
                "message": { "role": "user", "content": "hi" } }),
            assistant("a1", "u", "msg_1", 5),
            assistant("a2", "a1", "msg_1", 7),
            assistant("a3", "a2", "msg_2", 3),
        ];
        let lines = lines(&records);
        let facts = claude(&lines, Path::new("/nowhere/s.jsonl"));
        assert_eq!(facts.version.as_deref(), Some("2.1.280"));
        assert_eq!(facts.usage.len(), 2);
        let first = facts.usage[0];
        assert_eq!(
            first.usage,
            Usage {
                prompt: 1110,
                completion: 7,
                cached: 1000,
                cache_creation: Some(100),
                reasoning: None
            }
        );
        let end_of_a2 = i64::try_from(lines[2].offset + lines[2].text.len() as u64).expect("i64");
        assert_eq!(
            first.after, end_of_a2,
            "placed after the call's last record"
        );
        assert_eq!(facts.usage[1].usage.completion, 3);
    }

    /// A rewound draft's call is not in the history, so its usage has no step to go on.
    #[test]
    fn a_rewound_drafts_usage_is_not_collected() {
        let records = [
            json!({ "type": "user", "uuid": "root", "parentUuid": null,
                "message": { "role": "user", "content": "hi" } }),
            json!({ "type": "user", "uuid": "draft", "parentUuid": "root",
                "message": { "role": "user", "content": "first" } }),
            assistant("a-draft", "draft", "msg_draft", 9),
            json!({ "type": "user", "uuid": "sent", "parentUuid": "root",
                "message": { "role": "user", "content": "second" } }),
            assistant("a-sent", "sent", "msg_sent", 4),
        ];
        let facts = claude(&lines(&records), Path::new("/nowhere/s.jsonl"));
        let outputs: Vec<i64> = facts.usage.iter().map(|m| m.usage.completion).collect();
        assert_eq!(outputs, vec![4]);
    }

    /// A delegating call's result names the subagent; its transcript is found beside the session's,
    /// and an id that is not a plain id is never turned into a path.
    #[test]
    fn claude_subagents_are_linked_to_their_transcripts() {
        let dir = tempfile::tempdir().expect("tempdir");
        let transcript = dir.path().join("s1.jsonl");
        std::fs::create_dir_all(dir.path().join("s1/subagents")).expect("dir");
        std::fs::write(dir.path().join("s1/subagents/agent-abc123.jsonl"), b"{}\n").expect("file");
        let result = |uuid: &str, agent: &str| {
            json!({ "type": "user", "uuid": uuid, "parentUuid": "a",
                "toolUseResult": { "agentId": agent },
                "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "t", "content": "done" }] } })
        };
        let records = [
            json!({ "type": "assistant", "uuid": "a", "parentUuid": null,
                "message": { "id": "m", "role": "assistant", "content": [{ "type": "tool_use", "id": "t", "name": "Agent", "input": {} }] } }),
            result("r1", "abc123"),
            result("r2", "../../etc"),
            result("r3", "gone456"),
        ];
        let facts = claude(&lines(&records), &transcript);
        let ids: Vec<(&str, bool)> = facts
            .subagents
            .iter()
            .map(|s| (s.id.as_str(), s.path.is_some()))
            .collect();
        assert_eq!(ids, vec![("abc123", true), ("gone456", false)]);
    }

    /// A subagent transcript that is a symlink — or sits in a linked directory — is not read: it
    /// could point at any file the user can read, and the document leaves the machine.
    #[cfg(unix)]
    #[test]
    fn claude_subagents_are_not_followed_through_symlinks() {
        let dir = tempfile::tempdir().expect("tempdir");
        let secret = dir.path().join("private.jsonl");
        std::fs::write(&secret, b"{}\n").expect("secret");
        std::fs::create_dir_all(dir.path().join("s1/subagents")).expect("dir");
        std::os::unix::fs::symlink(&secret, dir.path().join("s1/subagents/agent-abc123.jsonl"))
            .expect("link");
        // And a session whose whole subagents directory is a link.
        let elsewhere = dir.path().join("elsewhere");
        std::fs::create_dir_all(&elsewhere).expect("dir");
        std::fs::write(elsewhere.join("agent-def456.jsonl"), b"{}\n").expect("file");
        std::fs::create_dir_all(dir.path().join("s2")).expect("dir");
        std::os::unix::fs::symlink(&elsewhere, dir.path().join("s2/subagents")).expect("link");
        let records = [json!({ "type": "user", "uuid": "r", "parentUuid": null,
            "toolUseResult": { "agentId": "abc123" },
            "message": { "role": "user", "content": "done" } })];
        let one = claude(&lines(&records), &dir.path().join("s1.jsonl"));
        assert_eq!(one.subagents.len(), 1);
        assert_eq!(one.subagents[0].path, None);
        let records = [json!({ "type": "user", "uuid": "r", "parentUuid": null,
            "toolUseResult": { "agentId": "def456" },
            "message": { "role": "user", "content": "done" } })];
        let two = claude(&lines(&records), &dir.path().join("s2.jsonl"));
        assert_eq!(two.subagents[0].path, None);
    }

    /// A version too long, or not printable, is not a version.
    #[test]
    fn an_implausible_version_is_dropped() {
        let long = "x".repeat(VERSION_MAX + 1);
        let records = [
            json!({ "type": "user", "uuid": "u", "parentUuid": null, "version": long,
            "message": { "role": "user", "content": "hi" } }),
        ];
        assert_eq!(
            claude(&lines(&records), Path::new("/nowhere/s.jsonl")).version,
            None
        );
        let meta = json!({ "type": "session_meta", "payload": { "cli_version": "0.1\n2" } });
        assert_eq!(
            codex(&[], Some(&meta), Path::new("/nowhere/s.jsonl")).version,
            None
        );
        assert_eq!(version("2.1.280").as_deref(), Some("2.1.280"));
    }

    /// A rollout outside `sessions/YYYY/MM/DD/` searches nothing, and a child rollout reached
    /// through a symlinked day directory or as a symlinked file is not found.
    #[cfg(unix)]
    #[test]
    fn codex_subagent_search_stays_in_the_sessions_layout() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert_eq!(
            codex_sessions_root(&dir.path().join("a/b/c/d/rollout-x-parent.jsonl")),
            None,
            "not under sessions/YYYY/MM/DD"
        );
        let sessions = dir.path().join("sessions");
        let day = sessions.join("2026/10/06");
        std::fs::create_dir_all(&day).expect("dir");
        let transcript = day.join("rollout-2026-10-06T17-13-18-parent.jsonl");
        assert_eq!(codex_sessions_root(&transcript), Some(sessions.clone()));
        let secret = dir.path().join("private.jsonl");
        std::fs::write(&secret, b"{}\n").expect("secret");
        std::os::unix::fs::symlink(
            &secret,
            day.join("rollout-2026-10-06T17-13-52-child-1.jsonl"),
        )
        .expect("link");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&outside).expect("dir");
        std::fs::write(
            outside.join("rollout-2026-10-07T00-00-00-child-2.jsonl"),
            b"{}\n",
        )
        .expect("file");
        std::os::unix::fs::symlink(&outside, sessions.join("2026/10/07")).expect("link");
        let started = |id: &str| {
            json!({ "type": "event_msg", "payload": { "type": "item_completed", "item": {
                "type": "SubAgentActivity", "kind": "started", "agent_thread_id": id } } })
        };
        let facts = codex(
            &lines(&[started("child-1"), started("child-2")]),
            None,
            &transcript,
        );
        assert_eq!(facts.subagents.len(), 2);
        assert!(facts.subagents.iter().all(|s| s.path.is_none()));
    }

    /// A `sessions` directory that is itself a link is not searched: it could be any tree.
    #[cfg(unix)]
    #[test]
    fn a_linked_sessions_root_is_not_searched() {
        let dir = tempfile::tempdir().expect("tempdir");
        let private = dir.path().join("private");
        let day = private.join("2026/10/06");
        std::fs::create_dir_all(&day).expect("dir");
        std::fs::write(
            day.join("rollout-2026-10-06T17-13-52-child-1.jsonl"),
            b"{}\n",
        )
        .expect("child");
        let work = dir.path().join("work");
        std::fs::create_dir_all(&work).expect("dir");
        std::os::unix::fs::symlink(&private, work.join("sessions")).expect("link");
        let transcript = work.join("sessions/2026/10/06/rollout-2026-10-06T17-13-18-parent.jsonl");
        assert_eq!(codex_sessions_root(&transcript), None);
    }

    /// Past the cap the walk opens no further directory: a root of many year directories costs one
    /// open, not one per directory.
    #[test]
    fn the_rollout_walk_opens_nothing_past_its_cap() {
        let dir = tempfile::tempdir().expect("tempdir");
        for year in 2000..2010 {
            std::fs::create_dir_all(dir.path().join(format!("{year}/01/01"))).expect("dir");
        }
        let wanted: HashSet<&str> = ["child-1"].into_iter().collect();
        let (found, opened) = find_rollouts(dir.path(), &wanted, 10);
        assert!(found.is_empty());
        assert_eq!(opened, 1, "only the root, whose ten entries spent the cap");
    }

    #[test]
    fn codex_version_usage_and_subagents_are_read() {
        let dir = tempfile::tempdir().expect("tempdir");
        let day = dir.path().join("sessions/2026/10/06");
        std::fs::create_dir_all(&day).expect("dir");
        let transcript = day.join("rollout-2026-10-06T17-13-18-parent.jsonl");
        std::fs::write(
            day.join("rollout-2026-10-06T17-13-52-child-1.jsonl"),
            b"{}\n",
        )
        .expect("child");
        let meta = json!({ "type": "session_meta", "payload": { "id": "parent", "cli_version": "0.160.1" } });
        let records = [
            json!({ "type": "event_msg", "payload": { "type": "token_count", "info": { "last_token_usage": {
                "input_tokens": 26621, "cached_input_tokens": 12672, "output_tokens": 2171,
                "reasoning_output_tokens": 1927 } } } }),
            json!({ "type": "event_msg", "payload": { "type": "token_count", "info": null } }),
            json!({ "type": "event_msg", "payload": { "type": "item_completed", "item": {
                "type": "SubAgentActivity", "kind": "started", "agent_thread_id": "child-1" } } }),
            json!({ "type": "event_msg", "payload": { "type": "item_completed", "item": {
                "type": "SubAgentActivity", "kind": "interacted", "agent_thread_id": "child-1" } } }),
        ];
        let facts = codex(&lines(&records), Some(&meta), &transcript);
        assert_eq!(facts.version.as_deref(), Some("0.160.1"));
        assert_eq!(
            facts.usage.iter().map(|m| m.usage).collect::<Vec<_>>(),
            vec![Usage {
                prompt: 26621,
                completion: 2171,
                cached: 12672,
                cache_creation: None,
                reasoning: Some(1927)
            }]
        );
        assert_eq!(facts.subagents.len(), 1, "one link per child, at its start");
        assert!(facts.subagents[0]
            .path
            .as_ref()
            .is_some_and(|p| p.ends_with("rollout-2026-10-06T17-13-52-child-1.jsonl")));
    }
}
