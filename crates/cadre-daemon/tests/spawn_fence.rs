//! The reserved vendor-flag namespace, enforced by the **daemon** rather than by one client
//! (design §3.1) — the port of `manager.pty.test.ts`'s "the daemon owns the identity-flag
//! namespace" block.
//!
//! `cadre run` already refused these in its own `--` passthrough, which binds `cadre run` and
//! nothing else: `args.cliArgs` reaches the vendor command line from any caller — the desktop app,
//! a script, a relay peer — and the pty adapter appends it *after* the identity the daemon minted,
//! so the last `--resume` on the line wins. Every test here spawns through `SessionManager::handle`,
//! which is the surface those other callers use; a CLI-only test passing is exactly the hole being
//! closed.
//!
//! # Why these tests assert two things and not one
//!
//! A refusal is only a fence if nothing started. Every case below asserts *both* that the error
//! says the flag is reserved **and** that `adapter.starts()` is empty — because a gate that emits
//! the right sentence and then spawns anyway is indistinguishable from a working one if you only
//! read the events, and that is precisely the shape a false green takes here.
//!
//! The unit-level table (which spellings are reserved, and how a token is parsed) is
//! `cadre_protocol::binding`'s own suite. What this file adds is that the daemon *consults* it, at
//! the right point in the spawn path, on the field the caller actually controls.

mod common;

use std::collections::BTreeMap;
use std::sync::Arc;

use cadre_daemon::testing::{seq_ids, FakeAdapter, FakeAdapterOptions};
use cadre_daemon::{AdapterRegistry, Deps, SessionManager};
use cadre_protocol::generated::{ClientCommand, SessionMode, SessionSpawn, SpawnArgs, Vendor};
use common::{quiet_ctx, spawn_args, Sink};
use serde_json::{json, Value};

/// A manager over exactly the adapters a case needs, so "no adapter for this vendor" is reachable.
struct Fixture {
    manager: SessionManager,
    out: Sink,
    adapters: Vec<Arc<FakeAdapter>>,
}

impl Fixture {
    /// `(id, vendor, mode)` per adapter. Ids are the registry's own defaults, because these spawns
    /// name no `adapterId` — a caller smuggling an identity flag has no reason to pin one.
    fn new(adapters: &[(&str, Vendor, Option<SessionMode>)]) -> Self {
        let mut registry = AdapterRegistry::new();
        let adapters: Vec<Arc<FakeAdapter>> = adapters
            .iter()
            .map(|(id, vendor, mode)| {
                let adapter = FakeAdapter::new(FakeAdapterOptions {
                    id: (*id).to_string(),
                    vendor: Some(*vendor),
                    mode: *mode,
                    keep_open: true,
                    ..FakeAdapterOptions::default()
                });
                registry.register(adapter.clone());
                adapter
            })
            .collect();
        let mut deps = Deps::new(Arc::new(registry));
        deps.new_id = seq_ids(&["s-1"]);
        deps.now = Arc::new(|| common::T.to_string());
        let manager = SessionManager::new(deps);
        let out = Sink::new();
        let sink = out.clone();
        std::mem::forget(manager.on_event(move |event| sink.push(event)));
        Self {
            manager,
            out,
            adapters,
        }
    }

    /// A claude sdk daemon, which is what most of these cases need.
    fn claude() -> Self {
        Self::new(&[("claude", Vendor::Claude, None)])
    }

    fn starts(&self) -> usize {
        self.adapters
            .iter()
            .map(|adapter| adapter.starts().len())
            .sum()
    }

    async fn spawn(&self, vendor: Vendor, extra: Value) {
        self.manager
            .handle(spawn_with(vendor, None, extra), &quiet_ctx("conn", None))
            .await;
    }
}

/// `session.spawn` carrying an untyped `args` overflow — the door this fence guards.
fn spawn_with(vendor: Vendor, mode: Option<SessionMode>, extra: Value) -> ClientCommand {
    let extra: BTreeMap<String, Value> = match extra {
        Value::Object(map) => map.into_iter().collect(),
        other => panic!("args must be an object, got {other}"),
    };
    ClientCommand::SessionSpawn(SessionSpawn {
        r#type: SessionSpawn::TYPE.to_string(),
        machine_id: "m".to_string(),
        vendor,
        cwd: Some("/work".to_string()),
        args: SpawnArgs {
            adapter_id: None,
            mode,
            extra,
            ..spawn_args()
        },
        conversation_id: None,
        request_id: None,
        target: None,
    })
}

/// Every spelling a caller could reach for, and the verdict the TypeScript gives.
///
/// The list is not decoration: the first four are what a hand-written list catches, and the rest
/// are the ones a *whole-token* comparison lets straight through — each measured against the real
/// CLI before it was believed (`-r<uuid>` and `-pc` both made `claude` refuse to start beside a
/// pinned `--session-id`; `claude -- --version` started a session instead of printing a version).
#[tokio::test]
async fn refuses_every_reserved_claude_flag_in_cli_args_whichever_spelling_a_caller_uses() {
    for cli_args in [
        json!(["--session-id", "x"]),
        json!(["--resume", "x"]),
        json!(["-r", "x"]),
        json!(["--continue"]),
        json!(["-c"]),
        json!(["--fork-session"]),
        json!(["--from-pr", "42"]),
        // `=` instead of a space.
        json!(["--resume=x"]),
        json!(["--session-id=11111111-2222-4333-8444-555555555555"]),
        // Not first: the scan is over the whole array, not over its head.
        json!(["--verbose", "--resume", "x"]),
        // A short with its value attached, and one inside a cluster.
        json!(["-r11111111-2222-4333-8444-555555555555"]),
        json!(["-pc"]),
        json!(["-hvpc"]),
        // The approval gate, which is not about identity at all.
        json!(["--settings", "/tmp/mine.json"]),
        json!(["--settings={}"]),
        json!(["--setting-sources", "user"]),
        // End-of-options: on its own it turns CADRE's trailing `--settings <json>` into prompt
        // text, so the session runs with no approval hook and looks entirely normal doing it.
        json!(["--"]),
        json!(["--verbose", "--", "hello"]),
        // Repeated, and reserved in another flag's value position — both refused.
        json!(["--resume", "a", "--resume", "b"]),
        json!(["--model", "--resume"]),
    ] {
        let fixture = Fixture::claude();
        fixture
            .spawn(Vendor::Claude, json!({ "cliArgs": cli_args }))
            .await;
        let errors = fixture.out.error_text();
        assert!(
            errors.contains("is reserved by the daemon"),
            "{cli_args} should have been refused, got: {errors}"
        );
        assert_eq!(fixture.starts(), 0, "{cli_args} reached the adapter");
        assert!(
            fixture.manager.list_session_summaries().is_empty(),
            "{cli_args} left a session behind"
        );
    }
}

/// Refused **before** the adapter is resolved, because the request is wrong either way.
///
/// No claude adapter is registered at all here, so the ordering is observable: the answer must be
/// about the flag and not about the missing adapter. A caller told "no adapter for vendor claude"
/// goes looking for a machine that has one, and every one of them will refuse this spawn too.
#[tokio::test]
async fn refuses_before_the_adapter_is_even_resolved() {
    let fixture = Fixture::new(&[("codex-app-server", Vendor::Codex, None)]);
    fixture
        .spawn(Vendor::Claude, json!({ "cliArgs": ["--resume", "x"] }))
        .await;
    let errors = fixture.out.error_text();
    assert!(
        errors.contains("--resume is reserved by the daemon"),
        "{errors}"
    );
    assert!(!errors.contains("no adapter"), "{errors}");
}

/// The escape hatch is still an escape hatch — and this is the half that a refuse-everything bug
/// would pass without.
#[tokio::test]
async fn lets_everything_else_through_untouched() {
    let fixture = Fixture::claude();
    let cli_args = json!([
        "--verbose",
        "--add-dir",
        "/x",
        "--dangerously-skip-permissions"
    ]);
    fixture
        .spawn(Vendor::Claude, json!({ "cliArgs": cli_args.clone() }))
        .await;
    assert_eq!(fixture.out.error_text(), "");
    let starts = fixture.adapters[0].starts();
    assert_eq!(starts.len(), 1);
    // Verbatim, in order: the adapter's contract is that it passes this array through untouched,
    // so a fence that "cleaned it up" would be the silent strip the refusal exists instead of.
    assert_eq!(starts[0].args.get("cliArgs"), Some(&cli_args));
}

/// Per vendor: `-c` is `--continue` for claude and `--config` for codex.
///
/// The reason the table is not one flat set. Refusing `codex -c model=o3` as an identity smuggle
/// would break an ordinary config override to guard a flag codex does not have.
#[tokio::test]
async fn is_per_vendor_so_codex_config_is_not_an_identity_smuggle() {
    let fixture = Fixture::new(&[("codex-app-server", Vendor::Codex, None)]);
    fixture
        .spawn(Vendor::Codex, json!({ "cliArgs": ["-c", "model=o3"] }))
        .await;
    assert_eq!(fixture.out.error_text(), "");
    assert_eq!(fixture.starts(), 1);
}

/// Codex reserves nothing at all, including the spellings claude refuses.
#[tokio::test]
async fn codex_reserves_nothing_because_no_adapter_feeds_it_cli_args() {
    for cli_args in [
        json!(["--resume", "x"]),
        json!(["--"]),
        json!(["--settings", "x"]),
    ] {
        let fixture = Fixture::new(&[("codex-app-server", Vendor::Codex, None)]);
        fixture
            .spawn(Vendor::Codex, json!({ "cliArgs": cli_args.clone() }))
            .await;
        assert_eq!(fixture.out.error_text(), "", "{cli_args}");
        assert_eq!(fixture.starts(), 1, "{cli_args}");
    }
}

/// The other escape hatch: a structured key the flag scanner cannot see by construction.
#[tokio::test]
async fn refuses_persist_session_false_and_starts_nothing() {
    let fixture = Fixture::claude();
    fixture
        .spawn(Vendor::Claude, json!({ "persistSession": false }))
        .await;
    let errors = fixture.out.error_text();
    assert!(
        errors.contains("args.persistSession is reserved by the daemon"),
        "{errors}"
    );
    // Both durability layers named, because the loss is invisible at spawn and surfaces much later.
    assert!(
        errors.contains("vault") && errors.contains("rebind"),
        "{errors}"
    );
    assert_eq!(fixture.starts(), 0);
}

/// The SDK's own default stays legal — the check is on the value, not on the key.
#[tokio::test]
async fn persist_session_true_is_what_the_caller_would_get_anyway() {
    let fixture = Fixture::claude();
    fixture
        .spawn(Vendor::Claude, json!({ "persistSession": true }))
        .await;
    assert_eq!(fixture.out.error_text(), "");
    assert_eq!(fixture.starts(), 1);
}

/// A hostile record must not throw, and must not be read as a smuggle either.
///
/// `cliArgs` that is not an array of strings reaches no argv — the adapter applies the same test —
/// so refusing it would refuse a spawn the vendor would have run.
#[tokio::test]
async fn a_cli_args_that_is_not_an_argv_array_is_neither_scanned_nor_refused() {
    for extra in [
        json!({ "cliArgs": "--resume" }),
        json!({ "cliArgs": { "0": "--resume" } }),
        json!({ "cliArgs": [1, null] }),
        json!({ "cliArgs": null }),
    ] {
        let fixture = Fixture::claude();
        fixture.spawn(Vendor::Claude, extra.clone()).await;
        assert_eq!(fixture.out.error_text(), "", "{extra}");
        assert_eq!(fixture.starts(), 1, "{extra}");
    }
}

/// A refusal answers the request that caused it.
///
/// The session id was minted before the first refusal precisely so this can happen: a pre-session
/// refusal names a session nobody has ever heard of, and without the correlation a client showing a
/// spawn dialog has no way to attach the error to the spawn it is waiting on.
#[tokio::test]
async fn a_refused_spawn_is_correlated_with_its_request_id() {
    let fixture = Fixture::claude();
    let ClientCommand::SessionSpawn(mut command) = spawn_with(
        Vendor::Claude,
        None,
        json!({ "cliArgs": ["--resume", "x"] }),
    ) else {
        unreachable!("built one line above")
    };
    command.request_id = Some("req-1".to_string());
    fixture
        .manager
        .handle(
            ClientCommand::SessionSpawn(command),
            &quiet_ctx("conn", None),
        )
        .await;
    let errors = fixture
        .out
        .session_events(cadre_protocol::generated::EventKind::Error);
    assert_eq!(errors.len(), 1);
    assert_eq!(errors[0].request_id.as_deref(), Some("req-1"));
    assert_eq!(errors[0].session_id, "s-1");
}
