//! CADRE's no-approval mode, carried out by Codex itself (#1417).
//!
//! # What Codex offers, measured against `codex-cli 0.163.0`
//!
//! - `thread/start`, `thread/resume` and `thread/fork` take `approvalPolicy` and a `sandbox` mode
//!   (`read-only` | `workspace-write` | `danger-full-access`), and answer with the policy and the
//!   sandbox the thread actually got.
//! - `turn/start` takes `approvalPolicy` and a `sandboxPolicy` object, documented as "for this turn
//!   and subsequent turns". Nothing else changes them: `turn/steer` carries input only, and no other
//!   client method touches the policy. **A turn already running keeps what it started with.**
//! - The override is **persisted**. A thread turned with `dangerFullAccess` and later resumed with
//!   no `sandbox` comes back as `dangerFullAccess` — so "send nothing and let Codex's default apply"
//!   does not restore anything, and leaving no-approval mode always sends an explicit sandbox.
//! - A subagent takes its parent's policy **when it is spawned** and keeps it. A later parent turn
//!   under `on-request` does not reach a child already loaded, `thread/resume` on the child does not
//!   either, and a `turn/start` addressed to the child is refused ("direct app-server input is not
//!   allowed for multi-agent v2 sub-agents"). A child that is unloaded (`thread/archive`, then
//!   `thread/unarchive` to put it back) is reloaded on its next use under the parent's policy.
//!
//! # The one rule
//!
//! **Codex must never keep full access after a person asked for approvals again.** Everything here
//! serves it: [`ThreadPolicy::next`] sends the way back out on the next turn, the session refuses
//! the switch while a turn it cannot change is running, and unloads the subagents that could still
//! hold the old sandbox.

use std::path::Path;

use serde_json::{json, Value};

/// The `approvalPolicy` CADRE's "Ask me" sends: Codex asks before anything its sandbox stops.
pub const ASK: &str = "on-request";
/// The `approvalPolicy` of no-approval mode: Codex asks nobody.
pub const NEVER: &str = "never";

/// `turn/start`'s spelling of the `danger-full-access` sandbox.
#[must_use]
pub fn full_access() -> Value {
    json!({ "type": "dangerFullAccess" })
}

/// `read-only`, the strictest sandbox — what "Ask me" falls back to when the configured one cannot
/// be read. Stricter than the person's own setting asks more often; it never asks less.
#[must_use]
pub fn read_only() -> Value {
    json!({ "type": "readOnly", "networkAccess": false })
}

/// What one `turn/start` has to carry, as [`ThreadPolicy::next`] decides it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Next {
    /// The thread already runs the policy the mode asks for: send no override, so the request is
    /// byte-identical to the one that shipped before #1417.
    Nothing,
    /// Send `approvalPolicy` and `sandboxPolicy`; on success, Codex runs these from now on.
    Send { approval: Value, sandbox: Value },
    /// The thread may hold a full-access sandbox and "Ask me" is due, but the sandbox to restore is
    /// not known yet. Read it ([`sandbox_from_config`]), [`ThreadPolicy::know_ask_sandbox`], ask again.
    NeedAskSandbox,
}

/// The approval policy of one Codex thread: what CADRE wants and what Codex was last given.
#[derive(Debug, Default)]
pub struct ThreadPolicy {
    /// CADRE's no-approval mode is on.
    bypass: bool,
    /// `(approvalPolicy, sandbox)` the thread was last started, resumed or turned under, as Codex
    /// reported it or as CADRE last sent it.
    applied: (Value, Value),
    /// The sandbox "Ask me" restores — the one the person's own Codex configuration gives. `None`
    /// until something said: an "Ask me" start's answer, or [`sandbox_from_config`].
    ask_sandbox: Option<Value>,
}

impl ThreadPolicy {
    /// Record what `thread/start` / `resume` / `fork` answered.
    ///
    /// `sent_approval` stands in for an answer that does not say, and a requested bypass stands in
    /// for a sandbox the answer does not report. That over-assumes full access, which is the safe
    /// direction: the cost is one redundant override on the way out, where under-assuming it would
    /// send nothing and leave Codex unsandboxed under "Ask me". (#1428 took the same line for a
    /// Claude host that does not report its launch mode.)
    pub fn record_thread(&mut self, answer: &Value, bypass: bool, sent_approval: &str) {
        let approval = answer
            .get("approvalPolicy")
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or_else(|| json!(sent_approval));
        let sandbox = answer
            .get("sandbox")
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| if bypass { full_access() } else { Value::Null });
        self.bypass = bypass;
        /*
          **An "Ask me" thread's own sandbox is the one to come back to** — the configured one on a
          fresh start, and on a resume the one its last asking turn ran under. Not a full-access
          one: on a resume that may be a no-approval run persisted into the thread, and taking it as
          "what Ask me gave" is exactly how a resumed chat would keep full access. A full-access
          answer leaves the question open for `sandbox_from_config`, which tells the person's own
          `danger-full-access` (#1436) apart from CADRE's.
        */
        if !bypass && !is_full_access(&sandbox) && sandbox.is_object() {
            self.ask_sandbox = Some(sandbox.clone());
        }
        self.applied = (approval, sandbox);
    }

    /// Switch no-approval mode on or off. It reaches Codex on the next `turn/start` ([`Self::next`]).
    pub fn set_bypass(&mut self, bypass: bool) {
        self.bypass = bypass;
    }

    #[must_use]
    pub fn bypass(&self) -> bool {
        self.bypass
    }

    /// The configured sandbox, read when [`Next::NeedAskSandbox`] asked for it.
    pub fn know_ask_sandbox(&mut self, sandbox: Value) {
        self.ask_sandbox = Some(sandbox);
    }

    /// What the next `turn/start` carries.
    ///
    /// - No-approval mode: `never` + full access, unless the thread already runs exactly that.
    /// - "Ask me" on a thread that cannot be holding full access or `never`: nothing. Whatever
    ///   sandbox it has came from the person's own configuration, and #1436 is about that, not this.
    /// - "Ask me" on a thread that may be: `on-request` with the configured sandbox — which is
    ///   full access only when the person configured exactly that.
    #[must_use]
    pub fn next(&self) -> Next {
        let desired = if self.bypass {
            (json!(NEVER), full_access())
        } else {
            if !self.may_skip_asking() {
                return Next::Nothing;
            }
            let Some(sandbox) = &self.ask_sandbox else {
                return Next::NeedAskSandbox;
            };
            (json!(ASK), sandbox.clone())
        };
        if desired == self.applied {
            Next::Nothing
        } else {
            Next::Send {
                approval: desired.0,
                sandbox: desired.1,
            }
        }
    }

    /// A `turn/start` carrying `next`'s override was accepted, so Codex runs it from now on.
    pub fn applied(&mut self, approval: Value, sandbox: Value) {
        self.applied = (approval, sandbox);
    }

    /// The thread may currently skip asking: `never`, or a full-access sandbox.
    fn may_skip_asking(&self) -> bool {
        self.applied.0 != json!(ASK) || is_full_access(&self.applied.1)
    }
}

fn is_full_access(sandbox: &Value) -> bool {
    sandbox.get("type").and_then(Value::as_str) == Some("dangerFullAccess")
}

/// The sandbox "Ask me" gives in `cwd`, from `config/read`'s `config` — what `thread/start` would
/// resolve with no `sandbox` of ours.
///
/// Codex's own rule, as measured on 0.163.0: an explicit `sandbox_mode` wins; with none, a trusted
/// project gets `workspace-write` and anything else `read-only`. The nearest `[projects]` entry
/// at or above `cwd` decides trust, which covers a project trusted at its repository root. Anything
/// this cannot read — a mode it has not seen, a path spelled differently — comes out `read-only`,
/// stricter than Codex would be and never looser.
#[must_use]
pub fn sandbox_from_config(config: &Value, cwd: &str) -> Value {
    let workspace_write = || {
        let w = config
            .get("sandbox_workspace_write")
            .unwrap_or(&Value::Null);
        json!({
            "type": "workspaceWrite",
            "writableRoots": w.get("writable_roots").filter(|v| v.is_array()).cloned().unwrap_or_else(|| json!([])),
            "networkAccess": w.get("network_access").and_then(Value::as_bool).unwrap_or(false),
            "excludeTmpdirEnvVar": w.get("exclude_tmpdir_env_var").and_then(Value::as_bool).unwrap_or(false),
            "excludeSlashTmp": w.get("exclude_slash_tmp").and_then(Value::as_bool).unwrap_or(false),
        })
    };
    match config.get("sandbox_mode").and_then(Value::as_str) {
        Some("danger-full-access") => full_access(),
        Some("workspace-write") => workspace_write(),
        Some(_) => read_only(),
        None if trusted(config.get("projects"), cwd) => workspace_write(),
        None => read_only(),
    }
}

/// Whether the nearest `[projects."<path>"]` at or above `cwd` says `trust_level = "trusted"`.
fn trusted(projects: Option<&Value>, cwd: &str) -> bool {
    let Some(projects) = projects.and_then(Value::as_object) else {
        return false;
    };
    let canonical = std::fs::canonicalize(cwd).ok();
    let spellings = std::iter::once(Path::new(cwd).to_path_buf()).chain(canonical);
    for spelling in spellings {
        for dir in spelling.ancestors() {
            if let Some(entry) = projects.get(dir.to_string_lossy().as_ref()) {
                return entry.get("trust_level").and_then(Value::as_str) == Some("trusted");
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask_start(sandbox: Value) -> ThreadPolicy {
        let mut policy = ThreadPolicy::default();
        policy.record_thread(
            &json!({ "approvalPolicy": "on-request", "sandbox": sandbox }),
            false,
            ASK,
        );
        policy
    }

    fn workspace() -> Value {
        json!({ "type": "workspaceWrite", "writableRoots": [], "networkAccess": false,
                "excludeTmpdirEnvVar": false, "excludeSlashTmp": false })
    }

    #[test]
    fn an_ask_thread_that_never_bypassed_sends_nothing() {
        assert_eq!(ask_start(workspace()).next(), Next::Nothing);
        // Even under the person's own full access (#1436): that is not CADRE's to take away, and
        // the configured sandbox is exactly what Codex already has once it is known.
        let mut theirs = ask_start(full_access());
        assert_eq!(theirs.next(), Next::NeedAskSandbox);
        theirs.know_ask_sandbox(full_access());
        assert_eq!(theirs.next(), Next::Nothing);
    }

    #[test]
    fn a_bypass_start_needs_nothing_until_approvals_come_back() {
        let mut policy = ThreadPolicy::default();
        policy.record_thread(
            &json!({ "approvalPolicy": "never", "sandbox": full_access() }),
            true,
            NEVER,
        );
        assert_eq!(policy.next(), Next::Nothing);
        policy.set_bypass(false);
        assert_eq!(policy.next(), Next::NeedAskSandbox);
        policy.know_ask_sandbox(workspace());
        assert_eq!(
            policy.next(),
            Next::Send {
                approval: json!(ASK),
                sandbox: workspace()
            }
        );
    }

    /// The way in and back out on one thread: the configured sandbox comes back, not full access.
    #[test]
    fn leaving_no_approval_mode_restores_the_sandbox_the_chat_had() {
        let mut policy = ask_start(workspace());
        policy.set_bypass(true);
        let Next::Send { approval, sandbox } = policy.next() else {
            panic!("entering no-approval mode sends the bypass");
        };
        assert_eq!((&approval, &sandbox), (&json!(NEVER), &full_access()));
        policy.applied(approval, sandbox);
        assert_eq!(policy.next(), Next::Nothing, "and only once");

        policy.set_bypass(false);
        assert_eq!(
            policy.next(),
            Next::Send {
                approval: json!(ASK),
                sandbox: workspace()
            }
        );
    }

    /// A switch in and straight back out before any turn ran sends nothing: Codex never had it.
    #[test]
    fn a_bypass_no_turn_ever_carried_leaves_nothing_to_undo() {
        let mut policy = ask_start(workspace());
        policy.set_bypass(true);
        policy.set_bypass(false);
        assert_eq!(policy.next(), Next::Nothing);
    }

    /// **A resumed thread's full access is not taken as "what Ask me gave".** Codex persists a turn
    /// override, so a chat last run without approvals resumes as `dangerFullAccess` even though the
    /// resume asked for `on-request`. Taking that at its word would leave "Ask me" unsandboxed.
    #[test]
    fn a_resume_that_reports_full_access_is_corrected_on_the_first_turn() {
        let mut policy = ThreadPolicy::default();
        policy.record_thread(
            &json!({ "approvalPolicy": "on-request", "sandbox": full_access() }),
            false,
            ASK,
        );
        assert_eq!(policy.next(), Next::NeedAskSandbox);
        policy.know_ask_sandbox(workspace());
        assert!(matches!(policy.next(), Next::Send { .. }));
    }

    /// An answer that does not report its policy is taken at what was asked for — and a requested
    /// bypass at full access, so the way out is still sent.
    #[test]
    fn an_answer_that_does_not_say_is_taken_at_the_request() {
        let mut policy = ThreadPolicy::default();
        policy.record_thread(&json!({ "thread": { "id": "t" } }), true, NEVER);
        assert_eq!(policy.next(), Next::Nothing);
        policy.set_bypass(false);
        assert_eq!(policy.next(), Next::NeedAskSandbox);

        let mut asking = ThreadPolicy::default();
        asking.record_thread(&json!({ "thread": { "id": "t" } }), false, ASK);
        assert_eq!(
            asking.next(),
            Next::Nothing,
            "an older or silent server is left alone"
        );
    }

    #[test]
    fn the_configured_sandbox_follows_codexs_own_rule() {
        assert_eq!(
            sandbox_from_config(&json!({ "sandbox_mode": "danger-full-access" }), "/w"),
            full_access()
        );
        assert_eq!(
            sandbox_from_config(&json!({ "sandbox_mode": "read-only" }), "/w"),
            read_only()
        );
        assert_eq!(
            sandbox_from_config(
                &json!({ "sandbox_mode": "workspace-write",
                         "sandbox_workspace_write": { "network_access": true, "writable_roots": ["/x"] } }),
                "/w"
            ),
            json!({ "type": "workspaceWrite", "writableRoots": ["/x"], "networkAccess": true,
                    "excludeTmpdirEnvVar": false, "excludeSlashTmp": false })
        );
        // No mode: trust decides, the nearest entry wins, and anything unreadable is read-only.
        let projects = json!({ "projects": {
            "/repo": { "trust_level": "trusted" },
            "/repo/vendored": { "trust_level": "untrusted" },
        } });
        assert_eq!(sandbox_from_config(&projects, "/repo/src"), workspace());
        assert_eq!(
            sandbox_from_config(&projects, "/repo/vendored/x"),
            read_only()
        );
        assert_eq!(sandbox_from_config(&projects, "/elsewhere"), read_only());
        assert_eq!(
            sandbox_from_config(&json!({ "sandbox_mode": "a-future-mode" }), "/w"),
            read_only()
        );
        assert_eq!(sandbox_from_config(&Value::Null, "/w"), read_only());
    }
}
