//! **Does a real refresh really put the endpoint's models on this machine's list?**
//!
//! `live_model_discovery.rs`'s question, one command along and about the thing a picker renders.
//! That file proves an endpoint answers; this proves the answer reaches
//! `cadre_adapter::models::ModelCatalog`, which is what `daemon.info` and `machine.providers.read`
//! advertise from — and it is the only test in the repository that reads a **real** endpoint into a
//! real catalog.
//!
//! # Running it
//!
//! ```sh
//! # with ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN exported for the endpoint under test:
//! cargo test -p cadred --test live_endpoint_harvest -- --ignored --nocapture
//! ```
//!
//! `#[ignore]`d **and** credential-gated, for the two reasons `live_model_discovery` gives in full:
//! it reaches a third party's host, and CI genuinely does not have — and must never have — a
//! credential, so a missing one **skips** rather than fails.
//!
//! # Credential hygiene
//!
//! Inherited unchanged. The token is read from the environment, never printed and never asserted
//! on; the ids are printed because they are a public catalogue and printing them is the evidence.
//! The one place it touches disk is a `providers.json` under a [`Scratch`] directory that removes
//! itself on unwind as well as on success.
//!
//! # What it proves that the doubles cannot
//!
//! 1. **The union is real.** `ModelCatalog::for_vendor` merges the endpoint's key with whatever a
//!    CLI session filed, and nothing but a live catalog shows that the two keys coexist.
//! 2. **The list a picker would render contains what the endpoint serves.** Measured 2026-09-09
//!    against this development machine's `ANTHROPIC_BASE_URL`: 39 ids, among them
//!    `claude-fable-5-1` — an id named by no CLI handshake and by no table CADRE ships, which is
//!    the acceptance condition the whole endpoint route was built for.
//! 3. **The outcome reconciles to `Ok`** even with no vendor CLI in play, which is what stops
//!    `merge_builtin_floor` pasting the built-in floor back over a list the endpoint just confirmed.

use cadre_protocol::generated::{
    ModelHarvestOutcome, ProviderAuthMode, ProviderProfileInput, Vendor,
};
use cadred::providers::ProvidersStore;

/// The endpoint and credential under test, or `None` with a printed reason.
fn credentials() -> Option<(String, String)> {
    let Ok(base_url) = std::env::var("ANTHROPIC_BASE_URL").map(|u| u.trim().to_string()) else {
        println!("SKIPPED: ANTHROPIC_BASE_URL is not set, so there is no endpoint to ask.");
        return None;
    };
    let Ok(token) = std::env::var("ANTHROPIC_AUTH_TOKEN").map(|t| t.trim().to_string()) else {
        println!(
            "SKIPPED: ANTHROPIC_AUTH_TOKEN is not set, so there is no credential to ask with."
        );
        return None;
    };
    if base_url.is_empty() || token.is_empty() {
        println!("SKIPPED: ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN are set but empty.");
        return None;
    }
    Some((base_url, token))
}

/// A temporary state directory that **removes itself**, whatever the test does.
///
/// `live_model_discovery::Scratch`, for the same reason: this is the one thing here that holds a
/// credential on disk, and an assertion failure unwinds past a cleanup line.
struct Scratch(std::path::PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A store holding one claude profile pointed at `base_url`, with an **empty `$HOME`**.
///
/// The empty home matters: `harvest_endpoint`'s second rung reads `~/.claude/settings.json`, and a
/// store built with the real one would make it ambiguous which rung answered. Here it is the
/// profile, deliberately.
fn store_with(base_url: &str, token: &str) -> (Scratch, Scratch, ProvidersStore) {
    let root = std::env::temp_dir().join(format!("cadred-live-harvest-{}", std::process::id()));
    let home =
        std::env::temp_dir().join(format!("cadred-live-harvest-home-{}", std::process::id()));
    for dir in [&root, &home] {
        let _ = std::fs::remove_dir_all(dir);
        std::fs::create_dir_all(dir).expect("a directory");
    }
    let store = ProvidersStore::with_home(&root, &home);
    store
        .set(
            Vendor::Claude,
            &ProviderAuthMode::Profile,
            Some("live"),
            &[ProviderProfileInput {
                id: "live".to_string(),
                name: "Live endpoint".to_string(),
                base_url: Some(base_url.to_string()),
                token: Some(token.to_string()),
                models: Vec::new(),
            }],
            None,
        )
        .expect("the profile was stored");
    (Scratch(root), Scratch(home), store)
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "reaches a real third-party endpoint with a real credential"]
async fn a_real_endpoint_fills_the_catalog_a_picker_renders_from() {
    let Some((base_url, token)) = credentials() else {
        return;
    };
    let (_root, _home, store) = store_with(&base_url, &token);
    // A catalog of this test's own rather than the process-wide one, so nothing here can leak into
    // another test's advertisement. `with_stamp(|_| None)` is the unstampable case, which is what
    // an endpoint key is anyway — there is no file to `stat`.
    let catalog = cadre_adapter::models::ModelCatalog::with_stamp(|_| None);

    // What a CLI harvest would have filed on an earlier run. Present so the *union* is observable:
    // the endpoint serves no aliases and no `[1m]` variants, so if this survives, the two keys
    // really do coexist.
    catalog.record(
        Vendor::Claude,
        "/pretend/claude",
        None,
        vec![cadre_protocol::generated::MachineModel {
            vendor: Vendor::Claude,
            id: "sonnet".to_string(),
            label: "Sonnet 5".to_string(),
            description: None,
            source: cadre_protocol::generated::ModelSource::Vendor,
            origin: None,
            efforts: None,
            default_effort: None,
            resolved_model: None,
        }],
    );

    cadred::models::harvest_with_endpoint(
        &store,
        cadred::discovery::shared_transport(),
        &catalog,
        Vendor::Claude,
        // No CLI half: this test is about the endpoint, and a real `claude` spawn would make the
        // result depend on what is installed on the runner.
        async { None },
    )
    .await;

    let models = catalog.for_vendor(Vendor::Claude);
    let ids: Vec<&str> = models.iter().map(|model| model.id.as_str()).collect();
    println!("{} models on the list a picker would render:", ids.len());
    for model in &models {
        println!("  {} — {}", model.id, model.label);
    }

    let harvest = catalog
        .harvest_of(Vendor::Claude)
        .expect("an outcome was filed");
    assert_eq!(
        harvest.outcome,
        ModelHarvestOutcome::Ok,
        "a live endpoint answered and the harvest did not report success: {harvest:?}"
    );
    // Named, so a reader can see *which* endpoint filled the list. Redacted by `discovery`, so this
    // cannot carry the credential — the assertion is that it says something, not what.
    assert!(
        harvest.detail.is_some(),
        "the harvest said nothing about where the list came from"
    );
    assert!(
        !harvest
            .detail
            .as_deref()
            .unwrap_or_default()
            .contains(&token),
        "the harvest detail carried the credential"
    );

    // **The union.** The CLI's alias is still there beside the endpoint's ids.
    assert!(ids.contains(&"sonnet"), "the CLI's alias was lost: {ids:?}");
    // **The sentinel.** A successful harvest drops the built-in floor, which is where `default`
    // comes from — so without it an endpoint harvest would take away spawning with no model pinned.
    assert!(
        ids.contains(&"default"),
        "the default sentinel was lost: {ids:?}"
    );
    // And the endpoint contributed something beyond those two.
    assert!(ids.len() > 2, "the endpoint contributed nothing: {ids:?}");
}
