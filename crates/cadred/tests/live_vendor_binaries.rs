//! **Does this machine's own `claude` actually answer a refresh, and can CADRE name it?**
//!
//! Host-dependent rather than credential-dependent, which is why it is separate from
//! `live_endpoint_harvest.rs`: nothing here leaves the machine and nothing here is secret. What it
//! needs is a vendor CLI *installed*, which CI does not have — hence `#[ignore]`, and hence a skip
//! rather than a failure when the resolver finds nothing.
//!
//! ```sh
//! cargo test -p cadred --test live_vendor_binaries -- --ignored --nocapture
//! ```
//!
//! # What it proves that the doubles cannot
//!
//! 1. **`refresh_models` starts a real `claude`.** It could not: the harvest built its options from
//!    `SpawnOptions::default()`, whose `cwd` is `""`, and `current_dir("")` fails the spawn outright
//!    — *"The filename, directory name, or volume label syntax is incorrect. (os error 123)"* on
//!    Windows, surfaced to the reader as `claude could not be started to read its model list`. Every
//!    claude refresh on this platform was a no-op, and no unit test could show it because the defect
//!    is in the call to the operating system.
//! 2. **The version probe reads this machine's real build**, which is the half of the Providers
//!    page's "which binary" block that a memo read cannot manufacture.

use cadre_adapter::types::AgentAdapter;
use cadre_protocol::generated::{ModelHarvestOutcome, Vendor};

/// **A real `claude` answers its own handshake, and the models it names are filed.**
#[tokio::test(flavor = "multi_thread")]
#[ignore = "starts the vendor CLI installed on this machine"]
async fn a_real_claude_refresh_starts_and_files_a_list() {
    let catalog = std::sync::Arc::new(cadre_adapter::models::ModelCatalog::new());
    let adapter = cadre_provider_host::WorkerAdapter::new_builtin(
        "claude",
        Vendor::Claude,
        cadre_adapter::types::AdapterCapabilities {
            interactive_approvals: true,
            mode: Some(cadre_protocol::generated::SessionMode::Sdk),
        },
        std::sync::Arc::new(|| {
            cadred::adapters::resolve_provider_worker_executable(Vendor::Claude, None)
        }),
    )
    .with_models(std::sync::Arc::clone(&catalog));
    if !adapter.probe().is_some_and(|found| found.is_available()) {
        println!("SKIPPED: no claude on this machine, so there is nothing to refresh.");
        return;
    }

    let outcome = adapter.refresh_models().await;
    let harvest = catalog
        .harvest_of(Vendor::Claude)
        .expect("an outcome was filed");
    for model in catalog.for_vendor(Vendor::Claude) {
        println!("  {} — {}", model.id, model.label);
    }
    assert_eq!(
        outcome,
        ModelHarvestOutcome::Ok,
        "the harvest failed: {:?}",
        harvest.detail
    );
    // The specific regression: an empty `cwd` used to make this the message every reader saw.
    assert!(
        !harvest
            .detail
            .as_deref()
            .unwrap_or_default()
            .contains("could not be started"),
        "claude could not be started: {:?}",
        harvest.detail
    );
    assert!(
        !catalog.for_vendor(Vendor::Claude).is_empty(),
        "the harvest reported success and filed nothing"
    );
}

/// **CADRE can name the binary it would launch, and date it.**
#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs `--version` against the vendor CLI installed on this machine"]
async fn the_installed_binaries_are_named_and_dated() {
    let registry = cadred::adapters::create_adapter_registry();
    let adapters = registry.harvesters(None);
    let probe = cadre_adapter::version::version_probe();

    // Cold: the paths are there, the versions are not — the state of a page opened before the
    // daemon's own detached warm-up has answered.
    for (vendor, report) in cadred::providers::read_executables(&adapters, probe) {
        println!("cold  {vendor:?}: {report:?}");
    }

    cadred::providers::warm_executables(&adapters, probe).await;

    let mut dated = 0;
    for (vendor, report) in cadred::providers::read_executables(&adapters, probe) {
        println!("warm  {vendor:?}: {report:?}");
        if report.version.is_some() {
            dated += 1;
            assert!(report.path.is_some(), "a version with no path: {report:?}");
            assert!(
                report.detail.is_none(),
                "a dated build still carries a complaint: {report:?}"
            );
        }
    }
    assert!(
        dated > 0,
        "no vendor CLI on this machine could be dated at all"
    );
}
