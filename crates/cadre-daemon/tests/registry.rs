//! `registry.test.ts` — supported versus runnable, and resolution by mode.

use std::sync::Arc;

use cadre_daemon::testing::{FakeAdapter, FakeAdapterOptions};
use cadre_daemon::{AdapterAvailability, AdapterRegistry};
use cadre_protocol::generated::{MachineCapability, SessionMode, Vendor};

fn adapter(
    id: &str,
    vendor: Vendor,
    mode: Option<SessionMode>,
    probe: Option<AdapterAvailability>,
) -> Arc<FakeAdapter> {
    FakeAdapter::new(FakeAdapterOptions {
        id: id.to_string(),
        vendor: Some(vendor),
        mode,
        probe,
        ..FakeAdapterOptions::default()
    })
}

fn registry(adapters: Vec<Arc<FakeAdapter>>) -> AdapterRegistry {
    let mut registry = AdapterRegistry::new();
    for a in adapters {
        registry.register(a);
    }
    registry
}

/// The product fact — "CADRE knows how to drive codex" — which is useless on its own as an
/// advertisement. That is exactly the mistake the `supported`/`available` pair exists to stop
/// repeating: this list was once reported as what the machine can run.
#[test]
fn supported_vendors_lists_every_vendor_this_build_has_an_adapter_for() {
    let r = registry(vec![
        adapter("claude", Vendor::Claude, None, None),
        adapter("codex-app-server", Vendor::Codex, None, None),
        adapter("claude-pty", Vendor::Claude, Some(SessionMode::Pty), None),
    ]);
    assert_eq!(r.supported_vendors(), vec![Vendor::Claude, Vendor::Codex]);
}

/// **Absence of a probe means *unknown*, not unavailable.** A fake or a transcript tailer spawns no
/// vendor program, and a registry must not turn silence into a refusal to advertise.
#[test]
fn an_adapter_with_no_probe_is_advertised_as_runnable() {
    let r = registry(vec![adapter("claude", Vendor::Claude, None, None)]);
    assert_eq!(r.available_vendors(), vec![Vendor::Claude]);
    assert!(r.unavailable_vendors().is_empty());
}

#[test]
fn a_failing_probe_moves_a_vendor_to_unavailable_with_its_reason() {
    let r = registry(vec![adapter(
        "codex-app-server",
        Vendor::Codex,
        None,
        Some(AdapterAvailability::Unavailable("codex is not on PATH".to_string())),
    )]);
    assert!(r.available_vendors().is_empty());
    let unavailable = r.unavailable_vendors();
    assert_eq!(unavailable.len(), 1);
    assert_eq!(unavailable[0].vendor, Vendor::Codex);
    assert_eq!(unavailable[0].reason, "codex is not on PATH");
    // But the build still *supports* it, which is the other half of the pair.
    assert_eq!(r.supported_vendors(), vec![Vendor::Codex]);
}

/// A vendor is available when **any** of its adapters can run: its adapters mostly share one
/// executable, but a vendor with two adapters and one working program is a vendor this daemon can
/// spawn.
#[test]
fn one_working_adapter_makes_the_whole_vendor_available() {
    let r = registry(vec![
        adapter(
            "claude-pty",
            Vendor::Claude,
            Some(SessionMode::Pty),
            Some(AdapterAvailability::Unavailable("node-pty failed to load".to_string())),
        ),
        adapter("claude", Vendor::Claude, None, None),
    ]);
    assert_eq!(r.available_vendors(), vec![Vendor::Claude]);
    assert!(r.unavailable_vendors().is_empty());
    // And only the mode that can actually run is advertised.
    assert_eq!(
        r.available_adapters(),
        vec![MachineCapability { vendor: Vendor::Claude, mode: SessionMode::Sdk }]
    );
}

/// De-duplicated: a vendor's adapters usually fail for the *same* reason (both Claude adapters
/// resolve the same `claude`), and printing it twice reads as two problems.
#[test]
fn identical_failure_reasons_are_reported_once() {
    let reason = AdapterAvailability::Unavailable("claude is not on PATH".to_string());
    let r = registry(vec![
        adapter("claude", Vendor::Claude, None, Some(reason.clone())),
        adapter("claude-pty", Vendor::Claude, Some(SessionMode::Pty), Some(reason)),
    ]);
    assert_eq!(r.unavailable_vendors()[0].reason, "claude is not on PATH");
}

#[test]
fn distinct_failure_reasons_are_joined() {
    let r = registry(vec![
        adapter(
            "claude",
            Vendor::Claude,
            None,
            Some(AdapterAvailability::Unavailable("no claude".to_string())),
        ),
        adapter(
            "claude-pty",
            Vendor::Claude,
            Some(SessionMode::Pty),
            Some(AdapterAvailability::Unavailable("no node-pty".to_string())),
        ),
    ]);
    assert_eq!(r.unavailable_vendors()[0].reason, "no claude no node-pty");
}

/// Derived from the registered adapters rather than from a table, which is the point: a daemon whose
/// `node-pty` failed to load registers no PTY adapter, and this is the only signal that says so
/// *before* the user picks a mode. `capabilities: Vendor[]` cannot express it.
#[test]
fn supported_adapters_reports_the_vendor_mode_pairs_this_build_has() {
    let r = registry(vec![
        adapter("claude", Vendor::Claude, None, None),
        adapter("claude-pty", Vendor::Claude, Some(SessionMode::Pty), None),
        adapter("codex-app-server", Vendor::Codex, None, None),
    ]);
    assert_eq!(
        r.supported_adapters(),
        vec![
            MachineCapability { vendor: Vendor::Claude, mode: SessionMode::Pty },
            MachineCapability { vendor: Vendor::Claude, mode: SessionMode::Sdk },
            MachineCapability { vendor: Vendor::Codex, mode: SessionMode::Sdk },
        ],
        "sorted, so a client diffing machine records sees no change from map iteration order"
    );
}

#[test]
fn modes_for_explains_a_refusal() {
    let r = registry(vec![
        adapter("claude", Vendor::Claude, None, None),
        adapter("claude-pty", Vendor::Claude, Some(SessionMode::Pty), None),
        adapter("codex-app-server", Vendor::Codex, None, None),
    ]);
    assert_eq!(r.modes_for(Vendor::Claude), vec![SessionMode::Pty, SessionMode::Sdk]);
    assert_eq!(r.modes_for(Vendor::Codex), vec![SessionMode::Sdk]);
}

#[test]
fn resolve_falls_back_to_the_vendors_default_adapter_id() {
    let r = registry(vec![
        adapter("claude", Vendor::Claude, None, None),
        adapter("codex-app-server", Vendor::Codex, None, None),
    ]);
    assert_eq!(r.resolve(Vendor::Claude, None).map(|a| a.id().to_string()), Some("claude".into()));
    assert_eq!(
        r.resolve(Vendor::Codex, None).map(|a| a.id().to_string()),
        Some("codex-app-server".into())
    );
    assert!(r.resolve(Vendor::Claude, Some("nope")).is_none());
}

/// **Mode has to be part of resolution, not a label checked afterwards.** `resolve` keys on
/// `(vendor, adapterId)`, and a session bound in `sdk` mode carries no `adapterId` at all — so a
/// `mode: pty` rebind resolved that way returns the *sdk* adapter and then either refuses a mode the
/// daemon can execute, or restarts the sdk adapter while recording `pty`.
#[test]
fn resolve_for_mode_finds_the_adapter_that_can_execute_the_mode() {
    let r = registry(vec![
        adapter("claude", Vendor::Claude, None, None),
        adapter("claude-pty", Vendor::Claude, Some(SessionMode::Pty), None),
    ]);
    assert_eq!(
        r.resolve_for_mode(Vendor::Claude, SessionMode::Pty, None).map(|a| a.id().to_string()),
        Some("claude-pty".into())
    );
    assert_eq!(
        r.resolve_for_mode(Vendor::Claude, SessionMode::Sdk, None).map(|a| a.id().to_string()),
        Some("claude".into())
    );
    assert!(r.resolve_for_mode(Vendor::Codex, SessionMode::Pty, None).is_none());
}

/// A pinned id wins when it can do the job. When it cannot it is *ignored* rather than fatal,
/// because the pin names a default adapter for the conversation and not the mode this particular
/// request is asking for.
#[test]
fn a_pin_that_cannot_execute_the_mode_is_ignored_rather_than_fatal() {
    let r = registry(vec![
        adapter("claude", Vendor::Claude, None, None),
        adapter("claude-pty", Vendor::Claude, Some(SessionMode::Pty), None),
    ]);
    assert_eq!(
        r.resolve_for_mode(Vendor::Claude, SessionMode::Pty, Some("claude"))
            .map(|a| a.id().to_string()),
        Some("claude-pty".into())
    );
    assert_eq!(
        r.resolve_for_mode(Vendor::Claude, SessionMode::Pty, Some("claude-pty"))
            .map(|a| a.id().to_string()),
        Some("claude-pty".into())
    );
}

/// With several candidates, **registration order** decides. This is why the registry is an ordered
/// map: a hash map makes it arbitrary and a B-tree makes it alphabetical, which are two different
/// rules wearing the same code.
#[test]
fn registration_order_breaks_a_tie() {
    let r = registry(vec![
        adapter("claude-second", Vendor::Claude, None, None),
        adapter("claude-first", Vendor::Claude, None, None),
    ]);
    assert_eq!(
        r.resolve_for_mode(Vendor::Claude, SessionMode::Sdk, None).map(|a| a.id().to_string()),
        Some("claude-second".into()),
        "the earliest registration wins, not the alphabetically first"
    );
}

/// Re-registering an id replaces in place, so a replacement does not quietly move to the back of the
/// resolution order.
#[test]
fn re_registering_an_id_replaces_in_place() {
    let mut r = registry(vec![
        adapter("a", Vendor::Claude, None, None),
        adapter("b", Vendor::Claude, None, None),
    ]);
    r.register(adapter("a", Vendor::Claude, None, None));
    assert_eq!(
        r.resolve_for_mode(Vendor::Claude, SessionMode::Sdk, None).map(|a| a.id().to_string()),
        Some("a".into())
    );
    assert_eq!(r.supported_adapters().len(), 1, "one (vendor, mode) pair, not two");
}

#[test]
fn an_empty_registry_advertises_nothing() {
    let r = AdapterRegistry::new();
    assert!(r.supported_vendors().is_empty());
    assert!(r.available_vendors().is_empty());
    assert!(r.unavailable_vendors().is_empty());
    assert!(r.available_adapters().is_empty());
    assert!(r.modes_for(Vendor::Claude).is_empty());
}
