//! Native plugin discovery & `.nshpkg` extension package inspection (Phase 6).
//!
//! Kax's daemon plugins run natively in Rust/out-of-process (`kaxd` +
//! `kax-plugin-host`). On the desktop shell side, native UI extensions can ship
//! as signed `.nshpkg` bundles alongside daemon plugins in `<stateDir>/plugins`.
//! This module discovers installed daemon plugin manifests and `.nshpkg` UI
//! packages without touching QuickJS filesystem privileges.

use std::path::Path;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use crate::resolve_state_dir;
mod config;
pub(crate) mod icons;
pub(crate) mod assets;
pub(crate) mod studio;
pub(crate) mod section;
pub(crate) mod sync;
pub(crate) mod blender;
pub(crate) mod spending;
use kax_protocol::generated::{
    ClientCommand, MachinePluginsInstallCmd, MachinePluginsSetEnabledCmd, MachinePluginsUninstallCmd, PluginCall,
    PluginContextRef, PluginInstallRequest,
};

/// The renderer can request only the read-only linkPreview service. Match the raw
/// path before URL normalization so dot segments cannot change the repository.
fn github_target(href: &str) -> Option<String> {
    let path = href.split(['?', '#']).next()?;
    let prefix = "https://github.com/";
    if !path.get(..prefix.len())?.eq_ignore_ascii_case(prefix) {
        return None;
    }
    let tail = &path[prefix.len()..];
    let tail = tail.strip_suffix('/').unwrap_or(tail);
    let mut segments = tail.split('/');
    let (owner, repo, route, id) = (
        segments.next()?,
        segments.next()?,
        segments.next()?,
        segments.next()?,
    );
    let valid = |c: u8| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-');
    if segments.next().is_some()
        || !(1..=39).contains(&owner.len())
        || !owner.bytes().all(valid)
        || !(1..=100).contains(&repo.len())
        || matches!(repo, "." | "..")
        || !repo.bytes().all(|c| valid(c) || c == b'.')
    {
        return None;
    }
    match route {
        "issues" | "pull"
            if (1..=12).contains(&id.len())
                && !id.starts_with('0')
                && id.bytes().all(|c| c.is_ascii_digit()) => {}
        "commit" if (7..=40).contains(&id.len()) && id.bytes().all(|c| c.is_ascii_hexdigit()) => {}
        _ => return None,
    }
    Some(format!("{prefix}{tail}"))
}

pub(crate) fn preview(
    machine_id: String,
    session_id: String,
    href: &str,
) -> Result<(String, ClientCommand), String> {
    let url = github_target(href).ok_or("Invalid preview URL.")?;
    if machine_id.is_empty() || session_id.is_empty() {
        return Err("Missing preview context.".into());
    }
    let id = uuid::Uuid::new_v4().to_string();
    Ok((
        id.clone(),
        ClientCommand::PluginCall(PluginCall {
            r#type: PluginCall::TYPE.into(),
            context: PluginContextRef {
                machine_id,
                session_id: Some(session_id),
                workspace_path: None,
            },
            contribution_id: "kax.github.service".into(),
            plugin_id: "kax.github".into(),
            method: "linkPreview".into(),
            request_id: Some(id),
            params: Some(serde_json::json!({"url":url})),
            instance_id: None,
        }),
    ))
}

#[test]
fn chat_link_preview_strips_secrets_and_refuses_noncanonical_targets() {
    for path in [
        "team/../issues/4",
        "team/repo/commit/fff",
        "a/b/pull/02",
        "a/b/issues/1/files",
    ] {
        assert!(github_target(&format!("https://github.com/{path}")).is_none());
    }
    assert!(github_target("https://me@github.com/a/b/pull/1").is_none());
    let (_, command) = preview(
        "m".into(),
        "s".into(),
        "https://GitHub.com/a/b/commit/abc1234/?secret#hash",
    )
    .unwrap();
    let frame = serde_json::to_value(command).unwrap();
    assert_eq!(
        frame["params"]["url"],
        "https://github.com/a/b/commit/abc1234"
    );
    assert_eq!(frame["context"]["sessionId"], "s");
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PluginSwitch {
    plugin_id: String,
    answering: Option<String>,
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DeleteBroken {
    delete_directory: String,
}

// Same relative package grammar as PluginPackageDirectory on the wire.
// Only the daemon resolves the directory and checks installation ownership.
fn valid_package_directory(value: &str) -> bool {
    value.len() <= 256 && value.split('/').all(|part| {
        part.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            && part.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    })
}

#[test]
fn broken_directory_is_one_relative_uninstall_target() {
    for invalid in ["", "/root", "../demo", "pkg/../file", "a//b", "D:/pkg", r"demo\bad"] {
        assert!(!valid_package_directory(invalid));
    }
    let (_, cmd) = command("worker".into(), r#"{"deleteDirectory":"demo/1.0.0"}"#, false).unwrap();
    let frame = serde_json::to_value(cmd).unwrap();
    assert_eq!(frame["type"], "machine.plugins.uninstall");
    assert_eq!(frame["directory"], "demo/1.0.0");
    assert_eq!(frame["machineId"], "worker");
    assert!(frame.get("pluginId").is_none());
}

pub(crate) fn command(
    machine_id: String,
    raw: &str,
    local: bool,
) -> Result<(String, ClientCommand), String> {
    if machine_id.trim().is_empty() {
        return Err("A machine is required.".into());
    }
    let request_id = uuid::Uuid::new_v4().to_string();
    let cmd = if let Ok(config) = serde_json::from_str::<config::Action>(raw) {
        config.command(machine_id, request_id.clone())?
    } else if let Ok(remove) = serde_json::from_str::<DeleteBroken>(raw) {
        if !valid_package_directory(&remove.delete_directory) {
            return Err("Invalid package directory.".into());
        }
        ClientCommand::MachinePluginsUninstallCmd(MachinePluginsUninstallCmd {
            r#type: MachinePluginsUninstallCmd::TYPE.into(),
            directory: Some(remove.delete_directory),
            machine_id,
            plugin_id: None,
            request_id: request_id.clone(),
        })
    } else if let Ok(answer) = serde_json::from_str::<PluginSwitch>(raw) {
        if answer.plugin_id.trim().is_empty() {
            return Err("Missing plugin id.".into());
        }
        if answer
            .answering
            .as_deref()
            .is_some_and(|q| q.trim().is_empty())
        {
            return Err("Missing permission question.".into());
        }
        ClientCommand::MachinePluginsSetEnabledCmd(MachinePluginsSetEnabledCmd {
            r#type: MachinePluginsSetEnabledCmd::TYPE.into(),
            machine_id,
            plugin_id: answer.plugin_id,
            enabled: answer.enabled,
            answering: answer.answering,
            request_id: Some(request_id.clone()),
            skill: None,
        })
    } else {
        let source: PluginInstallRequest =
            serde_json::from_str(raw).map_err(|_| "Invalid plugin source.")?;
        match &source {
            PluginInstallRequest::PluginInstallSourcePath(path)
                if !local || path.path.is_empty() =>
            {
                return Err("Select a file on this machine.".into());
            }
            PluginInstallRequest::PluginInstallSourceUrl(source) => {
                let url = url::Url::parse(&source.url).map_err(|_| "Invalid package URL.")?;
                if !matches!(url.scheme(), "http" | "https") || source.url.len() > 2048 {
                    return Err("Invalid package URL.".into());
                }
            }
            PluginInstallRequest::PluginInstallSourceRegistry(source) => {
                catalog_url(&source.registry)?;
            }
            _ => {}
        }
        ClientCommand::MachinePluginsInstallCmd(MachinePluginsInstallCmd {
            r#type: MachinePluginsInstallCmd::TYPE.into(),
            machine_id,
            request_id: request_id.clone(),
            source,
        })
    };
    Ok((request_id, cmd))
}

#[test]
fn plugin_switch_does_not_answer_a_permission_question() {
    let (_, cmd) = command(
        "worker".into(),
        r#"{"pluginId":"demo.paint","enabled":false}"#,
        false,
    )
    .unwrap();
    let frame = serde_json::to_value(cmd).unwrap();
    assert_eq!(frame["type"], "machine.plugins.setEnabled");
    assert_eq!(frame["machineId"], "worker");
    assert_eq!(frame["enabled"], false);
    assert!(frame["answering"].is_null());
    assert!(
        command(
            "worker".into(),
            r#"{"pluginId":"demo.paint","answering":"","enabled":true}"#,
            false,
        )
        .is_err()
    );
}

#[test]
fn packages_cannot_read_remote_files_and_answers_bind_the_question() {
    let send = |raw| command("m".into(), raw, false);
    assert!(send(r#"{"kind":"path","path":"a.tgz"}"#).is_err());
    assert!(send(r#"{"kind":"url","url":"file:///a.tgz"}"#).is_err());
    let (id, cmd) =
        send(r#"{"pluginId":"demo.paint","answering":"question","enabled":false}"#).unwrap();
    let frame = serde_json::to_value(cmd).unwrap();
    assert_eq!(frame["machineId"], "m");
    assert_eq!(frame["requestId"], id);
    assert_eq!(frame["answering"], "question");
    assert_eq!(frame["enabled"], false);
}

fn catalog_url(base: &str) -> Result<String, String> {
    let url = url::Url::parse(base).map_err(|_| "Invalid registry URL")?;
    if base.len() > 2048
        || !matches!(url.scheme(), "https" | "http")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Invalid registry URL".into());
    }
    Ok(format!(
        "{}/registry/v1/plugins",
        url.as_str().trim_end_matches('/')
    ))
}

#[test]
fn registry_reads_are_fixed_routes_without_credentials_or_queries() {
    assert_eq!(
        catalog_url("https://registry.invalid/base/").unwrap(),
        "https://registry.invalid/base/registry/v1/plugins"
    );
    for base in [
        "file:///tmp",
        "https://user@registry.invalid",
        "https://registry.invalid?q=1",
        "http://localhost/#bad",
    ] {
        assert!(catalog_url(base).is_err());
    }
}

#[derive(Clone, Debug, Deserialize)]
struct MinimalPluginManifest {
    id: Option<String>,
    name: Option<String>,
    version: Option<String>,
    description: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstalledDaemonPlugin {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: Option<String>,
    pub path: String,
    pub has_native_ui_package: bool,
    pub native_ui_package_path: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstalledNshPackage {
    pub file_name: String,
    pub path: String,
    pub bytes: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativePluginInventory {
    pub plugins_dir: String,
    pub exists: bool,
    pub daemon_packages: Vec<InstalledDaemonPlugin>,
    pub nsh_packages: Vec<InstalledNshPackage>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PackageInspection {
    pub header_recognized: bool,
    pub signature_verified: bool,
    pub path: String,
    pub bytes: u64,
    pub format: String,
    pub note: String,
    pub error: Option<String>,
}

pub(crate) fn scan_plugins_dir(plugins_dir: &Path) -> NativePluginInventory {
    if !plugins_dir.exists() {
        return NativePluginInventory {
            plugins_dir: plugins_dir.to_string_lossy().into_owned(),
            exists: false,
            daemon_packages: Vec::new(),
            nsh_packages: Vec::new(),
        };
    }

    let mut daemon_packages = Vec::new();
    let mut nsh_packages = Vec::new();

    if let Ok(entries) = std::fs::read_dir(plugins_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let file_name = entry.file_name().to_string_lossy().into_owned();
            if path.is_file() && file_name.ends_with(".nshpkg") {
                let bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
                nsh_packages.push(InstalledNshPackage {
                    file_name,
                    path: path.to_string_lossy().into_owned(),
                    bytes,
                });
                continue;
            }
            if !path.is_dir() {
                continue;
            }

            // Look for Kax daemon manifest in `<dir>/manifest.json` or `<dir>/dist/manifest.json`.
            let manifest_path = if path.join("manifest.json").is_file() {
                Some(path.join("manifest.json"))
            } else if path.join("dist").join("manifest.json").is_file() {
                Some(path.join("dist").join("manifest.json"))
            } else {
                None
            };

            let ui_pkg = find_nshpkg_in_dir(&path);

            if let Some(mpath) = manifest_path {
                if let Ok(raw) = std::fs::read_to_string(&mpath) {
                    if let Ok(parsed) = serde_json::from_str::<MinimalPluginManifest>(&raw) {
                        let id = parsed.id.unwrap_or_else(|| file_name.clone());
                        let name = parsed.name.unwrap_or_else(|| id.clone());
                        let version = parsed.version.unwrap_or_else(|| "0.0.0".to_owned());
                        daemon_packages.push(InstalledDaemonPlugin {
                            id,
                            name,
                            version,
                            description: parsed.description,
                            path: path.to_string_lossy().into_owned(),
                            has_native_ui_package: ui_pkg.is_some(),
                            native_ui_package_path: ui_pkg
                                .as_ref()
                                .map(|p| p.to_string_lossy().into_owned()),
                        });
                    }
                }
            } else if let Some(pkg_path) = ui_pkg {
                let bytes = std::fs::metadata(&pkg_path).map(|m| m.len()).unwrap_or(0);
                let pkg_name = pkg_path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or(file_name);
                nsh_packages.push(InstalledNshPackage {
                    file_name: pkg_name,
                    path: pkg_path.to_string_lossy().into_owned(),
                    bytes,
                });
            }
        }
    }

    daemon_packages.sort_by(|a, b| a.id.cmp(&b.id));
    nsh_packages.sort_by(|a, b| a.file_name.cmp(&b.file_name));

    NativePluginInventory {
        plugins_dir: plugins_dir.to_string_lossy().into_owned(),
        exists: true,
        daemon_packages,
        nsh_packages,
    }
}

fn find_nshpkg_in_dir(dir: &Path) -> Option<std::path::PathBuf> {
    let candidates = [dir.to_path_buf(), dir.join("ui"), dir.join("dist")];
    for candidate in candidates {
        if let Ok(entries) = std::fs::read_dir(candidate) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_file()
                    && p.extension()
                        .and_then(|e| e.to_str())
                        .is_some_and(|e| e.eq_ignore_ascii_case("nshpkg"))
                {
                    return Some(p);
                }
            }
        }
    }
    None
}

pub(crate) fn inspect_nshpkg_file(path: &Path) -> PackageInspection {
    let path_str = path.to_string_lossy().into_owned();
    let note =
        "Header-only inspection; run `nsh verify` for Ed25519 signature verification.".to_owned();
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(err) => {
            return PackageInspection {
                header_recognized: false,
                signature_verified: false,
                path: path_str,
                bytes: 0,
                format: "unknown".to_owned(),
                note,
                error: Some(format!("failed to read package: {err}")),
            };
        }
    };

    if bytes.len() < 4 {
        return PackageInspection {
            header_recognized: false,
            signature_verified: false,
            path: path_str,
            bytes: bytes.len() as u64,
            format: "truncated".to_owned(),
            note,
            error: Some("package file is smaller than minimum header size".to_owned()),
        };
    }

    let (header_recognized, format, error) = if bytes.starts_with(b"NSHP") {
        (true, "nshpkg-v1".to_owned(), None)
    } else if bytes.starts_with(&[0x50, 0x4B, 0x03, 0x04]) {
        (true, "zip-container".to_owned(), None)
    } else if bytes.starts_with(&[0x1F, 0x8B]) {
        (true, "gzip-archive".to_owned(), None)
    } else {
        (
            false,
            "unknown".to_owned(),
            Some("unrecognized .nshpkg archive header".to_owned()),
        )
    };

    PackageInspection {
        header_recognized,
        signature_verified: false,
        path: path_str,
        bytes: bytes.len() as u64,
        format,
        note,
        error,
    }
}

/// Discovery & inspection of local Kax plugin packages and native `.nshpkg` UI extensions.
#[module]
pub struct NativePlugins;

#[module]
impl NativePlugins {
    /// Canonical GitHub item URL without query or fragment, or null for ordinary links.
    pub fn github_target(href: String) -> Option<String> {
        github_target(&href)
    }

    /// Read the chosen registry's public catalog without credentials or redirects.
    pub async fn catalog(base: String) -> Result<String, String> {
        download_document(catalog_url(&base)?).await
    }

    /// Fetch only the configured registry's icon route, without credentials.
    pub async fn catalog_icon(base: String, plugin_id: String) -> Option<String> {
        icons::catalog(&base, &plugin_id).await
    }

    /// Read a specific release from the selected registry before confirmation.
    pub async fn catalog_version(
        base: String,
        plugin_id: String,
        version: String,
    ) -> Result<String, String> {
        let mut url = url::Url::parse(&catalog_url(&base)?).map_err(|_| "Invalid registry URL")?;
        for part in [&plugin_id, &version] {
            if matches!(part.as_str(), "" | "." | "..")
                || !part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-+".contains(&b))
            {
                return Err("Invalid package or version.".into());
            }
        }
        url.path_segments_mut()
            .map_err(|_| "Invalid registry URL")?
            .extend([plugin_id.as_str(), "versions", version.as_str()]);
        download_document(url.into()).await
    }

    /// Choose a package for the local machine without reading its contents.
    pub async fn pick_archive() -> Option<String> {
        let file = rfd::AsyncFileDialog::new()
            .add_filter("Plugin archive", &["tgz", "gz"])
            .pick_file()
            .await?;
        file.path().to_str().map(str::to_owned)
    }

    /// Scans `<stateDir>/plugins` for daemon manifests and `.nshpkg` UI extension bundles.
    pub fn list_installed_packages(state_dir: Option<String>) -> String {
        let dir = resolve_state_dir(state_dir.as_deref()).join("plugins");
        let inventory = scan_plugins_dir(&dir);
        serde_json::to_string(&inventory).unwrap_or_else(|_| "{}".to_owned())
    }
    /// Inspects a `.nshpkg` archive header and size without executing it.
    pub fn inspect_package(path: String) -> String {
        let inspection = inspect_nshpkg_file(Path::new(&path));
        serde_json::to_string(&inspection).unwrap_or_else(|_| "{}".to_owned())
    }
}

async fn download_document(url: String) -> Result<String, String> {
    use kaxd::http::{DaemonHttpTransport, DownloadLimits};
    let limits = DownloadLimits {
        max_bytes: 4 * 1024 * 1024,
        timeout: std::time::Duration::from_secs(10),
    };
    let bytes = DaemonHttpTransport::new()
        .download(&url, limits)
        .await
        .map_err(|e| e.to_string())?;
    // Empty input, like any other invalid JSON, is a malformed catalog, not a network error.
    Ok(String::from_utf8(bytes).unwrap_or_default())
}
