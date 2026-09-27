//! The `PreToolUse` hook CADRE installs into a `pty` session, and the shim that runs it.
//!
//! Everything here is a consequence of one measurement report
//! (`docs/superpowers/specs/2026-08-11-pty-approval-hook-spike-findings.md`), so the constraints
//! are recorded beside the code that obeys them rather than left to be rediscovered.
//!
//! # Why `PreToolUse` and not `PermissionRequest`
//!
//! `PermissionRequest` is shaped exactly like the SDK's `canUseTool` callback and looks like the
//! right event. It is not: measured against `claude 2.1.218` it **does not fire at all under
//! `bypassPermissions`** (spike run `K`), carries **no `tool_use_id`**, renders the CLI's own
//! prompt *concurrently* while the hook waits — so a local human and a remote viewer race for one
//! decision — and **ignores exit 2** (run `M2`), which is the only fail-closed primitive there is.
//! `PreToolUse` fires unconditionally, carries `tool_use_id` (the same id the daemon's
//! `trackPendingRequest` keys on), shows `⎿ Waiting…` and no prompt while it blocks, and honours
//! `allow`/`deny` against `bypassPermissions` (runs `A`, `B`, `E`, `I`).
//!
//! # Why a `command` shim and not the `http` hook type
//!
//! The `http` hook type would let cadred be the endpoint with no interpreter start-up per tool
//! call, and it was measured working end to end (run `O`). It is still the wrong choice, because
//! hook failure is **fail-open**: a hook that errors, times out, or cannot reach its endpoint hands
//! the decision back to the session, which under `bypassPermissions` runs the tool (runs `D`, `P2`,
//! `C`). A dead daemon would therefore silently un-gate every tool call — the failure a security
//! control may not have. The one fail-closed primitive is a **`command` hook exiting 2** (run `G`),
//! so the shim is a command hook that exits 2 on connection failure, non-200, malformed reply,
//! missing configuration, or its own deadline.
//!
//! # Why the shim has no file on disk, and why this port answers that better
//!
//! The spike assumed a shipped `cadre-approve` binary. `approval-hook.ts` rejected it three ways
//! and inlined a JavaScript program into the hook command instead
//! (`node -e "eval(gunzipSync(base64))"` via `process.execPath`). Its three reasons are all correct
//! and **a single static binary that dispatches to itself answers every one of them more directly**:
//!
//! | the objection | the inlined-JS answer | `cadred --approve-hook` |
//! |---|---|---|
//! | a generated file is a code-execution vector — whoever writes it picks its path and mode, and another local process can replace the program the CLI is about to run *as this user* | nothing is written | nothing is written; the program is the daemon binary that is already running |
//! | it has to be packaged, and a packaging miss fails **open** (exit 127 is run `D`: the tool runs) | nothing to package | nothing to package, and there is no second artifact that *could* go missing — if the daemon exists, so does the shim |
//! | dev and prod diverge (under vitest the package runs from `src/`, where a `.mjs` sibling is not where the bundle would put it) | one string in both | one binary in both; the hook runs the same image the daemon is running |
//!
//! And it removes the reason the TypeScript needed the encoding at all. Two measured costs go with
//! the JavaScript program:
//!
//! - **It needs a Node interpreter.** `process.execPath` is the node running cadred. That single
//!   fact is what a Node-free daemon cannot have, and it is the piece that makes this port's
//!   premise real rather than aspirational.
//! - **The whole command string is prepended to the model-visible error.** Measured against the
//!   real CLI: when the hook exits 2, Claude Code puts the command into the tool result the model
//!   reads — `PreToolUse:Bash hook error: ["…node.exe" -e "…"]: CADRE refused this tool call…`.
//!   The gzip+base64 was a **legibility** fix, taking that preamble from 3,604 characters to 1,504.
//!   [`approval_hook_command`] produces roughly **50**: a quoted path and one flag. The preamble
//!   effectively disappears from the one message a human or a model most needs to read.
//!
//! **Quoting.** The command string is handed to a *shell* whose identity is not ours to choose —
//! measured on this machine, Claude Code's hook shell has both `SHELL=…/Git/bin/bash.exe` and
//! `ComSpec=cmd.exe` in scope. The executable path is wrapped in double quotes, which is correct in
//! `cmd.exe` and in POSIX `sh` for this string (backslashes are literal inside double quotes in
//! `sh`, and an install path has no `$` or backtick); the flag is a bare ASCII token that is
//! special to neither. [`approval_hook_command`] refuses a path containing a character that would
//! break that claim, rather than emitting a command that is correct in one shell and not the other.
//!
//! # Why the secret is in the environment and not on the command line
//!
//! Both are readable by another process running as this user; only one is readable by *other*
//! users. A process command line is exposed by `Win32_Process.CommandLine` and by
//! `/proc/pid/cmdline`, while an environment block needs `PROCESS_VM_READ` (Windows) or ownership
//! of `/proc/pid/environ` (Linux). The `--settings` JSON is on the command line by construction, so
//! the token goes in [`APPROVAL_TOKEN_ENV`] instead. See [`super::approval_gate`] for what the
//! token can and cannot do — the short version is that it buys the right to *ask* a question, never
//! to answer one.

use std::io::{Read as _, Write as _};
use std::net::TcpStream;
use std::time::Duration;

use serde::Serialize;

/// The environment the shim reads. Named, exported and asserted in tests, because a rename that
/// missed one side would make every hook exit 2 — a fail-closed break, but a total one.
pub const APPROVAL_URL_ENV: &str = "CADRE_APPROVAL_URL";
pub const APPROVAL_TOKEN_ENV: &str = "CADRE_APPROVAL_TOKEN";
pub const APPROVAL_TIMEOUT_ENV: &str = "CADRE_APPROVAL_TIMEOUT_MS";

/// The flag that turns the daemon binary into the shim.
///
/// A **flag** rather than an `argv[0]` alias or a subcommand: an alias needs a second file (the
/// thing this design exists to avoid), and a subcommand would sit in the daemon's user-facing CLI
/// where somebody would eventually document it. This is deliberately not a user-facing entry
/// point; it is an internal dispatch target whose only caller is a hook command CADRE itself wrote.
pub const APPROVE_HOOK_FLAG: &str = "--approve-hook";

/// Which tools a remote human is asked about.
///
/// **`PreToolUse` fires for every tool call**, including the ones the CLI would have auto-approved
/// (run `C`: a `Bash(echo …)` the CLI runs without prompting still invoked the hook). Gating all of
/// them would put a remote round trip in front of every `Read` and `Glob` — unusable, and not what
/// an approval is for. The CLI's own rule for "would this have prompted" is not reproducible from a
/// hook payload, so this is a deliberate approximation: everything that writes, executes, or
/// reaches the network, plus every MCP tool, because an MCP tool's name says nothing about what it
/// does.
///
/// A regex, matched against the tool name **by the CLI** — so it is the CLI's dialect, not this
/// crate's, and nothing here compiles it. Over-asking is the safe direction of error and is the
/// direction this list errs in: a `Bash(ls)` the user had allowlisted still asks.
///
/// `WebSearch` is here beside `WebFetch` after a review pointed out the inconsistency: the promise
/// this list makes is "what writes, executes or reaches the network", and a search query is a
/// string of the agent's choosing leaving the machine.
pub const DEFAULT_APPROVAL_MATCHER: &str =
    "Bash|Edit|MultiEdit|NotebookEdit|Write|WebFetch|WebSearch|mcp__.*";

/// Three deadlines, ordered, and the ordering is the point (spike §"The design this enables", 4).
///
/// Claude kills a hook at its configured `timeout` and then **falls through to its normal
/// permission logic**, which under `bypassPermissions` runs the tool. So whoever intends to enforce
/// "nobody answered, refuse" must land before that, or expiry is a race whose losing branch
/// executes the call. Two components each believing they own the deadline is exactly that race.
///
/// - [`DEFAULT_APPROVAL_DEADLINE_MS`] — the gate answers, with a `deny`, at 600 s.
/// - [`DEFAULT_SHIM_DEADLINE_MS`] — the shim gives up and exits 2 at 700 s, if the gate did not
///   answer at all (a daemon wedged rather than dead).
/// - [`DEFAULT_HOOK_TIMEOUT_S`] — the CLI kills the hook at 900 s. Reaching this is fail-open and
///   means both deadlines above failed to fire.
///
/// 600 s is the CLI's own default hook timeout; a request that outlives it is denied, which is the
/// conservative answer. Run `I` measured 700.010 s of real blocking under `"timeout": 900`, so the
/// outer number is inside what was proven rather than extrapolated.
pub const DEFAULT_APPROVAL_DEADLINE_MS: u64 = 600_000;
pub const DEFAULT_SHIM_DEADLINE_MS: u64 = 700_000;
pub const DEFAULT_HOOK_TIMEOUT_S: u64 = 900;

/// How much daylight each deadline must have over the one inside it.
///
/// Strict ordering alone is not enough: `600000 < 600001 < 600002` satisfies `<` and is useless.
/// The outer timers are owned by *other processes* — Claude starts counting before it has launched
/// the shim at all — so a margin smaller than process start-up is a margin the outer timer wins,
/// and the outer timer failing first is fail-open.
///
/// **Kept at ten seconds even though this port made start-up far cheaper.** A `node -e` that must
/// parse and gunzip a program was the thing ten seconds was generously sized for; a static binary
/// that reads three environment variables starts in single-digit milliseconds. The number is not
/// lowered because nothing is bought by lowering it: the margin is subtracted from an
/// already-generous 900 s outer bound, and a tighter one would have to be re-justified on every
/// machine that is slower than the one it was measured on.
pub const MIN_DEADLINE_MARGIN_MS: u64 = 10_000;

/// The maximum hook payload the shim will forward. A `Write` of a large file arrives here in full.
const MAX_PAYLOAD_BYTES: usize = 8_000_000;
/// The maximum reply the shim will read back. Anything larger is not a decision.
const MAX_REPLY_BYTES: usize = 1_000_000;

/// The hook command, quoted for whichever shell the CLI hands it to.
///
/// # Errors
///
/// Refuses a path that cannot be quoted safely for **both** `cmd.exe` and POSIX `sh`: a double
/// quote, a `$`, a backtick, a newline. Emitting one anyway would produce a command that is correct
/// in one shell and something else entirely in the other — and "something else" here means the hook
/// fails, which under `bypassPermissions` runs the tool. Refusing at *spawn* time is the only place
/// this can be a loud failure rather than a silent one.
pub fn approval_hook_command(exe_path: &str) -> Result<String, String> {
    if exe_path.is_empty() {
        return Err("the approval hook needs the path of the daemon executable".to_string());
    }
    if let Some(bad) = exe_path
        .chars()
        .find(|c| matches!(c, '"' | '$' | '`' | '\n' | '\r'))
    {
        return Err(format!(
            "the daemon executable path contains {bad:?}, which cannot be quoted the same way in \
             cmd.exe and in POSIX sh; the approval hook would be built wrong in one of them, and a \
             hook that fails to run lets the tool call through"
        ));
    }
    Ok(format!("\"{exe_path}\" {APPROVE_HOOK_FLAG}"))
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct HookEntry {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub command: String,
    pub timeout: u64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct MatcherGroup {
    pub matcher: String,
    pub hooks: Vec<HookEntry>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct HookTable {
    #[serde(rename = "PreToolUse")]
    pub pre_tool_use: Vec<MatcherGroup>,
}

/// The `--settings` payload for one session.
///
/// Passed **inline**, not as a file (measured working in spike run `H`): a file would have to be
/// written, secured and cleaned up, and a daemon that died would leave it behind. Hook sources
/// merge additively, so a user's own `PreToolUse` hooks keep running alongside this one, and a
/// CADRE `deny` was measured to win over a concurrent user-level `allow` (run `N`).
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct ApprovalHookSettings {
    pub hooks: HookTable,
}

impl ApprovalHookSettings {
    /// The JSON that goes on the CLI's command line after `--settings`.
    #[must_use]
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).expect("a fixed struct of strings and numbers")
    }
}

/// Build the settings for one session.
///
/// # Errors
///
/// Propagates [`approval_hook_command`]'s refusal.
pub fn approval_hook_settings(
    exe_path: &str,
    matcher: Option<&str>,
    timeout_seconds: u64,
) -> Result<ApprovalHookSettings, String> {
    Ok(ApprovalHookSettings {
        hooks: HookTable {
            pre_tool_use: vec![MatcherGroup {
                matcher: matcher.unwrap_or(DEFAULT_APPROVAL_MATCHER).to_string(),
                hooks: vec![HookEntry {
                    kind: "command",
                    command: approval_hook_command(exe_path)?,
                    timeout: timeout_seconds,
                }],
            }],
        },
    })
}

// ---------------------------------------------------------------------------------------------
// The shim itself.
// ---------------------------------------------------------------------------------------------

/// What the shim read from its environment.
#[derive(Clone, Debug)]
pub struct ShimEnv {
    pub url: Option<String>,
    pub token: Option<String>,
    pub timeout_ms: Option<u64>,
}

impl ShimEnv {
    /// From the real process environment.
    #[must_use]
    pub fn from_process() -> Self {
        Self {
            url: std::env::var(APPROVAL_URL_ENV)
                .ok()
                .filter(|v| !v.is_empty()),
            token: std::env::var(APPROVAL_TOKEN_ENV)
                .ok()
                .filter(|v| !v.is_empty()),
            timeout_ms: std::env::var(APPROVAL_TIMEOUT_ENV)
                .ok()
                .and_then(|v| v.parse::<u64>().ok())
                .filter(|ms| *ms > 0),
        }
    }
}

/// What the shim will do: a process exit code and the bytes that go with it.
///
/// `code == 0` writes `text` to **stdout**; anything else writes it to **stderr**. That split is
/// the CLI's contract, not a convention: a decision is read from stdout, and the block message is
/// read from stderr and prepended to the tool result the model sees.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShimOutcome {
    pub code: i32,
    pub text: String,
}

/// The refusal, in the words a human and a model both read.
///
/// Every failure exits **2**. That is the whole contract: an exit-2 `PreToolUse` hook blocks the
/// call even under `bypassPermissions` (run `G`), and *anything else* — a panic, a non-zero code
/// that is not 2, no output — hands the decision back to the CLI and the tool runs.
#[must_use]
pub fn block(why: &str) -> ShimOutcome {
    ShimOutcome {
        code: 2,
        text: format!(
            "CADRE refused this tool call: the approval service could not be reached ({why}). \
             CADRE gates tool calls in this session for a remote reviewer, and a gate it cannot ask \
             is a gate that says no. Restore the CADRE daemon and try again."
        ),
    }
}

/// Ask the gate, and turn its answer into an exit code.
///
/// Pure with respect to everything except the socket, which is what makes the whole shim testable
/// against a real listener without a subprocess. The five decisions the TypeScript program's
/// comment records, and where each one lives here:
///
/// 1. **Every unforeseen failure lands on exit 2.** Node's default for an uncaught throw is exit 1,
///    and 1 is not 2: the CLI reads it as a hook that *failed* rather than one that *blocked*, and
///    falls through to its own permission logic. Here the function is total — there is no error
///    path that does not return a [`block`] — and [`run_approval_shim`] additionally converts a
///    panic into exit 2, so the property survives a bug rather than depending on there being none.
/// 2. **A decision that could not be written is still a failure.** See [`run_approval_shim`]: a
///    successful decision whose write failed becomes exit 2 rather than exit 0 with empty output,
///    which is the shape the CLI reads as "the hook had nothing to say" and falls through on.
/// 3. **Blocking I/O with explicit socket timeouts**, not an async runtime. The shim is a process
///    that does one round trip and exits; starting tokio to await one socket would be start-up cost
///    on the path whose latency a human is waiting through.
/// 4. **The reply is forwarded as received, not re-encoded.** Re-serializing a parsed value is a
///    second chance to fail on a path where failure is fail-open, and the bytes were already
///    validated.
/// 5. **A socket timeout as well as an outer deadline.** The outer guard covers a stdin that never
///    ends; the socket timeout covers a gate that accepted the connection and went quiet.
#[must_use]
pub fn ask_gate(env: &ShimEnv, payload: &str) -> ShimOutcome {
    let (Some(url), Some(token), Some(limit)) = (&env.url, &env.token, env.timeout_ms) else {
        return block("this session carries no approval endpoint");
    };
    if payload.len() > MAX_PAYLOAD_BYTES {
        return block("the hook payload is too large to forward");
    }
    let Some((authority, path)) = split_loopback_url(url) else {
        return block("the approval endpoint is not a loopback http URL");
    };

    let timeout = Duration::from_millis(limit);
    let mut stream = match TcpStream::connect(&authority) {
        Ok(s) => s,
        Err(e) => return block(&e.to_string()),
    };
    if stream.set_read_timeout(Some(timeout)).is_err()
        || stream.set_write_timeout(Some(timeout)).is_err()
    {
        return block("the approval connection could not be given a deadline");
    }

    let request = format!(
        "POST {path} HTTP/1.1\r\n\
         host: {authority}\r\n\
         content-type: application/json\r\n\
         content-length: {len}\r\n\
         {header}: {token}\r\n\
         connection: close\r\n\
         \r\n",
        len = payload.len(),
        header = super::approval_gate::APPROVAL_TOKEN_HEADER,
    );
    if let Err(e) = stream
        .write_all(request.as_bytes())
        .and_then(|()| stream.write_all(payload.as_bytes()))
    {
        return block(&e.to_string());
    }
    if let Err(e) = stream.flush() {
        return block(&e.to_string());
    }

    let mut raw = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&buf[..n]);
                if raw.len() > MAX_REPLY_BYTES {
                    return block("the reply is implausibly large");
                }
            }
            Err(e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                return block("the approval service went quiet");
            }
            Err(e) => return block(&format!("the reply could not be read: {e}")),
        }
    }

    let Some((status, body)) = split_http_response(&raw) else {
        return block("the approval service did not answer with HTTP");
    };
    if status != 200 {
        return block(&format!("the approval service answered {status}"));
    }
    let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(body) else {
        return block("the reply was not JSON");
    };
    let decided = &parsed["hookSpecificOutput"];
    let event_ok = decided["hookEventName"] == serde_json::json!("PreToolUse");
    let decision = decided["permissionDecision"].as_str().unwrap_or("");
    if !event_ok || !matches!(decision, "allow" | "deny") {
        return block("the reply carried no decision");
    }
    // Forwarded as received. The bytes were validated above; re-encoding them would be a second
    // chance to fail on a fail-open path.
    ShimOutcome {
        code: 0,
        text: String::from_utf8_lossy(body).into_owned(),
    }
}

/// `http://127.0.0.1:PORT/path` -> `("127.0.0.1:PORT", "/path")`.
///
/// Deliberately narrow: **only** `http://` on a literal loopback address is accepted. The gate
/// binds `127.0.0.1` and this shim's whole purpose is to reach it, so a hostname (which would need
/// resolution, and could be pointed anywhere) or a scheme this parser does not implement is a
/// configuration error and therefore a refusal — which is fail-*closed*.
fn split_loopback_url(url: &str) -> Option<(String, String)> {
    let rest = url.strip_prefix("http://")?;
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let host = authority.split(':').next()?;
    if host != "127.0.0.1" && host != "localhost" {
        return None;
    }
    Some((authority.to_string(), path.to_string()))
}

/// Status code and body of an HTTP/1.x response. `None` when it is not one.
fn split_http_response(raw: &[u8]) -> Option<(u16, &[u8])> {
    let head_end = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&raw[..head_end]).ok()?;
    let status_line = head.lines().next()?;
    let code = status_line.split_whitespace().nth(1)?.parse::<u16>().ok()?;
    Some((code, &raw[head_end + 4..]))
}

/// The process entry point: read the hook payload from stdin, ask, answer, exit.
///
/// Called from the daemon's `main` when `argv` carries [`APPROVE_HOOK_FLAG`], before any runtime is
/// started. Never returns.
///
/// # Panics
///
/// It does not: a panic anywhere inside is caught and converted to exit 2, because the alternative
/// is Rust's default abort/unwind exit code — which is not 2, which the CLI reads as a hook that
/// failed, which is fail-open.
pub fn run_approval_shim() -> ! {
    let env = ShimEnv::from_process();

    // The outer guard. Covers the case the socket timeouts cannot: a stdin that never ends, or a
    // process wedged before it reaches the socket at all. A watchdog thread rather than a timer,
    // because the main thread is inside a blocking read and has nowhere to poll from.
    if let Some(limit) = env.timeout_ms {
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(limit));
            let outcome = block(&format!("no answer within {limit}ms"));
            let _ = std::io::stderr().write_all(outcome.text.as_bytes());
            let _ = std::io::stderr().flush();
            std::process::exit(2);
        });
    }

    let outcome = std::panic::catch_unwind(|| {
        let mut payload = String::new();
        match std::io::stdin().read_to_string(&mut payload) {
            Ok(_) => ask_gate(&env, &payload),
            Err(e) => block(&format!("the hook payload could not be read: {e}")),
        }
    })
    .unwrap_or_else(|_| block("the approval shim failed"));

    // A decision that reached nobody is not a decision: an allow or a deny that hit a closed stdout
    // would otherwise be exit 0 with empty output, which the CLI reads as "the hook had nothing to
    // say" and falls through on. So a failed write downgrades the outcome to a refusal.
    let wrote = if outcome.code == 0 {
        let mut out = std::io::stdout();
        out.write_all(outcome.text.as_bytes())
            .and_then(|()| out.flush())
            .is_ok()
    } else {
        let mut err = std::io::stderr();
        err.write_all(outcome.text.as_bytes())
            .and_then(|()| err.flush())
            .is_ok()
    };
    std::process::exit(if wrote { outcome.code } else { 2 });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_hook_command_is_one_quoted_path_and_one_flag() {
        let command = approval_hook_command(r"C:\Program Files\cadre\cadred.exe").unwrap();
        assert_eq!(
            command,
            r#""C:\Program Files\cadre\cadred.exe" --approve-hook"#
        );
        // The measured reason the TypeScript gzipped its program: this whole string is prepended
        // to the tool result the model reads whenever the hook exits 2. 1,504 characters was the
        // compressed best case there.
        assert!(
            command.len() < 200,
            "the model-visible preamble must stay short: {} chars",
            command.len()
        );
    }

    #[test]
    fn a_path_that_cannot_be_quoted_for_both_shells_is_refused_rather_than_emitted() {
        // A command correct in one shell and not the other is a hook that fails, and a hook that
        // fails runs the tool. Refusing at build time is the only loud version of this.
        for bad in [
            r#"C:\a"b\cadred.exe"#,
            "/usr/bin/$(evil)/cadred",
            "/usr/bin/`x`/cadred",
        ] {
            assert!(approval_hook_command(bad).is_err(), "{bad} must be refused");
        }
        assert!(approval_hook_command("").is_err());
    }

    #[test]
    fn the_settings_payload_is_the_shape_the_cli_reads() {
        let settings = approval_hook_settings("/usr/bin/cadred", None, DEFAULT_HOOK_TIMEOUT_S)
            .unwrap()
            .to_json();
        let parsed: serde_json::Value = serde_json::from_str(&settings).unwrap();
        let group = &parsed["hooks"]["PreToolUse"][0];
        assert_eq!(
            group["matcher"],
            serde_json::json!(DEFAULT_APPROVAL_MATCHER)
        );
        // `command`, not `http`: the http hook type was measured working and is still wrong,
        // because only a command hook's exit 2 is fail-closed (run `G` vs runs `D`/`P2`/`C`).
        assert_eq!(group["hooks"][0]["type"], serde_json::json!("command"));
        assert_eq!(group["hooks"][0]["timeout"], serde_json::json!(900));
    }

    #[test]
    fn a_custom_matcher_replaces_the_default() {
        let settings = approval_hook_settings("/usr/bin/cadred", Some(".*"), 900).unwrap();
        assert_eq!(settings.hooks.pre_tool_use[0].matcher, ".*");
    }

    #[test]
    fn the_default_matcher_covers_what_writes_executes_or_reaches_the_network() {
        // Asserted by name because the list is a promise about the threat model, and a silent
        // removal is indistinguishable from a tool that stopped being gated.
        for tool in ["Bash", "Edit", "Write", "WebFetch", "WebSearch", "mcp__"] {
            assert!(
                DEFAULT_APPROVAL_MATCHER.contains(tool),
                "{tool} must stay gated"
            );
        }
        // …and does not gate the read-only ones, which would put a remote round trip in front of
        // every `Read`.
        for tool in ["Read", "Glob", "Grep"] {
            assert!(
                !DEFAULT_APPROVAL_MATCHER.contains(tool),
                "{tool} must not be gated"
            );
        }
    }

    #[test]
    fn the_deadlines_are_ordered_with_a_margin_larger_than_a_process_start() {
        // A `const` block, so an edit that mis-orders them fails to *compile* rather than
        // failing a test somebody might not run. The ordering is the one configuration
        // mistake that fails open, so it earns the stronger fence.
        const {
            assert!(
                DEFAULT_SHIM_DEADLINE_MS - DEFAULT_APPROVAL_DEADLINE_MS >= MIN_DEADLINE_MARGIN_MS
            );
            assert!(
                DEFAULT_HOOK_TIMEOUT_S * 1000 - DEFAULT_SHIM_DEADLINE_MS >= MIN_DEADLINE_MARGIN_MS
            );
        }
    }

    #[test]
    fn an_unconfigured_shim_blocks_rather_than_falling_through() {
        // The single most important fail-closed path: a hook that runs with no endpoint must
        // refuse, not succeed silently. Each of the three variables is removed in turn, because a
        // check that only tested "all three missing" would pass with two of them wired up.
        let full = ShimEnv {
            url: Some("http://127.0.0.1:1/pty-approval".into()),
            token: Some("t".into()),
            timeout_ms: Some(1_000),
        };
        for env in [
            ShimEnv {
                url: None,
                ..full.clone()
            },
            ShimEnv {
                token: None,
                ..full.clone()
            },
            ShimEnv {
                timeout_ms: None,
                ..full.clone()
            },
        ] {
            let outcome = ask_gate(&env, "{}");
            assert_eq!(outcome.code, 2);
            assert!(
                outcome.text.contains("no approval endpoint"),
                "{}",
                outcome.text
            );
        }
    }

    #[test]
    fn a_non_loopback_endpoint_is_refused() {
        // Fail-closed on a misconfiguration: the gate binds 127.0.0.1, so anything else is either
        // a mistake or something pointing the hook at a host we did not start.
        assert!(split_loopback_url("http://example.com:80/pty-approval").is_none());
        assert!(split_loopback_url("https://127.0.0.1:1/pty-approval").is_none());
        assert_eq!(
            split_loopback_url("http://127.0.0.1:5555/pty-approval"),
            Some(("127.0.0.1:5555".into(), "/pty-approval".into()))
        );
    }

    #[test]
    fn an_unreachable_gate_blocks() {
        // Port 1 on loopback: nothing listens, and the connect fails immediately. This is the
        // "daemon is dead" case, which under a fail-open hook would run every tool call.
        let env = ShimEnv {
            url: Some("http://127.0.0.1:1/pty-approval".into()),
            token: Some("t".into()),
            timeout_ms: Some(2_000),
        };
        let outcome = ask_gate(&env, "{}");
        assert_eq!(outcome.code, 2, "{}", outcome.text);
        assert!(outcome.text.starts_with("CADRE refused this tool call"));
    }

    #[test]
    fn an_oversized_payload_is_refused_before_a_socket_is_opened() {
        let env = ShimEnv {
            url: Some("http://127.0.0.1:1/pty-approval".into()),
            token: Some("t".into()),
            timeout_ms: Some(1_000),
        };
        let outcome = ask_gate(&env, &"x".repeat(MAX_PAYLOAD_BYTES + 1));
        assert_eq!(outcome.code, 2);
        assert!(outcome.text.contains("too large"), "{}", outcome.text);
    }

    #[test]
    fn an_http_response_is_split_into_a_status_and_a_body() {
        let raw = b"HTTP/1.1 403 Forbidden\r\ncontent-length: 2\r\n\r\n{}";
        assert_eq!(split_http_response(raw), Some((403, &b"{}"[..])));
        assert_eq!(split_http_response(b"garbage"), None);
    }
}
