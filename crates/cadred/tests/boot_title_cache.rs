//! **Does a boot keep the titles it already derived?**
//!
//! `mirror_title` exists so the *first* `session.list` after a restart carries real names instead of
//! the folder every conversation happens to sit in. That only holds if the rows survive the boot, and
//! this drives a real `start_daemon` over a real `cadre.db` to say that they do.
//!
//! # What it caught, and what it guards now
//!
//! It was written against a deterministic data loss. `purge_unpublishable_mirror_titles` (issue #485)
//! asked `crate::mirror::publish_scope` whether a stored `cwd` was inside a registered folder; that
//! predicate reads `ProjectManager::list_projects()`, which is synchronous and — as its own doc says
//! — "empty until the registry has hydrated". Hydration lived in `ensure_hydrated`, whose only
//! callers were async *command* handlers, and nothing at boot sends a command. So the purge ran
//! against an empty registry, concluded every stored title belonged to an unregistered folder, and
//! deleted the whole table: measured on a real state directory, **294 rows in and 0 out**, followed
//! by minutes of re-derivation, on every single start.
//!
//! Two changes have landed since, and the honest reading is that this test now stands on the second
//! rather than the first: the registry is hydrated at boot, *and* the purge itself is gone, because
//! titles are now remembered for every conversation on the machine rather than only publishable ones
//! (see the `mirror_title` module docs). Either alone would keep these rows. So what this pins today
//! is the end-to-end property — a real daemon boots and the cache is still there — and not the
//! hydration ordering, which `projects::tests::hydrate_fills_the_registry_without_a_command` owns.
//!
//! # Why it needs its own test binary
//!
//! `start_daemon` reads bindings from `CADRE_CONFIG_DIR ?? ~/.cadre` — the *config* dir, which has no
//! per-daemon override — so the test has to set a process-global environment variable, and cargo
//! gives each `tests/*.rs` its own process. `live_bindings.rs` is here for the same reason.
//!
//! The binding and the registered project are still part of the fixture, and deliberately: they are
//! what made the old defect reachable, so a future change that reintroduces a scope-gated deletion
//! meets a case that already has both. That combination is also exactly what
//! `packages/client/src/store/wire-arrival.e2e.test.ts` lacks — it counts derivations across two cold
//! boots and did catch the *previous* regression here, but registers no project and enrols no
//! machine, so the purge took its early return and this went by unseen.
//!
//! No relay answers `relay.invalid`; the uplink fails and says so on stderr. That is not what is
//! under test.

use std::time::Duration;

use cadre_daemon_support::conversation::SqliteConversationStore;
use cadre_daemon_support::mirror_title::{
    MirrorTitleRecord, MirrorTitleStore, DEFAULT_MIRROR_TITLE_CAP,
};

/// The folder the fixture registers, and the one the remembered title records.
///
/// A literal rather than the temp dir: `within()` compares normalised path *strings* and touches no
/// filesystem, and the project registry's hydrate is a `serde_json` load with no validation. So this
/// reads identically on a Linux runner and on the Windows machine the defect was reported from.
const PROJECT: &str = "C:/work/cadre";

fn state_file(machine_id: &str) -> String {
    format!(
        r#"{{
  "projects": [
    {{
      "defaultRef": "main",
      "health": "ok",
      "machineId": "{machine_id}",
      "name": "cadre",
      "path": "{PROJECT}",
      "projectId": "p-boot-title",
      "vcs": {{
        "kind": "git",
        "refKind": "branch",
        "capabilities": {{
          "aheadBehind": true,
          "branches": true,
          "fileStatus": true,
          "isolation": "worktree",
          "merge": true,
          "needsConnection": false,
          "stage": true
        }}
      }}
    }}
  ]
}}
"#
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn a_boot_keeps_the_title_of_a_conversation_in_a_registered_folder() {
    let config_dir = std::env::temp_dir().join(format!(
        "cadred-boot-title-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&config_dir).expect("config dir");
    // Safe here in a way it would not be in `compose.rs`: one test, one process. See the module docs.
    std::env::set_var("CADRE_CONFIG_DIR", &config_dir);

    // (1) A binding, so a scope-gated deletion would be armed rather than skipped.
    cadred::paths::append_binding(
        &config_dir,
        &cadred::paths::Binding {
            binding_id: "b-boot-title".to_string(),
            relay_url: "http://relay.invalid".to_string(),
            machine_id: "m-boot-title".to_string(),
            public_key: "pk".to_string(),
            secret_key: "sk".to_string(),
            workspace_id: "w-boot-title".to_string(),
            account_id: "acct-boot-title".to_string(),
            owner_recovery_public_key: String::new(),
            trust_mode: String::new(),
        },
    )
    .expect("binding");

    // (2) A registered folder — written as the file, because the point of the test is what the
    //     daemon reads off disk at boot rather than what a command later puts in memory.
    std::fs::write(config_dir.join("state.json"), state_file("m-boot-title")).expect("state.json");

    // (3) A title this daemon derived on some earlier run, for a conversation inside that folder.
    {
        let store = SqliteConversationStore::new(config_dir.join("cadre.db"));
        MirrorTitleStore::put(
            &store,
            &MirrorTitleRecord {
                session_id: "s-remembered".to_string(),
                title: "Reverse proxy local relay via frp and Caddy".to_string(),
                size: 4096,
                updated_at: "2026-08-30T00:00:00.000Z".to_string(),
                cwd: Some(PROJECT.to_string()),
            },
            DEFAULT_MIRROR_TITLE_CAP,
        )
        .await
        .expect("seed the remembered title");
    }

    let daemon = cadred::start_daemon(cadred::DaemonOptions {
        // The OS picks, so this cannot collide with the developer's own daemon on 7878.
        port: 0,
        // Off: on, discovery walks `~/.claude/projects` and the result depends on whose machine
        // this is. The title hydrate runs before discovery either way.
        mirror: false,
        // Reads `bindings/`, which is what arms the purge.
        relay: true,
        state_dir: Some(config_dir.clone()),
        lock: true,
        require_token: false,
        started_by: cadre_protocol::generated::DaemonInfoResultStartedBy::Foreground,
        ..Default::default()
    })
    .await
    .expect("start");

    // The purge is awaited inside `start_daemon`, so by here it has either kept the row or dropped
    // it. The sleep is not a synchronisation device — it is slack for the store's own write queue.
    tokio::time::sleep(Duration::from_millis(200)).await;

    let store =
        SqliteConversationStore::new(cadred::account_stores::account_db_path(&config_dir, None));
    let rows = MirrorTitleStore::load(&store).await.expect("load");

    assert_eq!(
        rows.len(),
        1,
        "a real boot lost a remembered title — the cache exists so the first roster carries real \
         names, and a daemon that drops it on the way up can never do that"
    );
    assert_eq!(rows[0].session_id, "s-remembered");
    assert_eq!(rows[0].title, "Reverse proxy local relay via frp and Caddy");
    assert_eq!(
        rows[0].updated_at, "2026-08-30T00:00:00.000Z",
        "the row survived as it was written, rather than being deleted and re-derived"
    );

    daemon.stop().await;
    let _ = std::fs::remove_dir_all(&config_dir);
}
