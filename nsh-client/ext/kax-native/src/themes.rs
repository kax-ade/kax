//! Use the same theme documents and atomic writer as the Tauri desktop client.
use std::path::Path;

#[path = "../../../../packages/client/src-tauri/src/config.rs"]
#[allow(dead_code)] // The native theme action only needs the shared writer.
mod config;

const BUILTINS: [&str; 4] = [
    include_str!("../../../../packages/client/src/theme/builtins/alaya-lab.json"),
    include_str!("../../../../packages/client/src/theme/builtins/quiet-editorial.json"),
    include_str!("../../../../packages/client/src/theme/builtins/technical-precision.json"),
    include_str!("../../../../packages/client/src/theme/builtins/warm-refined.json"),
];

pub fn export(dir: &Path, id: &str) -> Result<(), String> {
    for document in BUILTINS {
        let theme: serde_json::Value = serde_json::from_str(document).map_err(|e| e.to_string())?;
        if theme["id"].as_str() == Some(id) {
            return config::write(dir, &format!("themes/{id}"), document);
        }
    }
    Err("Unknown theme".to_string())
}

#[test]
fn export_replaces_only_the_selected_theme() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path();
    config::write(path, "themes/alaya-lab", "{}").unwrap();
    config::write(path, "themes/custom", "{}").unwrap();
    for id in [
        "alaya-lab",
        "quiet-editorial",
        "technical-precision",
        "warm-refined",
    ] {
        export(path, id).unwrap();
        let contents = config::read(path, &format!("themes/{id}"))
            .unwrap()
            .unwrap();
        let theme: serde_json::Value = serde_json::from_str(&contents).unwrap();
        assert_eq!(theme["id"], id);
        assert!(theme["dark"]["accent"].is_string());
        assert!(theme["light"]["accent"].is_string());
    }
    let theme: serde_json::Value =
        serde_json::from_str(&config::read(path, "themes/alaya-lab").unwrap().unwrap()).unwrap();
    assert_eq!(theme["fonts"]["display"], "Geologica");
    assert_eq!(theme["weights"]["medium"], 450);
    assert!(export(path, "custom").is_err());
    assert!(export(path, "../settings").is_err());
    assert_eq!(config::read(path, "themes/custom").unwrap().unwrap(), "{}");
}
