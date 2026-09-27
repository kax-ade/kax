//! Guards the *claims* the crate makes about the wire format, as opposed to the parsing of it.
//!
//! [`cadre_claude_sdk::CONTRACT`] is a list of frames tagged `Recorded` or `Inferred`. Left
//! unchecked it would rot the way every hand-maintained table does: someone adds a frame, marks it
//! `Recorded` because they are confident, and the distinction that made the table worth writing
//! quietly stops meaning anything. These tests make the tag falsifiable.

use std::collections::BTreeSet;
use std::path::Path;

use cadre_claude_sdk::{
    ClaudeOptions, Direction, Provenance, CAPABILITIES, CAPABILITIES_MEASURED_AGAINST, CONTRACT,
    RECORDED_AGAINST,
};
use serde_json::Value;

mod common;
use common::{version_in, version_tuple};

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
        for raw in std::fs::read_to_string(&path)
            .expect("read fixture")
            .lines()
        {
            if raw.trim().is_empty() || !raw.starts_with(wanted_prefix) {
                continue;
            }
            let value: Value = serde_json::from_str(&raw[3..]).expect("fixture line is JSON");
            let Some(kind) = value.get("type").and_then(Value::as_str) else {
                continue;
            };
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
    first
        .split('|')
        .map(|subtype| format!("{prefix}/{subtype}"))
        .collect()
}

#[test]
fn alternatives_expand_with_their_shared_prefix() {
    assert_eq!(
        expand_alternatives("control_request/a|b|c"),
        vec![
            "control_request/a",
            "control_request/b",
            "control_request/c"
        ]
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

/* ------------------------------------------------------------------ *
 * The capability record (#255)
 * ------------------------------------------------------------------ */

/// Every capability name any `system/init` frame in the recorded corpus advertises.
fn recorded_capabilities() -> BTreeSet<String> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/recorded");
    let mut names = BTreeSet::new();
    for entry in std::fs::read_dir(&dir).expect("recorded fixtures dir") {
        let path = entry.expect("dir entry").path();
        if path.extension().is_none_or(|e| e != "jsonl") {
            continue;
        }
        for raw in std::fs::read_to_string(&path)
            .expect("read fixture")
            .lines()
        {
            // Inbound only: `capabilities` is something the CLI states about itself.
            if raw.trim().is_empty() || !raw.starts_with("<< ") {
                continue;
            }
            let value: Value = serde_json::from_str(&raw[3..]).expect("fixture line is JSON");
            if value.get("type").and_then(Value::as_str) != Some("system") {
                continue;
            }
            let Some(advertised) = value.get("capabilities").and_then(Value::as_array) else {
                continue;
            };
            names.extend(
                advertised
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string),
            );
        }
    }
    names
}

/// Sanity: the corpus advertises *something*, so the two checks below are not both vacuous.
///
/// Worth its own assertion because both of them are set comparisons, and a helper that silently
/// returned nothing — a renamed field, a moved fixture directory — would make both pass while
/// checking no capability at all. That is precisely the failure mode #255 was: a green suite
/// standing in for a measurement nobody made.
#[test]
fn the_recorded_corpus_advertises_capabilities_at_all() {
    let observed = recorded_capabilities();
    assert!(
        !observed.is_empty(),
        "no `system` frame in the recorded corpus carries a `capabilities` array, so the checks \
         that compare the record against it verify nothing"
    );
}

/// Nothing the corpus advertises may be absent from the record.
///
/// This is the fence against the exact hole #255 fell through: `system/init` was recorded, its
/// `capabilities` field was recorded, and the field's *contents* were pinned by nothing at all —
/// so a name the crate had never heard of could sit in five fixtures unremarked.
#[test]
fn every_capability_in_the_recorded_corpus_is_recorded() {
    let recorded: BTreeSet<&str> = CAPABILITIES.iter().map(|c| c.name).collect();
    let unrecorded: Vec<String> = recorded_capabilities()
        .into_iter()
        .filter(|name| !recorded.contains(name.as_str()))
        .collect();
    assert!(
        unrecorded.is_empty(),
        "the recorded fixtures advertise capabilities `wire::CAPABILITIES` does not list: \
         {unrecorded:?}. Add each one with what it gates and whether CADRE relies on it — an \
         unlisted capability is one nothing notices the vendor withdrawing."
    );
}

/// The other direction, restricted to what the corpus can actually speak to: an entry first seen on
/// a build **no newer than** the one the fixtures came from must be in those fixtures.
///
/// Restricted deliberately, and the restriction is the interesting half. A flat "every entry must
/// appear in the corpus" would be wrong: `interrupt_cancel_queued_v1` was first advertised on
/// 2.1.233 and the corpus is frozen at 2.1.218, so a correct record would fail such a check and
/// the only ways to make it pass are to delete a true entry or to re-record five files for a field
/// that is not what they were recorded for. Keying on `observed_on` excuses exactly the entries the
/// corpus predates, and no others.
///
/// Compared **numerically**, and the two obvious shortcuts are both wrong.
/// `RECORDED_AGAINST.contains(observed_on)` would ask whether the two version strings *spell* the
/// same thing: it misses an entry first seen on 2.1.217, which a 2.1.218 corpus is perfectly able to
/// speak to, and it falsely matches 2.1.21 inside "claude 2.1.218 (Claude Code)". And "skip the
/// comparison if either side will not parse" would make the whole test vacuous the moment a version
/// string was reworded, so both parses are asserted instead.
#[test]
fn a_capability_first_seen_by_the_recorded_build_appears_in_the_corpus() {
    let recorded_build = version_in(RECORDED_AGAINST).unwrap_or_else(|| {
        panic!("RECORDED_AGAINST must contain a bare x.y.z version; got {RECORDED_AGAINST:?}")
    });
    let observed = recorded_capabilities();
    let mut examined = 0usize;
    let mut missing = Vec::new();
    for spec in CAPABILITIES {
        let first_seen = version_tuple(spec.observed_on).unwrap_or_else(|| {
            panic!(
                "{}'s observed_on must be a bare x.y.z; got {:?}",
                spec.name, spec.observed_on
            )
        });
        if first_seen > recorded_build {
            continue;
        }
        examined += 1;
        if !observed.contains(spec.name) {
            missing.push(spec.name);
        }
    }
    assert!(
        missing.is_empty(),
        "these capabilities claim to have been observed on a build no newer than \
         {RECORDED_AGAINST}, which is the build the fixtures came from, yet no fixture advertises \
         them: {missing:?}. Either the `observed_on` is wrong or the claim is."
    );
    // Without this the test is one `observed_on` bump away from silently examining nothing, which is
    // the same failure as #255 in miniature: a green check that stopped checking.
    assert!(
        examined > 0,
        "no capability claims to have been observed on {RECORDED_AGAINST} or earlier, so this test \
         compared nothing at all. The corpus advertises {observed:?}, and every entry in the record \
         now claims to postdate it — which cannot be true of a capability the fixtures show."
    );
}

/// The record is dated, says what each capability gates, and keeps its date separate from the
/// corpus's.
///
/// The last clause is not pedantry. #255's fourth acceptance item asked for `wire.rs`'s
/// "measurement" to be bumped to the current version, and doing that to [`RECORDED_AGAINST`] would
/// have made five frozen 2.1.218 files claim to be a measurement of 2.1.234 — losing the very
/// property that made the drift diagnosable. Two constants, two dates, and this test is what stops
/// them being collapsed back into one.
#[test]
fn the_capability_record_is_dated_and_says_what_each_capability_gates() {
    assert!(
        !CAPABILITIES.is_empty(),
        "the capability record is empty; a `system/init` that advertises capabilities means \
         something here should name them"
    );
    assert!(
        CAPABILITIES_MEASURED_AGAINST.contains("claude")
            && CAPABILITIES_MEASURED_AGAINST.contains('.'),
        "CAPABILITIES_MEASURED_AGAINST must name the build the list was measured against, not \
         {CAPABILITIES_MEASURED_AGAINST:?}"
    );
    assert_ne!(
        CAPABILITIES_MEASURED_AGAINST, RECORDED_AGAINST,
        "the capability measurement and the fixture corpus have been collapsed onto one version \
         string. They are separate claims: bumping the corpus's version without re-recording is \
         how frozen fixtures come to look like a fresh measurement."
    );
    let mut seen = BTreeSet::new();
    for spec in CAPABILITIES {
        assert!(
            !spec.name.trim().is_empty(),
            "a capability entry has no name"
        );
        assert!(seen.insert(spec.name), "{} is listed twice", spec.name);
        assert!(
            spec.note.len() > 40,
            "{} needs a note saying what it gates and whether CADRE relies on it; got {:?}",
            spec.name,
            spec.note
        );
        // A bare `x.y.z`, because `tests/live.rs` compares it numerically against the
        // `claude_code_version` the CLI states. A prose version ("2.1.x-ish") would make that
        // comparator return `None`, which it treats as "require everything" — safe, but it would
        // quietly retire the older-build allowance this field exists to provide.
        let parts: Vec<&str> = spec.observed_on.split('.').collect();
        assert!(
            parts.len() == 3
                && parts
                    .iter()
                    .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())),
            "{}'s observed_on must be a bare x.y.z so the live check can compare it numerically; \
             got {:?}",
            spec.name,
            spec.observed_on
        );
    }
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
        vec![
            "--output-format",
            "stream-json",
            "--verbose",
            "--input-format",
            "stream-json"
        ],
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
    let position = gated
        .iter()
        .position(|a| a == "--permission-prompt-tool")
        .expect("flag present");
    assert_eq!(gated[position + 1], "stdio");

    let ungated = ClaudeOptions::new("/nonexistent/claude")
        .gate_tools(false)
        .build_args();
    assert!(!ungated.iter().any(|a| a == "--permission-prompt-tool"));
}

/// Withheld tools go out as one `--disallowedTools` followed by one argv entry each, because the
/// flag is declared variadic (`--disallowedTools, --disallowed-tools <tools...>`).
///
/// Two entries rather than a comma-joined one, and that is the part worth pinning: a comma-joined
/// value would be read as a *single tool named* `CronCreate,ScheduleWakeup`, which matches nothing.
/// Nothing would error — the CLI would simply withhold no tool and the model would keep its
/// scheduler, which is the silent version of the failure this flag exists to prevent.
#[test]
fn withheld_tools_go_out_as_one_variadic_flag() {
    let args = ClaudeOptions::new("/nonexistent/claude")
        .disallowed_tools(["CronCreate", "ScheduleWakeup"])
        .build_args();
    let at = args
        .iter()
        .position(|a| a == "--disallowedTools")
        .expect("flag present");
    assert_eq!(
        &args[at + 1..at + 3],
        ["CronCreate", "ScheduleWakeup"],
        "got {args:?}"
    );
    assert!(
        !args.iter().any(|a| a.contains(',')),
        "must not be comma-joined: the CLI would read one tool with a comma in its name: {args:?}"
    );
}

/// The flag is **absent** when nothing is withheld, rather than present and empty.
///
/// `--disallowedTools` with no values is a variadic flag whose value list would swallow the next
/// flag, so an empty list must omit it entirely — the same trap `--setting-sources` has, reached
/// from the opposite direction.
#[test]
fn no_withheld_tools_means_no_flag_at_all() {
    let args = ClaudeOptions::new("/nonexistent/claude").build_args();
    assert!(
        !args.iter().any(|a| a.starts_with("--disallowedTools")),
        "got {args:?}"
    );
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
    let args = ClaudeOptions::new("/nonexistent/claude")
        .setting_sources(vec![])
        .build_args();
    assert!(
        args.iter().any(|a| a == "--setting-sources="),
        "got {args:?}"
    );
    assert!(
        !args.iter().any(|a| a == "--setting-sources"),
        "must not be split in two: {args:?}"
    );

    let with = ClaudeOptions::new("/nonexistent/claude")
        .setting_sources(vec!["user".into(), "project".into()])
        .build_args();
    assert!(
        with.iter().any(|a| a == "--setting-sources=user,project"),
        "got {with:?}"
    );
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
    let args = ClaudeOptions::new("/nonexistent/claude")
        .load_ambient_settings()
        .build_args();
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
    let positions: Vec<usize> = args
        .iter()
        .enumerate()
        .filter(|(_, a)| *a == "--model")
        .map(|(i, _)| i)
        .collect();
    assert_eq!(positions.len(), 2, "both models present: {args:?}");
    assert_eq!(
        args[positions[1] + 1],
        "claude-haiku-4-5",
        "the caller's copy must be last"
    );
}

/// **Resuming is what makes a stopped conversation continuable, and this crate could not do it.**
///
/// The daemon awakens a `dead` conversation by starting the vendor CLI again against the same
/// transcript (`cadre_daemon::ops::SessionManager::awaken`, which inserts a `resume` arg). Without
/// a flag for it here, that resume started a *fresh* `claude` that had never heard of the
/// conversation — the same id in CADRE, none of the history in the agent — and nothing said so.
/// The PTY adapter has always spelled it (`claude_pty_argv`); the SDK path is the one that ships.
#[test]
fn resuming_names_the_conversation_on_the_command_line() {
    let args = ClaudeOptions::new("/nonexistent/claude")
        .resume("abc-123")
        .build_args();
    let at = args
        .iter()
        .position(|a| a == "--resume")
        .expect("--resume present: {args:?}");
    assert_eq!(args[at + 1], "abc-123");
    // A resume is not a fork unless it is asked to be: §3.3 makes an awakening continue the same
    // conversation, and a stray `--fork-session` would branch the transcript instead.
    assert!(!args.iter().any(|a| a == "--fork-session"), "{args:?}");
}

/// Forking is the one resume that branches on purpose, and it has to be expressible separately —
/// `session.fork` restores an archive and then resumes it *as a new conversation*.
#[test]
fn forking_is_a_resume_that_says_so() {
    let args = ClaudeOptions::new("/nonexistent/claude")
        .resume("abc-123")
        .fork_session(true)
        .build_args();
    assert!(
        args.windows(2).any(|w| w == ["--resume", "abc-123"]),
        "{args:?}"
    );
    assert!(args.iter().any(|a| a == "--fork-session"), "{args:?}");
}

/// Pinning the id is the other half: the daemon mints the session id itself and derives the
/// transcript path from it (§3.1), so a CLI that picked its own would leave the daemon tailing a
/// file nobody writes — and would make the id CADRE later tries to `--resume` one `claude` has
/// never heard of.
///
/// **`--resume` wins when both are present**, exactly as `claude_pty_argv` decides it: a rebind
/// carries the original spawn's `sessionId` *and* the daemon's `resume`, and `--session-id` for a
/// conversation that already exists is what makes the CLI refuse rather than continue.
#[test]
fn a_pinned_session_id_reaches_the_command_line_and_yields_to_a_resume() {
    let pinned = ClaudeOptions::new("/nonexistent/claude")
        .session_id("11111111-2222-3333-4444-555555555555")
        .build_args();
    assert!(
        pinned
            .windows(2)
            .any(|w| w == ["--session-id", "11111111-2222-3333-4444-555555555555"]),
        "{pinned:?}"
    );

    let both = ClaudeOptions::new("/nonexistent/claude")
        .session_id("11111111-2222-3333-4444-555555555555")
        .resume("abc-123")
        .build_args();
    assert!(
        both.windows(2).any(|w| w == ["--resume", "abc-123"]),
        "{both:?}"
    );
    assert!(
        !both.iter().any(|a| a == "--session-id"),
        "naming a conversation that already exists is refused by the CLI: {both:?}"
    );
}

/// **An empty working directory means "inherit", not `current_dir("")`.**
///
/// The defect this pins had a visible cost. `cadre_adapter::SpawnOptions::cwd` is a `String` whose
/// `Default` is empty, and the claude model harvest built its options from
/// `SpawnOptions::default()` — so `cwd` arrived here as `""`, became `current_dir("")`, and failed
/// the spawn before a byte was written. Measured on Windows: *"The filename, directory name, or
/// volume label syntax is incorrect. (os error 123)"*, which the Providers page rendered as
/// `claude could not be started to read its model list`. Every claude model refresh was a no-op.
///
/// Asserted on the field rather than through a spawn, because that is where the defect is: a spawn
/// test would need a real `claude` and would only report that *something* went wrong.
#[test]
fn an_empty_cwd_inherits_rather_than_failing_the_spawn() {
    assert_eq!(
        ClaudeOptions::new("/nonexistent/claude").cwd("").cwd,
        None,
        "an empty cwd became current_dir(\"\"), which is os error 123 on Windows"
    );
    // And a real one is still carried, or the fix would have taken every session's working
    // directory with it — which is the mutation this half exists to catch.
    assert_eq!(
        ClaudeOptions::new("/nonexistent/claude")
            .cwd("/work/repo")
            .cwd,
        Some(std::path::PathBuf::from("/work/repo")),
    );
}
