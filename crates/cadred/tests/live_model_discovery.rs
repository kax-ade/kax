//! **Does a stored profile really learn what its endpoint serves?**
//!
//! Every other test of this feature drives a double. That is the plumbing, and plumbing correct
//! against a fake is exactly how a feature ships whose `/v1/models` path does not exist, whose
//! header spelling the gateway does not accept, or whose response shape nobody serves. This file is
//! the only thing in the repository that makes a **real** endpoint answer.
//!
//! # Running it
//!
//! ```sh
//! # with ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN exported for the endpoint under test:
//! cargo test -p cadred --test live_model_discovery -- --ignored --nocapture
//! ```
//!
//! `#[ignore]`d **and** credential-gated, the pair `live_provider_auth.rs` explains in full and for
//! the same two reasons: the `#[ignore]` is because this reaches a third party's host, and the
//! credential check **skips rather than fails** because CI genuinely does not have — and must never
//! have — a credential. A hard failure there would mean "check this branch out on a machine with an
//! API key or you cannot run the suite".
//!
//! # Credential hygiene
//!
//! The token is read from the environment at run time and is **never** printed or asserted on.
//! Nothing below formats it into a message, including the failure messages. The ids it discovers
//! *are* printed, because they are a public catalogue and printing them is the point: this test's
//! output is the evidence that the endpoint answered.
//!
//! **It is written to exactly one place, and that place is deleted.** The feature under test reads
//! its credential from a stored profile, so there is no version of this test in which a
//! `providers.json` does not briefly hold the token — the alternative would be testing something
//! other than the product. So [`Scratch`] owns the state directory and removes it on drop, on the
//! failure path as well as the success one. An earlier draft claimed the token was "never written
//! anywhere", left the directory in `%TEMP%`, and was wrong on both counts; an independent review
//! caught it.
//!
//! # What it proves that the doubles cannot
//!
//! 1. **The URL rule is right for a real endpoint.** `models_url` turns a bare host into
//!    `{base}/v1/models`; nothing but a real 200 says that path exists.
//! 2. **`Authorization: Bearer` is accepted.** The choice is argued in `cadred::discovery` from the
//!    fact that a session sends the same token the same way; this is the measurement behind it.
//! 3. **The response shape is the one CADRE parses.** A gateway serving `{"data":[{"id":…}]}` is an
//!    assumption until something reads one.
//! 4. **A wrong credential is 401 and not an empty list**, which is the single most important
//!    failure to get right: an empty list would tell somebody their endpoint serves nothing.
//! 5. **The whole command path works end to end** — a stored profile, the owner permit, the
//!    daemon's own HTTP transport with its platform trust policy — and still writes nothing.

use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, ProviderAuthMode, ProviderProfileInput, Vendor,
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
/// The one thing in this file that holds the credential on disk, so it is the one thing that must
/// not be left behind by a panic. `Drop` rather than a cleanup line at the end of each test:
/// an assertion failure unwinds past a cleanup line and leaves a live token in `%TEMP%`.
struct Scratch(std::path::PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        // Best effort, and best effort is enough: the only way this fails is a file another process
        // holds open, and there is nothing useful a test can do about that at unwind time.
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A state directory holding one claude profile pointed at `base_url` with `token`.
fn store_with(name: &str, base_url: &str, token: &str) -> (Scratch, ProvidersStore) {
    let root = std::env::temp_dir().join(format!(
        "cadred-live-discovery-{name}-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).expect("a state directory");
    let store = ProvidersStore::new(&root);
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
                // Empty on purpose: the whole claim is that this field stops being hand-entered.
                models: Vec::new(),
            }],
            None,
        )
        .expect("the profile was stored");
    // The guard is returned, not dropped here: it has to outlive the store, and binding it to `_`
    // at a call site would drop it immediately and delete the profile before the test reads it.
    (Scratch(root), store)
}

fn discover_cmd() -> ClientCommand {
    ClientCommand::MachineProviderModelsDiscoverCmd(
        cadre_protocol::generated::MachineProviderModelsDiscoverCmd {
            r#type: cadre_protocol::generated::MachineProviderModelsDiscoverCmd::TYPE.to_string(),
            machine_id: "live".to_string(),
            vendor: Vendor::Claude,
            profile_id: "live".to_string(),
            request_id: Some("live-1".to_string()),
        },
    )
}

fn now() -> String {
    "2026-08-27T00:00:00.000Z".to_string()
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "reaches a real third-party endpoint with a real credential"]
async fn a_real_endpoint_answers_with_the_ids_it_serves_and_nothing_is_written() {
    let Some((base_url, token)) = credentials() else {
        return;
    };
    let (_root, store) = store_with("ok", &base_url, &token);
    let before = store.version(Vendor::Claude);

    let event = cadred::providers::answer_discovery(
        &store,
        cadred::discovery::shared_transport(),
        true,
        &now,
        &discover_cmd(),
    )
    .await
    .expect("the command was answered");

    let DaemonEvent::MachineProviderModelsDiscovered(found) = event else {
        panic!("the endpoint did not answer with a model list; run with --nocapture and read the error above")
    };
    // Printed because this *is* the evidence. The endpoint is redacted by the daemon before it
    // reaches this frame, so it is safe to print; the token has no field here at all.
    println!("endpoint: {}", found.endpoint);
    println!("reported: {} ids", found.reported);
    println!("ids: {:?}", found.model_ids);

    assert!(
        !found.model_ids.is_empty(),
        "a live endpoint named no model ids"
    );
    assert!(found.endpoint.ends_with("/models"), "{}", found.endpoint);
    assert!(
        !found.endpoint.contains(&token),
        "the endpoint carried the credential"
    );
    assert_eq!(found.profile_id, "live");

    // **Discovery writes nothing.** The digest is what a concurrent write would move, so comparing
    // it is the same check #419's compare-and-swap makes.
    assert_eq!(
        store.version(Vendor::Claude),
        before,
        "a discovery wrote to providers.json"
    );
}

/// **A wrong credential is reported as wrong auth, not as an endpoint with no models.**
///
/// The distinction this whole failure taxonomy exists for, measured rather than reasoned about: a
/// deliberately corrupted token against the same live endpoint.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "reaches a real third-party endpoint"]
async fn a_wrong_credential_is_wrong_auth_rather_than_an_empty_list() {
    let Some((base_url, _token)) = credentials() else {
        return;
    };
    // Not derived from the real one, so nothing here can be a prefix of it.
    let (_root, store) = store_with("bad-token", &base_url, "sk-deliberately-not-a-valid-token");

    let event = cadred::providers::answer_discovery(
        &store,
        cadred::discovery::shared_transport(),
        true,
        &now,
        &discover_cmd(),
    )
    .await
    .expect("the command was answered");

    let DaemonEvent::SessionEvent(event) = event else {
        panic!("a bad credential produced a model list, which means the endpoint is not authenticating")
    };
    let message = event
        .event
        .data
        .and_then(|data| {
            data.get("message")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        })
        .expect("a message");
    println!("refusal: {message}");
    assert!(
        message.contains("refused this profile's credential"),
        "a rejected credential must be reported as wrong auth: {message}"
    );
}
