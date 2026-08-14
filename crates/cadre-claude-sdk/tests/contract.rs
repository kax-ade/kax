//! Guards the *claims* the crate makes about the wire format, as opposed to the parsing of it.
//!
//! [`cadre_claude_sdk::CONTRACT`] is a list of frames tagged `Recorded` or `Inferred`. Left
//! unchecked it would rot the way every hand-maintained table does: someone adds a frame, marks it
//! `Recorded` because they are confident, and the distinction that made the table worth writing
//! quietly stops meaning anything. These tests make the tag falsifiable.

use std::collections::BTreeSet;
use std::path::Path;

use cadre_claude_sdk::{ClaudeOptions, Direction, Provenance, CONTRACT, RECORDED_AGAINST};
use serde_json::Value;

/// Every distinct `type` (and `type/subtype`) present in the recorded corpus, **per direction**.
///
/// Direction is not decoration here. `control_response/error` occurs in both directions and means
/// two different things: inbound it is the CLI telling us a control request failed, which is
/// recorded and is what `set_model`'s error path reads; outbound it is our answer to a control
/// request we cannot serve, which no real binary here was ever made to produce. A direction-blind
/// check conflates the two and reports the outbound frame as verified when it is not — which is
/// exactly the failure this file exists to prevent, so it was worth the extra bookkeeping.
fn recorded_frame_names(direction: Direction) -> BTreeSet<String> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/recorded");
    let wanted_prefix = match direction {
        Direction::ToCli => ">> ",
        Direction::FromCli => "<< ",
    };
    let mut names = BTreeSet::new();
    for entry in std::fs::read_dir(&dir).expect("recorded fixtures dir") {
        let path = entry.expect("dir entry").path();
        if path.extension().is_none_or(|e| e != "jsonl") {
            continue;
        }
        for raw in std::fs::read_to_string(&path).expect("read fixture").lines() {
            if raw.trim().is_empty() || !raw.starts_with(wanted_prefix) {
                continue;
            }
            let value: Value = serde_json::from_str(&raw[3..]).expect("fixture line is JSON");
            let Some(kind) = value.get("type").and_then(Value::as_str) else { continue };
            names.insert(kind.to_string());
            // Control frames are identified by their inner subtype; conversation frames by their
            // own. Both forms are inserted so the contract can name either.
            if let Some(subtype) = value
                .get("request")
                .and_then(|r| r.get("subtype"))
                .or_else(|| value.get("response").and_then(|r| r.get("subtype")))
                .or_else(|| value.get("subtype"))
                .and_then(Value::as_str)
            {
                names.insert(format!("{kind}/{subtype}"));
            }
        }
    }
    names
}

/// `a/b|c|d` -> `["a/b", "a/c", "a/d"]`; a name with no `|` is returned unchanged.
fn expand_alternatives(name: &str) -> Vec<String> {
    let Some((prefix, first)) = name.split_once('/') else {
        return name.split('|').map(str::to_string).collect();
    };
    first.split('|').map(|subtype| format!("{prefix}/{subtype}")).collect()
}

#[test]
fn alternatives_expand_with_their_shared_prefix() {
    assert_eq!(
        expand_alternatives("control_request/a|b|c"),
        vec!["control_request/a", "control_request/b", "control_request/c"]
    );
    assert_eq!(expand_alternatives("keep_alive"), vec!["keep_alive"]);
}

/// A frame may not be tagged [`Provenance::Recorded`] unless the corpus contains it.
///
/// The one exception is a wildcard entry (`system/*`), which exists because the `system` subtype
/// space is open-ended and enumerating it would be a lie of a different kind.
#[test]
fn every_recorded_claim_has_a_recording_behind_it() {
    let mut missing = Vec::new();
    let mut all_observed = BTreeSet::new();
    for spec in CONTRACT {
        if spec.provenance != Provenance::Recorded {
            continue;
        }
        let observed = recorded_frame_names(spec.direction);
        all_observed.extend(observed.iter().cloned());
        let name = spec.name;
        let matched = if let Some(prefix) = name.strip_suffix("/*") {
            // `starts_with(prefix)` alone was wrong: the corpus also contains the bare type name
            // `system`, which starts with `system`, so `system/*` passed without a single subtype
            // ever having been recorded. The trailing slash is what makes the wildcard mean
            // "some subtype of this", which is what the entry claims.
            let with_slash = format!("{prefix}/");
            observed.iter().any(|o| o.starts_with(&with_slash))
        } else {
            observed.contains(name)
        };
        if !matched {
            missing.push((name, spec.direction));
        }
    }
    assert!(
        missing.is_empty(),
        "CONTRACT claims these frames are recorded from a real binary, but no fixture contains \
         them in that direction: {missing:?}\nobserved in the corpus: {all_observed:?}"
    );
}

/// An `Inferred` claim must NOT be sitting in the recorded corpus — if it is, it has been measured
/// and the tag is understating what we know.
///
/// The direction of this check is deliberate. An overstated claim is dangerous, so
/// [`every_recorded_claim_has_a_recording_behind_it`] fails hard. An understated one is merely
/// stale, so this fails too — but the fix is to promote the tag, not to delete a fixture.
#[test]
fn no_inferred_claim_is_actually_recorded() {
    let mut promotable = Vec::new();
    for spec in CONTRACT {
        if spec.provenance != Provenance::Inferred {
            continue;
        }
        let observed = recorded_frame_names(spec.direction);
        // Multi-subtype entries are pipe-joined and share one `type/` prefix, so only the first
        // alternative carries it: `control_request/hook_callback|mcp_message|…`. Splitting naively
        // produced the bare string `mcp_message`, which matches nothing in the corpus — so a
        // recording of `control_request/mcp_message` would have been silently tolerated by a test
        // whose whole purpose is to notice exactly that. Carry the prefix forward.
        for alternative in expand_alternatives(spec.name) {
            if observed.contains(&alternative) {
                promotable.push((alternative, spec.direction));
            }
        }
    }
    assert!(
        promotable.is_empty(),
        "these frames are tagged Inferred but appear in the recorded corpus — promote them to \
         Provenance::Recorded: {promotable:?}"
    );
}

/// Both directions are documented. A contract that only described what we read would leave the
/// argv and the outbound frames — the half that fails *silently* — undocumented.
#[test]
fn the_contract_covers_both_directions() {
    assert!(CONTRACT.iter().any(|s| s.direction == Direction::ToCli));
    assert!(CONTRACT.iter().any(|s| s.direction == Direction::FromCli));
    for spec in CONTRACT {
        assert!(!spec.note.trim().is_empty(), "{} has no note", spec.name);
    }
    assert!(
        RECORDED_AGAINST.contains("2.1.218"),
        "RECORDED_AGAINST must name the build the recordings came from; a stale value here makes \
         an old measurement look current"
    );
}

/// The argv is part of the contract, and the part most likely to fail silently: an unknown flag
/// makes the CLI exit before writing a single stdout line, which is indistinguishable from a hung
/// model.
///
/// Asserted against the literal list the vendor SDK builds
/// (`sdk.mjs`, `ProcessTransport.initialize`), in the vendor's order.
#[test]
fn the_base_argv_matches_the_vendor_sdk() {
    let args = ClaudeOptions::new("/nonexistent/claude")
        .gate_tools(false)
        .load_ambient_settings()
        .build_args();
    assert_eq!(
        args,
        vec!["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"],
        "the base argv drifted from the vendor SDK's"
    );
    assert!(
        !args.iter().any(|a| a == "--print" || a == "-p"),
        "`--print` must stay absent: `claude --help` claims stream-json needs it, but the vendor \
         SDK does not pass it and a real session was recorded working without it"
    );
}

/// Gating tool use adds exactly `--permission-prompt-tool stdio` — the sentinel that means "ask
/// the process on the other end of this pipe", and the flag without which no `can_use_tool` frame
/// is ever sent.
#[test]
fn gating_tools_adds_the_stdio_permission_prompt_tool() {
    let gated = ClaudeOptions::new("/nonexistent/claude").build_args();
    let position = gated.iter().position(|a| a == "--permission-prompt-tool").expect("flag present");
    assert_eq!(gated[position + 1], "stdio");

    let ungated = ClaudeOptions::new("/nonexistent/claude").gate_tools(false).build_args();
    assert!(!ungated.iter().any(|a| a == "--permission-prompt-tool"));
}

/// The empty setting-source list has to be expressible, because it is the only way to keep a
/// machine's `~/.claude/settings.json` out of a session — and this machine's carries
/// `"defaultMode": "bypassPermissions"`, under which the CLI approved a `Write` itself and never
/// sent `can_use_tool` at all.
///
/// It must be `--setting-sources=` as one argv entry: as two entries with an empty second, the
/// CLI's argument parser reads the *next* flag as the value.
#[test]
fn the_empty_setting_source_list_is_one_argv_entry() {
    let args = ClaudeOptions::new("/nonexistent/claude").setting_sources(vec![]).build_args();
    assert!(args.iter().any(|a| a == "--setting-sources="), "got {args:?}");
    assert!(!args.iter().any(|a| a == "--setting-sources"), "must not be split in two: {args:?}");

    let with = ClaudeOptions::new("/nonexistent/claude")
        .setting_sources(vec!["user".into(), "project".into()])
        .build_args();
    assert!(with.iter().any(|a| a == "--setting-sources=user,project"), "got {with:?}");
}

/// The **default** keeps the machine's settings out of the session, rather than leaving that to a
/// caller who remembers to ask.
///
/// Finding 1. `gate_tools` defaulted to `true` and `setting_sources` to "load everything", which is
/// the vendor SDK's default and the wrong one here: this machine's `~/.claude/settings.json` carries
/// `"permissions": {"defaultMode": "bypassPermissions"}`, and with it loaded the CLI approves tools
/// itself and never sends `can_use_tool` at all. A caller who did nothing wrong — who took the
/// documented defaults, which say approvals are intercepted — got an ungated session and no
/// indication of it. `permissions.allow` entries in the same file do the same thing more quietly, by
/// pre-approving individual tools.
#[test]
fn the_default_options_keep_machine_settings_out_of_the_session() {
    let args = ClaudeOptions::new("/nonexistent/claude").build_args();
    assert!(
        args.iter().any(|a| a == "--setting-sources="),
        "the default must not let a settings file switch the approval gate off: {args:?}"
    );
}

/// Ambient settings remain reachable — they just have to be **asked for**.
///
/// The cost of the safe default is real and is why the opt-in exists: with no sources loaded the
/// session gets no `CLAUDE.md`, no project hooks, no settings-declared MCP servers. A caller that
/// wants a session which behaves like the user's own `claude` says so, and in saying so accepts that
/// the machine's settings can now disable the gate.
#[test]
fn ambient_settings_are_available_but_have_to_be_asked_for() {
    let args = ClaudeOptions::new("/nonexistent/claude").load_ambient_settings().build_args();
    assert!(
        !args.iter().any(|a| a.starts_with("--setting-sources")),
        "opting in must omit the flag entirely, which is what makes the CLI load its usual \
         sources: {args:?}"
    );
}

/// Caller-supplied arguments go last, so a caller can always override something the crate built.
/// `claude` takes the last occurrence of a repeated flag, which is what makes "last" mean
/// "wins".
#[test]
fn extra_args_come_last_so_a_caller_can_override() {
    let args = ClaudeOptions::new("/nonexistent/claude")
        .model("claude-opus-5")
        .extra_arg("--model")
        .extra_arg("claude-haiku-4-5")
        .build_args();
    let positions: Vec<usize> =
        args.iter().enumerate().filter(|(_, a)| *a == "--model").map(|(i, _)| i).collect();
    assert_eq!(positions.len(), 2, "both models present: {args:?}");
    assert_eq!(args[positions[1] + 1], "claude-haiku-4-5", "the caller's copy must be last");
}
