//! Use the same theme documents and atomic writer as the Tauri desktop client.
use std::path::Path;

#[path = "../../../../packages/client/src-tauri/src/config.rs"]
#[allow(dead_code)] // The native theme action only needs the shared writer.
mod config;

#[cfg(test)]
const BUILTINS: [&str; 4] = [
    include_str!("../../../../packages/client/src/theme/builtins/alaya-lab.json"),
    include_str!("../../../../packages/client/src/theme/builtins/quiet-editorial.json"),
    include_str!("../../../../packages/client/src/theme/builtins/technical-precision.json"),
    include_str!("../../../../packages/client/src/theme/builtins/warm-refined.json"),
];

pub fn list(dir: &Path) -> Result<String, String> {
    serde_json::to_string(&config::list(dir, "themes")?).map_err(|e| e.to_string())
}

pub fn export(dir: &Path, body: &str) -> Result<(), String> {
    let theme: serde_json::Value = serde_json::from_str(body).map_err(|e| e.to_string())?;
    let id = theme["id"].as_str().ok_or("Missing theme id")?;
    if !id
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        || !theme["light"].is_object()
        || !theme["dark"].is_object()
    {
        return Err("Invalid theme".into());
    }
    config::write(dir, &format!("themes/{id}"), body)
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
        let document = BUILTINS
            .iter()
            .find(|s| s.contains(&format!(r#""id": "{id}""#)))
            .unwrap();
        export(path, document).unwrap();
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
    assert!(export(path, r#"{"id":"custom"}"#).is_err());
    assert!(list(path).unwrap().contains("themes/alaya-lab"));
    assert!(export(path, r#"{"id":"../settings","light":{},"dark":{}}"#).is_err());
    assert_eq!(config::read(path, "themes/custom").unwrap().unwrap(), "{}");
}
