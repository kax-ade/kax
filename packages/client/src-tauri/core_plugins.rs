use std::path::Path;

/// Check the packaged resources, independently of the JS packer and any Tauri config overlay.
pub fn verify(manifest_dir: &Path, config: &serde_json::Value) -> Result<(), String> {
    if config["bundle"]["resources"]["plugin-bundles/"].as_str() != Some("plugin-bundles/") {
        return Err(
            "every desktop app must map plugin-bundles/ to plugin-bundles/ in bundle.resources"
                .into(),
        );
    }
    // Startup defaults and both packaging checks consume the same package-owned core set.
    // The provider packages are embedded in the daemon binary itself.
    let ids: Vec<String> = serde_json::from_str(include_str!("../core-plugin-packages.json"))
        .expect("the core plugin package list is valid JSON");
    for id in ids {
        let package = manifest_dir.join("plugin-bundles").join(&id);
        let manifest = std::fs::read_to_string(package.join("manifest.json")).map_err(|error| {
            format!("core plugin {id} is missing its bundled manifest: {error}")
        })?;
        let manifest: serde_json::Value = serde_json::from_str(&manifest).map_err(|error| {
            format!("core plugin {id} has an invalid bundled manifest: {error}")
        })?;
        if manifest["id"].as_str() != Some(&id) {
            return Err(format!(
                "core plugin {id} has a different id in its bundled manifest"
            ));
        }
        let contributions = manifest["contributions"]
            .as_array()
            .ok_or_else(|| format!("core plugin {id} has no bundled contributions array"))?;
        for contribution in contributions {
            let kind = contribution["kind"].as_str();
            let needs_entry = matches!(
                kind,
                Some("editor" | "widget" | "panelSection" | "panelView")
            ) || (kind == Some("service")
                && contribution["runtime"].as_str().unwrap_or("node") == "node");
            let entry = match contribution.get("entry") {
                Some(serde_json::Value::String(entry)) if !entry.is_empty() => Some(entry),
                None if !needs_entry => None,
                _ => {
                    return Err(format!(
                        "core plugin {id} has a missing or invalid contribution entry"
                    ))
                }
            };
            if let Some(entry) = entry {
                let usable = std::fs::metadata(package.join(entry))
                    .is_ok_and(|metadata| metadata.is_file() && metadata.len() > 0);
                if !usable {
                    return Err(format!("core plugin {id} is missing bundled file {entry}"));
                }
            }
        }
    }
    Ok(())
}
