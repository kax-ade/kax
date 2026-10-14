//! `registry.test.ts` — supported versus runnable, and resolution by mode.

use std::sync::Arc;

use cadre_daemon::testing::{FakeAdapter, FakeAdapterOptions};
use cadre_daemon::{AdapterAvailability, AdapterRegistry};
use cadre_protocol::generated::{
    MachineCapability, MachineModel, MachineModelHarvest, ModelHarvestOutcome, ModelSource,
    SessionMode, Vendor,
};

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

/// **One harvester per vendor**, which is what stops a refresh starting two processes to fill one
/// memo.
///
/// claude has two adapters — `sdk` and `pty` — and they share the process-wide `ModelCatalog`, which
/// is keyed on the *executable* rather than on the adapter. So asking both would launch two
/// `claude`s, and the second would find the first's answer already filed. A caller filtering the
/// registry itself is the version of this that gets it wrong, which is why the rule lives here.
#[test]
fn harvesters_names_one_adapter_per_vendor() {
    let r = registry(vec![
        adapter("claude", Vendor::Claude, Some(SessionMode::Sdk), None),
        adapter("claude/pty", Vendor::Claude, Some(SessionMode::Pty), None),
        adapter("codex", Vendor::Codex, Some(SessionMode::Sdk), None),
    ]);

    let all: Vec<String> = r
        .harvesters(None)
        .iter()
        .map(|a| a.id().to_string())
        .collect();
    // Registration order decides which of claude's two is asked, exactly as `resolve` lets it.
    assert_eq!(all, vec!["claude".to_string(), "codex".to_string()]);

    let claude: Vec<String> = r
        .harvesters(Some(Vendor::Claude))
        .iter()
        .map(|a| a.id().to_string())
        .collect();
    assert_eq!(claude, vec!["claude".to_string()]);

    // A vendor this build has no adapter for asks nothing, rather than falling back to every vendor
    // — which is the failure mode a `filter` that forgets its `None` case produces.
    assert!(r.harvesters(Some(Vendor::Gemini)).is_empty());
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
        Some(AdapterAvailability::Unavailable(
            "codex is not on PATH".to_string(),
        )),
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
            Some(AdapterAvailability::Unavailable(
                "node-pty failed to load".to_string(),
            )),
        ),
        adapter("claude", Vendor::Claude, None, None),
    ]);
    assert_eq!(r.available_vendors(), vec![Vendor::Claude]);
    assert!(r.unavailable_vendors().is_empty());
    // And only the mode that can actually run is advertised.
    assert_eq!(
        r.available_adapters(),
        vec![MachineCapability {
            vendor: Vendor::Claude,
            mode: SessionMode::Sdk
        }]
    );
}

/// De-duplicated: a vendor's adapters usually fail for the *same* reason (both Claude adapters
/// resolve the same `claude`), and printing it twice reads as two problems.
#[test]
fn identical_failure_reasons_are_reported_once() {
    let reason = AdapterAvailability::Unavailable("claude is not on PATH".to_string());
    let r = registry(vec![
        adapter("claude", Vendor::Claude, None, Some(reason.clone())),
        adapter(
            "claude-pty",
            Vendor::Claude,
            Some(SessionMode::Pty),
            Some(reason),
        ),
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
            MachineCapability {
                vendor: Vendor::Claude,
                mode: SessionMode::Pty
            },
            MachineCapability {
                vendor: Vendor::Claude,
                mode: SessionMode::Sdk
            },
            MachineCapability {
                vendor: Vendor::Codex,
                mode: SessionMode::Sdk
            },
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
    assert_eq!(
        r.modes_for(Vendor::Claude),
        vec![SessionMode::Pty, SessionMode::Sdk]
    );
    assert_eq!(r.modes_for(Vendor::Codex), vec![SessionMode::Sdk]);
}

#[test]
fn resolve_falls_back_to_the_vendors_default_adapter_id() {
    let r = registry(vec![
        adapter("claude", Vendor::Claude, None, None),
        adapter("codex-app-server", Vendor::Codex, None, None),
    ]);
    assert_eq!(
        r.resolve(Vendor::Claude, None).map(|a| a.id().to_string()),
        Some("claude".into())
    );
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
        r.resolve_for_mode(Vendor::Claude, SessionMode::Pty, None)
            .map(|a| a.id().to_string()),
        Some("claude-pty".into())
    );
    assert_eq!(
        r.resolve_for_mode(Vendor::Claude, SessionMode::Sdk, None)
            .map(|a| a.id().to_string()),
        Some("claude".into())
    );
    assert!(r
        .resolve_for_mode(Vendor::Codex, SessionMode::Pty, None)
        .is_none());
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
        r.resolve_for_mode(Vendor::Claude, SessionMode::Sdk, None)
            .map(|a| a.id().to_string()),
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
        r.resolve_for_mode(Vendor::Claude, SessionMode::Sdk, None)
            .map(|a| a.id().to_string()),
        Some("a".into())
    );
    assert_eq!(
        r.supported_adapters().len(),
        1,
        "one (vendor, mode) pair, not two"
    );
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

// ---------------------------------------------------------------------------------------------
// The model advertisement (2026-08-21 design section 5).
// ---------------------------------------------------------------------------------------------

fn model(vendor: Vendor, id: &str) -> MachineModel {
    MachineModel {
        vendor,
        id: id.to_string(),
        label: id.to_string(),
        description: None,
        source: ModelSource::Vendor,
        origin: None,
        efforts: None,
        default_effort: None,
        resolved_model: None,
    }
}

/// An adapter whose model list a test can fill *after* registration, which is the shape of the real
/// thing: a driver learns its list from a session's own handshake, so a registry that has been built
/// but never used knows nothing.
fn adapter_with_models(
    id: &str,
    vendor: Vendor,
    probe: Option<AdapterAvailability>,
) -> (Arc<FakeAdapter>, Arc<std::sync::Mutex<Vec<MachineModel>>>) {
    let models: Arc<std::sync::Mutex<Vec<MachineModel>>> = Arc::default();
    let adapter = FakeAdapter::new(FakeAdapterOptions {
        id: id.to_string(),
        vendor: Some(vendor),
        probe,
        models: Arc::clone(&models),
        ..FakeAdapterOptions::default()
    });
    (adapter, models)
}

/// **The property the whole feature rests on**: nothing is advertised until a session has run, and
/// the advertisement picks it up when one has.
///
/// The "before" half is not an edge case to tolerate -- it is the normal state of every freshly
/// started daemon, because the design forbids probing for a model list. The wire spells it as an
/// *absent* field rather than `[]`, and this is where the emptiness it describes is produced.
#[test]
fn the_advertisement_is_empty_before_a_session_and_carries_the_models_after_one() {
    let (adapter, harvest) = adapter_with_models("claude", Vendor::Claude, None);
    let r = registry(vec![adapter]);

    assert!(
        r.advertisement().models.is_empty(),
        "a daemon that has launched nothing must advertise no models"
    );
    // Everything else about the machine is already knowable, which is exactly why models are a
    // separate field rather than a widening of `adapters`.
    assert_eq!(r.advertisement().capabilities, vec![Vendor::Claude]);

    // A session ran and filed what its handshake reported.
    *harvest.lock().unwrap() = vec![
        model(Vendor::Claude, "default"),
        model(Vendor::Claude, "opus"),
    ];

    let ids: Vec<String> = r.advertisement().models.into_iter().map(|m| m.id).collect();
    assert_eq!(ids, vec!["default".to_string(), "opus".to_string()]);
}

/// A vendor this machine cannot launch contributes no models, even if a session once harvested some
/// -- a `claude` uninstalled after a session ran.
///
/// Offering one would put a choice in a picker whose every use ends in the spawn failure the
/// `unavailable` list exists to pre-empt.
#[test]
fn an_unavailable_vendor_contributes_no_models() {
    let (adapter, harvest) = adapter_with_models(
        "claude",
        Vendor::Claude,
        Some(AdapterAvailability::Unavailable(
            "claude is not on PATH".to_string(),
        )),
    );
    *harvest.lock().unwrap() = vec![model(Vendor::Claude, "opus")];
    let r = registry(vec![adapter]);
    assert!(
        r.advertisement().models.is_empty(),
        "{:?}",
        r.advertisement().models
    );
    assert_eq!(r.advertisement().unavailable.len(), 1);
}

/// Two adapters for one vendor share one harvest, so the same model does not appear twice -- and the
/// order does not depend on which was registered first.
#[test]
fn two_adapters_for_one_vendor_do_not_double_its_models() {
    let (sdk, sdk_harvest) = adapter_with_models("claude", Vendor::Claude, None);
    let (pty, pty_harvest) = adapter_with_models("claude-pty", Vendor::Claude, None);
    *sdk_harvest.lock().unwrap() = vec![
        model(Vendor::Claude, "sonnet"),
        model(Vendor::Claude, "opus"),
    ];
    *pty_harvest.lock().unwrap() = vec![model(Vendor::Claude, "opus")];

    let forwards = registry(vec![Arc::clone(&sdk), Arc::clone(&pty)])
        .advertisement()
        .models;
    let backwards = registry(vec![pty, sdk]).advertisement().models;
    let ids: Vec<String> = forwards.iter().map(|m| m.id.clone()).collect();
    assert_eq!(ids, vec!["opus".to_string(), "sonnet".to_string()]);
    assert_eq!(
        forwards, backwards,
        "registration order must not change the advertisement"
    );
}

/// The same id under two vendors is two models. Nothing says two vendors cannot name a model the
/// same way, and collapsing them would drop one machine's real option.
#[test]
fn the_same_model_id_under_two_vendors_is_two_entries() {
    let (claude, claude_harvest) = adapter_with_models("claude", Vendor::Claude, None);
    let (codex, codex_harvest) = adapter_with_models("codex-app-server", Vendor::Codex, None);
    *claude_harvest.lock().unwrap() = vec![model(Vendor::Claude, "shared")];
    *codex_harvest.lock().unwrap() = vec![model(Vendor::Codex, "shared")];
    let advertised = registry(vec![claude, codex]).advertisement().models;
    assert_eq!(advertised.len(), 2, "{advertised:?}");
}

// ---------------------------------------------------------------------------------------------
// The harvest outcome: "ran and failed" versus "never ran".
// ---------------------------------------------------------------------------------------------

fn adapter_with_harvest(
    id: &str,
    vendor: Vendor,
    probe: Option<AdapterAvailability>,
) -> (
    Arc<FakeAdapter>,
    Arc<std::sync::Mutex<Option<MachineModelHarvest>>>,
) {
    let harvest: Arc<std::sync::Mutex<Option<MachineModelHarvest>>> = Arc::default();
    let adapter = FakeAdapter::new(FakeAdapterOptions {
        id: id.to_string(),
        vendor: Some(vendor),
        probe,
        harvest: Arc::clone(&harvest),
        ..FakeAdapterOptions::default()
    });
    (adapter, harvest)
}

/// **A vendor nothing has tried stays absent, and a vendor that tried and failed appears.**
///
/// This is the distinction the whole field exists for. Before it, both states were an empty
/// `models` list, and a client with no way to separate them could only ever say "nothing harvested
/// yet" -- advice that pays off in one case and wastes the user's time in the other.
#[test]
fn a_failed_harvest_is_advertised_and_an_unattempted_one_is_not() {
    let (adapter, outcome) = adapter_with_harvest("claude", Vendor::Claude, None);
    let r = registry(vec![adapter]);

    assert!(
        r.advertisement().harvest.is_empty(),
        "a registry that has never harvested must claim no outcome: {:?}",
        r.advertisement().harvest
    );

    *outcome.lock().unwrap() = Some(MachineModelHarvest {
        vendor: Vendor::Claude,
        outcome: ModelHarvestOutcome::TimedOut,
        detail: Some("no initialize inside 30s".to_string()),
    });
    let advertised = r.advertisement().harvest;
    assert_eq!(advertised.len(), 1, "{advertised:?}");
    assert_eq!(advertised[0].vendor, Vendor::Claude);
    assert_eq!(advertised[0].outcome, ModelHarvestOutcome::TimedOut);
    assert_eq!(
        advertised[0].detail.as_deref(),
        Some("no initialize inside 30s")
    );
}

/// An uninstalled vendor's leftover outcome is **not** advertised.
///
/// The same rule the models follow, and for the same reason: a stale failure for a vendor nothing
/// can spawn is noise the reader cannot act on, and it would arrive beside a `capabilities` that
/// had already stopped claiming the vendor.
#[test]
fn an_unavailable_vendor_contributes_no_harvest_outcome() {
    let (adapter, outcome) = adapter_with_harvest(
        "codex",
        Vendor::Codex,
        Some(AdapterAvailability::Unavailable(
            "no codex on PATH".to_string(),
        )),
    );
    *outcome.lock().unwrap() = Some(MachineModelHarvest {
        vendor: Vendor::Codex,
        outcome: ModelHarvestOutcome::VendorError,
        detail: None,
    });
    let advertised = registry(vec![adapter]).advertisement();
    assert!(advertised.harvest.is_empty(), "{:?}", advertised.harvest);
    assert!(advertised.models.is_empty());
}

/// Two adapters for one vendor describe **one** machine's one harvest, and the order is stable.
///
/// Ordered for the reason `models` is: this is copied onto a message a client may diff against the
/// last one it saw, and a map's iteration order would show it a change nothing caused.
#[test]
fn harvest_outcomes_are_one_per_vendor_and_ordered() {
    let (claude, claude_outcome) = adapter_with_harvest("claude", Vendor::Claude, None);
    let (claude_pty, pty_outcome) = adapter_with_harvest("claude-pty", Vendor::Claude, None);
    let (codex, codex_outcome) = adapter_with_harvest("codex", Vendor::Codex, None);
    let ok = |vendor| {
        Some(MachineModelHarvest {
            vendor,
            outcome: ModelHarvestOutcome::Ok,
            detail: None,
        })
    };
    *claude_outcome.lock().unwrap() = ok(Vendor::Claude);
    *pty_outcome.lock().unwrap() = ok(Vendor::Claude);
    *codex_outcome.lock().unwrap() = ok(Vendor::Codex);

    // Registered codex-first so the ordering cannot come from the input.
    let advertised = registry(vec![codex, claude, claude_pty])
        .advertisement()
        .harvest;
    let vendors: Vec<Vendor> = advertised.iter().map(|h| h.vendor).collect();
    assert_eq!(vendors, vec![Vendor::Claude, Vendor::Codex]);
}
