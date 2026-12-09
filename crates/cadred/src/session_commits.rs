//! Which commits a session made, read off its own transcript (#1134).
//!
//! # The definition
//!
//! A commit is *this session's* when the session's transcript says the session made it: one of its
//! tool calls ran a history-writing `git` command (`commit`, `cherry-pick`, `revert`) **and** that
//! call's result carries git's own summary line, `[<branch> <sha>] <subject>`. The sha is therefore
//! something git printed into the session's record, not something inferred here.
//! Current Codex native command-completion items carry both halves together, including commands
//! run inside `functions.exec`. Their own exit verdict applies, and duplicate summary shas are
//! counted once when both a native item and a paired tool result report the same execution.
//!
//! Both halves are required because either alone is weaker than it looks: a command can fail (a
//! hook rejects it, there is nothing to commit), and a summary-shaped line can appear in the output
//! of a command that merely printed something.
//!
//! A time window ("commits dated inside the session's lifetime") was rejected. It attributes every
//! commit anyone made while the session was open and cannot say which were the session's.
//!
//! # What this cannot see
//!
//! - a commit made outside the session's tools — by hand in another terminal, by an IDE, by a
//!   script whose output does not carry the summary line (`git commit -q` prints nothing);
//! - a `git merge`, which prints no sha;
//! - a subagent's commits: a child's transcript is its own file and its own session.
//!
//! # Bounded
//!
//! The transcript is read back from its end in [`MAX_PAGES`] windows at most. A session longer
//! than that is reported as not read to its start, and the caller says so rather than implying the
//! list is complete.

use std::path::Path;

use cadre_adapter::history::{
    read_window, HistoryRequest, HISTORY_MAX_BYTES_MAX, HISTORY_MAX_LINES_MAX,
};
use cadre_protocol::generated::{EventKind, SessionHistoryEvent, Vendor};

/// How many windows of a transcript one read walks. Each is at most
/// [`HISTORY_MAX_BYTES_MAX`] / [`HISTORY_MAX_LINES_MAX`], whichever ends first.
pub const MAX_PAGES: usize = 16;

/// The most shas one read reports. A session that made more commits than this keeps the newest.
pub const MAX_SHAS: usize = 200;

/// The most summary-shaped lines one tool result is read for. A real commit prints one; a command
/// that prints hundreds is not evidence, and this is what keeps one result's output from being the
/// whole of the extraction's cost.
const MAX_LINES_PER_RESULT: usize = 500;

// One result's line bound must be above the whole-extraction sha cap, or a single result could
// never fill the list and the cap would be unreachable. A compile-time check, so it holds without
// a test that clippy would flag as a constant assertion.
const _: () = assert!(MAX_LINES_PER_RESULT > MAX_SHAS);

/// What a session's transcript says about the commits it made.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SessionEvidence {
    /// Abbreviated (or full) object names git printed for commits this session created, in
    /// transcript order, oldest first, distinct.
    pub shas: Vec<String>,
    /// The transcript was read to its start **and** [`MAX_SHAS`] did not cut the list, so nothing
    /// this session made has been dropped. False is "there may be more", never "there are none".
    pub complete: bool,
}

/// Read a transcript for the commits its session made. `None` when it cannot be read at all.
///
/// Blocking: call it from `spawn_blocking`.
#[must_use]
pub fn read_evidence(path: &Path, vendor: Vendor) -> Option<SessionEvidence> {
    let (events, complete) = read_events(path, vendor)?;
    let (shas, exhaustive) = committed_shas(&events);
    Some(SessionEvidence {
        shas,
        complete: complete && exhaustive,
    })
}

/// A transcript's normalized events, oldest first, read back from its end in at most
/// [`MAX_PAGES`] windows, and whether the read reached its start. `None` when it cannot be read.
/// Shared by every reader of session evidence (commits here, review requests in `forges`).
///
/// Blocking: call it from `spawn_blocking`.
#[must_use]
pub fn read_events(path: &Path, vendor: Vendor) -> Option<(Vec<SessionHistoryEvent>, bool)> {
    let mut pages: Vec<Vec<SessionHistoryEvent>> = Vec::new();
    let mut before = None;
    let mut complete = false;
    for _ in 0..MAX_PAGES {
        let req = HistoryRequest {
            before,
            max_bytes: HISTORY_MAX_BYTES_MAX,
            max_lines: HISTORY_MAX_LINES_MAX,
        };
        let window = match read_window(path, vendor, &req) {
            Ok(window) => window,
            Err(_) if pages.is_empty() => return None,
            Err(_) => break,
        };
        let more = window.has_more;
        // A window that did not move the cursor would be read again forever.
        let stuck = before == Some(window.start);
        before = Some(window.start);
        pages.push(window.events);
        if !more {
            complete = true;
            break;
        }
        if stuck {
            break;
        }
    }
    // Pages were read newest first; the pairing below needs a call before its result.
    pages.reverse();
    Some((pages.into_iter().flatten().collect(), complete))
}

/// The object names this session's tool calls printed as new commits, oldest first, distinct —
/// and whether the list is **exhaustive**.
///
/// Capped at [`MAX_SHAS`], and the cap keeps the **newest**, because the branch list a client draws
/// is newest first: a deque drops the front as it fills, which is the oldest. The second value is
/// false when anything was dropped — by that cap, or by [`MAX_LINES_PER_RESULT`] cutting a result
/// short — so the caller can say "there may be more" instead of "there are none".
///
/// **Bounded during extraction, not after it.** One tool result can hold arbitrarily many
/// summary-shaped lines, so the cap applies as shas are met and a `HashSet` de-duplicates:
/// collecting first and trimming afterwards makes a hostile transcript a quadratic amount of work
/// on a blocking thread.
#[must_use]
pub fn committed_shas(events: &[SessionHistoryEvent]) -> (Vec<String>, bool) {
    use std::collections::{HashSet, VecDeque};

    let mut pending = std::collections::HashMap::new();
    let mut seen = HashSet::new();
    let mut shas: VecDeque<String> = VecDeque::new();
    let mut exhaustive = true;
    // `needs_verdict`: a native command item states its own verdict, and one that states none is
    // not a success -- it claims nothing, and the search is no longer exhaustive.
    let mut record = |command: &str, data: &serde_json::Value, needs_verdict: bool| {
        let output = data
            .get("output")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        let (mut found, mut whole_result) = summary_shas(output);
        if needs_verdict
            && data
                .get("isError")
                .and_then(serde_json::Value::as_bool)
                .is_none()
            && data
                .get("exitCode")
                .and_then(serde_json::Value::as_i64)
                .is_none()
        {
            exhaustive = false;
            return;
        }
        if data.get("isError") == Some(&serde_json::Value::Bool(true))
            || data
                .get("exitCode")
                .and_then(serde_json::Value::as_i64)
                .is_some_and(|code| code != 0)
            || output.lines().any(|line| {
                line.strip_prefix("Process exited with code ")
                    .and_then(|code| code.trim().parse::<i64>().ok())
                    .is_some_and(|code| code != 0)
            })
        {
            exhaustive &= found.is_empty() && whole_result;
            // An exec item reports the exit of the entire script. Git can print a commit receipt
            // and then fail to push it. Use only the output before a recognizable push failure.
            let Some(before_failure) = output_before_failed_push(command, output) else {
                return;
            };
            (found, whole_result) = summary_shas(before_failure);
        }
        exhaustive &= whole_result;
        for sha in found {
            if seen.insert(sha.clone()) {
                shas.push_back(sha);
                if shas.len() > MAX_SHAS {
                    shas.pop_front();
                    exhaustive = false;
                }
            }
        }
    };
    for event in events {
        let Some(data) = event.event.data.as_ref() else {
            continue;
        };
        // Current Codex executes commands inside `functions.exec`; these items carry the actual
        // command and its own output, so attribution never depends on parsing JavaScript wrappers.
        if event.event.kind == EventKind::Status
            && data.get("phase").and_then(serde_json::Value::as_str)
                == Some("codex_command_completed")
        {
            if let Some(detail) = data.get("detail") {
                if let Some(command) = command_of(detail).filter(|command| writes_a_commit(command))
                {
                    record(&command, detail, true);
                }
            }
            continue;
        }
        let Some(id) = data.get("toolCallId").and_then(serde_json::Value::as_str) else {
            continue;
        };
        match event.event.kind {
            EventKind::ToolCall => {
                if let Some(command) = command_of(data).filter(|command| writes_a_commit(command)) {
                    pending.insert(id.to_owned(), command);
                }
            }
            EventKind::ToolResult => {
                if let Some(command) = pending.remove(id) {
                    record(&command, data, false);
                }
            }
            _ => {}
        }
    }
    (shas.into_iter().collect(), exhaustive)
}

fn output_before_failed_push<'a>(command: &str, output: &'a str) -> Option<&'a str> {
    let (before, last) = command
        .rsplit_once([';', '\n'])
        .or_else(|| command.rsplit_once("&&"))?;
    let mut words = last.split_whitespace();
    if words.next() != Some("git") || words.next() != Some("push") || !writes_a_commit(before) {
        return None;
    }
    let mut offset = 0;
    for line in output.split_inclusive('\n').take(MAX_LINES_PER_RESULT) {
        if line.starts_with("fatal: unable to access ")
            || line.starts_with("error: failed to push some refs ")
        {
            return Some(&output[..offset]);
        }
        offset += line.len();
    }
    None
}

/// A tool call's command line, when its input carries one.
///
/// Read by the *shape of the input* rather than by tool name, because the vendors disagree about
/// the name (`Bash`, `shell`, `exec_command`, `commandExecution`, `run_command`) and agree about
/// the field: a `command`, `cmd`, or `CommandLine` that is a string, or an argv array
/// (`["bash","-lc","git commit …"]`).
fn command_of(data: &serde_json::Value) -> Option<String> {
    let input = data.get("input").unwrap_or(data);
    let command = input
        .get("command")
        .or_else(|| input.get("cmd"))
        .or_else(|| input.get("CommandLine"))?;
    match command {
        serde_json::Value::String(text) => Some(text.clone()),
        serde_json::Value::Array(parts) => Some(
            parts
                .iter()
                .filter_map(serde_json::Value::as_str)
                .collect::<Vec<_>>()
                .join(" "),
        ),
        _ => None,
    }
}

/// Whether a command line runs `git commit`, `git cherry-pick` or `git revert`.
///
/// Anywhere in the line, so `cd x && git add -A && git commit -m …` counts, and past git's global
/// options (`git -C dir commit`, `git -c k=v commit`). Deliberately loose — a quoted string that
/// happens to say "git commit" matches too — because this is only half the evidence: nothing is
/// attributed unless the result also carries the summary line.
#[must_use]
pub fn writes_a_commit(command: &str) -> bool {
    let tokens: Vec<&str> = command
        .split(|c: char| c.is_whitespace() || matches!(c, ';' | '&' | '|' | '(' | ')'))
        .filter(|token| !token.is_empty())
        .collect();
    let mut i = 0;
    while i < tokens.len() {
        let token = tokens[i];
        i += 1;
        if !(token == "git" || token.ends_with("/git")) {
            continue;
        }
        while i < tokens.len() && tokens[i].starts_with('-') {
            // `-C <dir>` and `-c <k=v>` take a value; every other global option is one token.
            i += if matches!(tokens[i], "-C" | "-c") {
                2
            } else {
                1
            };
        }
        if matches!(tokens.get(i), Some(&("commit" | "cherry-pick" | "revert"))) {
            // `--dry-run` writes nothing; a summary line beside it came from something else.
            let rest = &tokens[i + 1..];
            if !rest
                .iter()
                .take_while(|t| **t != "git")
                .any(|t| *t == "--dry-run")
            {
                return true;
            }
        }
    }
    false
}

/// The shas in git's success lines: `[main 4f2a1c9] subject`, `[main (root-commit) 4f2a1c9] …`,
/// `[detached HEAD 4f2a1c9] …`. The sha is the last word inside the brackets, and there must be a
/// word before it — a bare `[deadbeef]` is not git's line.
///
/// The second value is false when [`MAX_LINES_PER_RESULT`] cut the output short, so a summary line
/// below the cut is not silently lost: a commit whose success line follows five hundred lines of
/// hook output would otherwise read as "this session committed nothing".
#[must_use]
pub fn summary_shas(output: &str) -> (Vec<String>, bool) {
    let mut out = Vec::new();
    let lines: Vec<&str> = output.lines().collect();
    let whole = lines.len() <= MAX_LINES_PER_RESULT;
    for line in lines.into_iter().take(MAX_LINES_PER_RESULT) {
        let Some(rest) = line.trim_start().strip_prefix('[') else {
            continue;
        };
        let Some((inside, _)) = rest.split_once(']') else {
            continue;
        };
        let mut words = inside.split_whitespace();
        let Some(last) = words.next_back() else {
            continue;
        };
        if words.next().is_none() {
            continue;
        }
        let hex = last.len() >= 7
            && last.len() <= 40
            && last
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        if hex {
            out.push(last.to_owned());
        }
    }
    (out, whole)
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::SessionHistoryEventEvent;
    use serde_json::json;

    fn event(kind: EventKind, data: serde_json::Value) -> SessionHistoryEvent {
        SessionHistoryEvent {
            event: SessionHistoryEventEvent {
                data: Some(data),
                kind,
            },
            seq: 0,
            ts: "2026-10-02T00:00:00Z".to_owned(),
        }
    }

    fn call(id: &str, command: serde_json::Value) -> SessionHistoryEvent {
        event(
            EventKind::ToolCall,
            json!({ "toolCallId": id, "name": "Bash", "input": { "command": command } }),
        )
    }

    fn result(id: &str, output: &str, is_error: bool) -> SessionHistoryEvent {
        event(
            EventKind::ToolResult,
            json!({ "toolCallId": id, "output": output, "isError": is_error }),
        )
    }

    #[test]
    fn a_command_line_is_recognised_past_global_options_and_chains() {
        assert!(writes_a_commit("git commit -m x"));
        assert!(writes_a_commit(
            "cd repo && git add -A && git commit -m 'x'"
        ));
        assert!(writes_a_commit(
            "git -C /repo -c user.name=a commit --amend --no-edit"
        ));
        assert!(writes_a_commit("/usr/bin/git cherry-pick abc1234"));
        assert!(writes_a_commit("(git revert --no-edit HEAD)"));
        assert!(!writes_a_commit("git log --oneline"));
        assert!(!writes_a_commit("git show commit"));
        assert!(!writes_a_commit("echo commit"));
    }

    /// The lines are the ones a real git printed (2.5x): commit, root commit, detached, amend.
    #[test]
    fn only_gits_summary_line_yields_a_sha() {
        let output = "[main becb50f] fix the parser (#12)\n 1 file changed, 1 insertion(+)\n";
        assert_eq!(summary_shas(output), (vec!["becb50f".to_owned()], true));
        assert_eq!(
            summary_shas(
                "[main (root-commit) 4f2a1c9] first\n[detached HEAD 023799a] Revert \"side\""
            ),
            (vec!["4f2a1c9".to_owned(), "023799a".to_owned()], true)
        );
        // Not git's line: no branch word, not hex, too short, upper case, or no bracket at all.
        assert!(
            summary_shas("[deadbeef] x\n[main notasha] x\n[main abc] x\n[main ABCDEF1] x")
                .0
                .is_empty()
        );
        assert!(
            summary_shas("commit becb50f\nMerge made by the 'ort' strategy.")
                .0
                .is_empty()
        );
        // A result longer than the bound is read only to the bound, and says so.
        let long = "[x] noise\n".repeat(MAX_LINES_PER_RESULT + 1);
        assert!(!summary_shas(&long).1, "the cut is reported");
    }

    /// **Both halves of the evidence.** A commit command with git's line is attributed; a `git log`
    /// printing the same line is not; a failed commit is not; a result with no call is not.
    #[test]
    fn a_sha_is_attributed_only_to_a_commit_the_session_ran() {
        let events = vec![
            call("t1", json!("git commit -m one")),
            result("t1", "[main aaaaaaa] one\n", false),
            call("t2", json!("git log -1")),
            result("t2", "[main bbbbbbb] printed, not made\n", false),
            call("t3", json!("git commit -m three")),
            result("t3", "[main ccccccc] rejected by a hook\n", true),
            result("t4", "[main ddddddd] no call\n", false),
            // Codex's argv form, and a repeat of a sha already seen.
            call("t5", json!(["bash", "-lc", "git commit --amend --no-edit"])),
            result("t5", "[main eeeeeee] one\n[main aaaaaaa] one\n", false),
            // Antigravity's `run_command` uses `CommandLine`.
            event(
                EventKind::ToolCall,
                json!({ "toolCallId": "t6", "name": "run_command", "input": { "CommandLine": "git commit -m agy" } }),
            ),
            result("t6", "[main fffffff] agy\n", false),
        ];
        assert_eq!(
            committed_shas(&events),
            (
                vec![
                    "aaaaaaa".to_owned(),
                    "eeeeeee".to_owned(),
                    "fffffff".to_owned()
                ],
                false
            )
        );
    }

    #[test]
    fn codex_native_commands_attribute_only_successful_commits() {
        let native = |id: &str, command: &str, output: &str, code: i64| {
            event(
                EventKind::Status,
                json!({ "phase": "codex_command_completed", "detail": {
                    "id": id, "command": ["/bin/zsh", "-lc", command], "output": output,
                    "exitCode": code, "isError": code != 0,
                }}),
            )
        };
        let events = vec![
            native("first", "git commit -m one", "[main aaaaaaa] one", 0),
            native("log", "git log -1", "[main bbbbbbb] printed", 0),
            native(
                "failed",
                "git commit -m two",
                "[main ccccccc] hook failed",
                1,
            ),
            native(
                "amend",
                "git commit --amend --no-edit",
                "[main ddddddd] amended",
                0,
            ),
            call("direct", json!("git commit -m one")),
            result("direct", "[main aaaaaaa] one", false),
        ];
        assert_eq!(
            committed_shas(&events),
            (vec!["aaaaaaa".into(), "ddddddd".into()], false)
        );
    }

    #[test]
    fn a_native_command_with_no_verdict_claims_nothing_and_is_not_exhaustive() {
        let events = vec![event(
            EventKind::Status,
            json!({ "phase": "codex_command_completed", "detail": {
                "id": "u", "command": ["git", "commit", "-m", "x"], "output": "[main aaaaaaa] x",
            }}),
        )];
        assert_eq!(committed_shas(&events), (vec![], false));
    }

    #[test]
    fn a_dry_run_commit_is_not_a_commit() {
        assert!(!writes_a_commit("git commit --dry-run && git log -1"));
        assert!(writes_a_commit("git commit --dry-run; git commit -m real"));
    }

    #[test]
    fn legacy_failed_command_envelopes_do_not_claim_commits_or_complete_absence() {
        let events = vec![
            call("legacy", json!("git commit -m one && git push")),
            result(
                "legacy",
                "Process exited with code 1\n[main aaaaaaa] one\nPush failed",
                false,
            ),
        ];
        assert_eq!(committed_shas(&events), (vec![], false));
    }

    #[test]
    fn a_signed_commit_before_a_failed_push_is_kept() {
        let events = vec![
            call("chain", json!("git add .; git commit -S -m one; if ($LASTEXITCODE -ne 0) { throw 'commit failed' }; git verify-commit HEAD; git push origin HEAD")),
            result("chain", "[feat/x c3fe1cd7] one\nfatal: unable to access 'https://example.test/r': connection reset\n", true),
        ];
        assert_eq!(committed_shas(&events), (vec!["c3fe1cd7".into()], false));
    }

    /// **The cap is a bound on the work, not just on the answer.** A single hostile result with
    /// thousands of summary-shaped lines yields exactly `MAX_SHAS`, and the function returns rather
    /// than collecting them all first.
    #[test]
    fn a_hostile_result_cannot_make_the_extraction_unbounded() {
        let long = "[x] noise\n".repeat(MAX_LINES_PER_RESULT + 1);
        assert!(
            !summary_shas(&long).1,
            "a result cut at the bound reports it"
        );
        // `MAX_LINES_PER_RESULT > MAX_SHAS` by construction, so the cap that bites first in one
        // result's extraction is `MAX_SHAS`. Stated as a const assertion rather than an
        // `assert!` in a test body, which `clippy::assertions_on_constants` rejects under
        // `-D warnings` - the same reason `CI` runs clippy with that flag.

        // Exactly `MAX_SHAS` distinct commits: no eviction, so the list is exhaustive.
        let mut output = String::new();
        for n in 0..MAX_SHAS {
            output.push_str(&format!("[main {:07x}] commit {n}\n", n + 0x1000000));
        }
        let events = vec![
            call("t1", json!("git commit -m one")),
            result("t1", &output, false),
        ];
        let (shas, exhaustive) = committed_shas(&events);
        assert_eq!(shas.len(), MAX_SHAS);
        assert!(exhaustive, "nothing was dropped");

        // One more than the cap, and the **newest** survive while the oldest is what goes.
        output.push_str(&format!("[main {:07x}] the newest\n", 0xFFFFFFF));
        let events = vec![
            call("t1", json!("git commit -m one")),
            result("t1", &output, false),
        ];
        let (shas, exhaustive) = committed_shas(&events);
        assert_eq!(shas.len(), MAX_SHAS);
        assert!(!exhaustive, "the cap dropped one, so it is not exhaustive");
        assert_eq!(
            shas.last().map(String::as_str),
            Some("fffffff"),
            "the newest is kept"
        );
        assert_eq!(
            shas.first().map(String::as_str),
            Some("1000001"),
            "the oldest is the one dropped"
        );
    }

    /// A real Claude transcript on disk: the shas come out, and a short file is read to its start.
    #[test]
    fn a_transcript_file_is_read_for_its_commits() {
        let dir =
            std::env::temp_dir().join(format!("cadred-session-commits-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.jsonl");
        let lines = [
            json!({"type":"assistant","uuid":"a1","timestamp":"2026-10-02T00:00:00Z","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"git commit -m one"}}]}}),
            json!({"type":"user","uuid":"u1","parentUuid":"a1","timestamp":"2026-10-02T00:00:01Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"[main 1234abc] one\n 1 file changed"}]}}),
        ];
        let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
        std::fs::write(&path, text).unwrap();
        let evidence = read_evidence(&path, Vendor::Claude).expect("readable");
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(evidence.shas, vec!["1234abc"]);
        assert!(evidence.complete);
        assert_eq!(
            read_evidence(&dir.join("missing.jsonl"), Vendor::Claude),
            None
        );
    }

    /// **A result cut at the line bound is not an exhaustive read.** A commit whose success line
    /// follows more than [`MAX_LINES_PER_RESULT`] lines (a hook, a `post-commit` script) is not
    /// seen, and the evidence must say so rather than reporting a confident empty list.
    #[test]
    fn a_result_cut_at_the_line_bound_reports_the_search_as_partial() {
        let dir = std::env::temp_dir().join(format!("cadred-session-cut-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("cut.jsonl");
        let mut output = "[hook] noise\n".repeat(MAX_LINES_PER_RESULT + 1);
        output.push_str("[main 1234abc] the real commit\n");
        let lines = [
            json!({"type":"assistant","uuid":"a1","timestamp":"2026-10-02T00:00:00Z","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"git commit -m one"}}]}}),
            json!({"type":"user","uuid":"u1","parentUuid":"a1","timestamp":"2026-10-02T00:00:01Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":output}]}}),
        ];
        let text: String = lines.iter().map(|line| format!("{line}\n")).collect();
        std::fs::write(&path, text).unwrap();
        let evidence = read_evidence(&path, Vendor::Claude).expect("readable");
        let _ = std::fs::remove_dir_all(&dir);
        assert!(
            evidence.shas.is_empty(),
            "the cut hid the commit: {evidence:?}"
        );
        assert!(!evidence.complete, "and the cut is reported: {evidence:?}");
    }
}
