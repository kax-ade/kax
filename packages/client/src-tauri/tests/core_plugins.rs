#[path = "../core_plugins.rs"]
mod core_plugins;

use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let root = std::env::temp_dir().join(format!(
            "cadre-core-bundles-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&root).unwrap();
        let fixture = Self(root);
        for id in ["cadre.core", "cadre.git-panel", "cadre.github"] {
            fixture.write(
                id,
                "manifest.json",
                &json!({
                    "id": id,
                    "contributions": [{ "kind": "panelSection", "entry": "frame/main.html" }]
                })
                .to_string(),
            );
            fixture.write(id, "frame/main.html", "<html></html>");
        }
        fixture
    }

    fn write(&self, id: &str, name: &str, contents: &str) {
        let path = self.0.join("plugin-bundles").join(id).join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, contents).unwrap();
    }

    fn config() -> Value {
        json!({ "bundle": { "resources": { "plugin-bundles/": "plugin-bundles/" } } })
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn complete_core_bundle_passes_without_optional_plugins() {
    let fixture = Fixture::new();
    assert_eq!(core_plugins::verify(&fixture.0, &Fixture::config()), Ok(()));
}

#[test]
fn every_core_package_is_required() {
    for id in ["cadre.core", "cadre.git-panel", "cadre.github"] {
        let fixture = Fixture::new();
        std::fs::remove_dir_all(fixture.0.join("plugin-bundles").join(id)).unwrap();
        let error = core_plugins::verify(&fixture.0, &Fixture::config()).unwrap_err();
        assert!(error.contains(id), "{error}");
    }
}

#[test]
fn resource_overlay_cannot_drop_or_remap_the_core_bundle() {
    let fixture = Fixture::new();
    for resources in [json!({}), json!({ "plugin-bundles/": "other/" })] {
        let config = json!({ "bundle": { "resources": resources } });
        assert!(core_plugins::verify(&fixture.0, &config).is_err());
    }
}

#[test]
fn malformed_or_misidentified_core_manifest_is_refused() {
    let fixture = Fixture::new();
    for contents in [
        "{",
        "{}",
        r#"{"id":"other","contributions":[]}"#,
        r#"{"id":"cadre.core","contributions":null}"#,
    ] {
        fixture.write("cadre.core", "manifest.json", contents);
        assert!(core_plugins::verify(&fixture.0, &Fixture::config()).is_err());
    }
}

#[test]
fn a_manifest_without_its_frame_or_service_is_refused() {
    let fixture = Fixture::new();
    std::fs::remove_file(fixture.0.join("plugin-bundles/cadre.core/frame/main.html")).unwrap();
    assert!(core_plugins::verify(&fixture.0, &Fixture::config()).is_err());
    fixture.write("cadre.core", "frame/main.html", "");
    assert!(core_plugins::verify(&fixture.0, &Fixture::config()).is_err());
    fixture.write("cadre.core", "frame/main.html", "<html></html>");
    fixture.write(
        "cadre.git-panel",
        "manifest.json",
        &json!({
            "id": "cadre.git-panel",
            "contributions": [{ "kind": "service", "entry": "service/service.mjs" }]
        })
        .to_string(),
    );
    assert!(core_plugins::verify(&fixture.0, &Fixture::config()).is_err());
}

#[test]
fn file_bearing_contributions_require_an_entry() {
    let fixture = Fixture::new();
    for kind in ["editor", "widget", "panelSection", "panelView", "service"] {
        for entry in [None, Some(json!(null)), Some(json!(7)), Some(json!(""))] {
            let mut contribution = json!({ "kind": kind, "runtime": "node" });
            if let Some(entry) = entry {
                contribution["entry"] = entry;
            }
            fixture.write(
                "cadre.core",
                "manifest.json",
                &json!({
                    "id": "cadre.core", "contributions": [contribution]
                })
                .to_string(),
            );
            assert!(core_plugins::verify(&fixture.0, &Fixture::config()).is_err());
        }
    }
}

#[test]
fn host_backed_services_need_no_entry() {
    let fixture = Fixture::new();
    for runtime in ["native", "daemon"] {
        fixture.write(
            "cadre.github",
            "manifest.json",
            &json!({
                "id": "cadre.github", "contributions": [{ "kind": "service", "runtime": runtime }]
            })
            .to_string(),
        );
        assert_eq!(core_plugins::verify(&fixture.0, &Fixture::config()), Ok(()));
    }
}
