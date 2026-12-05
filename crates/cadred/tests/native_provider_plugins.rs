//! End-to-end integration tests for native Rust agent-provider plugins
//! (`cadre.claude`, `cadre.codex`, `cadre.gemini`, and third-party native providers).

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;

use cadre_adapter::types::{AdapterCapabilities, AgentAdapter as _};
use cadre_protocol::generated::{SessionMode, Vendor};
use cadre_provider_host::WorkerAdapter;
use cadred::adapters::{
    create_adapter_registry, registrations_with_roots, resolve_provider_worker_executable,
};
use cadred::node_runtime::{Downloader, NodeRuntimeStore};
use cadred::plugins::install::{
    current_platform, record_installed, InstallDeps, InstallSource, MAX_ARCHIVE_BYTES,
};
use cadred::plugins::packages::{daemon_version, load_roster, PackageRoots};
use cadred::plugins::unpack::MAX_UNPACKED_BYTES;
use cadred::plugins::PluginsShared;
use serde_json::json;

struct UnusedDownloader;

#[async_trait::async_trait]
impl Downloader for UnusedDownloader {
    async fn fetch(&self, _url: &str, _max_bytes: usize) -> Result<Vec<u8>, std::io::Error> {
        Err(std::io::Error::other("unused in local path install test"))
    }
}

fn target_debug_dir() -> PathBuf {
    let mut dir = std::env::current_exe().expect("current test exe");
    dir.pop();
    if dir.file_name().and_then(|s| s.to_str()) == Some("deps") {
        dir.pop();
    }
    dir
}

fn provider_binary_path(stem: &str) -> PathBuf {
    let file_name = format!("{stem}{}", std::env::consts::EXE_SUFFIX);
    let debug_dir = target_debug_dir();
    let direct = debug_dir.join(&file_name);
    if direct.is_file() {
        return direct;
    }
    for ancestor in debug_dir.ancestors().take(6) {
        let plugins_dir = ancestor.join("plugins");
        if !plugins_dir.join("Cargo.toml").is_file() {
            continue;
        }
        for profile in ["debug", "release"] {
            let candidate = plugins_dir.join("target").join(profile).join(&file_name);
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    direct
}

fn temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "cadre-native-providers-{label}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn write_tar_gz(archive_path: &Path, entries: &[(&str, &[u8])]) {
    let file = std::fs::File::create(archive_path).expect("create archive");
    let enc = flate2::write::GzEncoder::new(file, flate2::Compression::default());
    let mut tar = tar::Builder::new(enc);
    for (name, bytes) in entries {
        let mut header = tar::Header::new_gnu();
        header.set_size(bytes.len() as u64);
        header.set_mode(0o755);
        header.set_cksum();
        tar.append_data(&mut header, *name, *bytes)
            .expect("append tar entry");
    }
    let enc = tar.into_inner().expect("finish tar");
    enc.finish().expect("finish gzip");
}

fn test_roots(state_dir: &Path) -> PackageRoots {
    PackageRoots {
        bundled: None,
        builtin: Some(cadred::paths::builtin_plugins_dir(state_dir)),
        state_dir: state_dir.to_path_buf(),
    }
}

fn test_manager() -> cadre_daemon::SessionManager {
    let registry = Arc::new(create_adapter_registry());
    cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(registry))
}

fn test_install_deps(state_dir: &Path, manager: cadre_daemon::SessionManager) -> InstallDeps {
    let http = Arc::new(cadred::http::DaemonHttpTransport::new());
    let node_runtime = Arc::new(NodeRuntimeStore::new(state_dir, http));
    InstallDeps {
        downloader: Arc::new(UnusedDownloader),
        authorizer: Arc::new(move || {
            let fs = Arc::new(cadre_fs::FsAuthorizer::new(
                cadre_fs::FsRootSources::new().build(),
                Arc::new(|_: &cadre_fs::FsRequester| None),
            ));
            cadred::asset_studio::StudioAuthorizer::new(
                Arc::new(cadred::asset_studio::ManagerSessions(manager.clone())),
                fs,
            )
        }),
        node_runtime,
        platform: current_platform(),
        max_archive_bytes: MAX_ARCHIVE_BYTES,
        max_unpacked_bytes: MAX_UNPACKED_BYTES,
        write_index: Arc::new(record_installed),
    }
}

#[tokio::test]
async fn all_three_native_provider_binaries_resolve_and_probe_cleanly() {
    let cases = [
        (Vendor::Claude, "claude", "cadre-provider-claude"),
        (Vendor::Codex, "codex-app-server", "cadre-provider-codex"),
        (Vendor::Gemini, "gemini-acp", "cadre-provider-gemini"),
    ];

    for (vendor, adapter_id, stem) in cases {
        let resolved = resolve_provider_worker_executable(vendor, None)
            .unwrap_or_else(|err| panic!("expected sibling binary for {vendor:?}: {err}"));
        assert!(
            resolved.is_file(),
            "resolved path {} is not a file",
            resolved.display()
        );
        assert_eq!(
            resolved.file_stem().and_then(|s| s.to_str()),
            Some(stem),
            "unexpected binary stem for {vendor:?}"
        );

        // 1. CLI `--probe-json` fast-path.
        let output = cadre_process::command(&resolved)
            .arg("--probe-json")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .unwrap_or_else(|err| panic!("failed to run {stem} --probe-json: {err}"));
        assert!(
            output.status.success(),
            "{stem} --probe-json failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let cli_probe: serde_json::Value =
            serde_json::from_slice(&output.stdout).unwrap_or_else(|err| {
                panic!(
                    "{stem} --probe-json returned invalid JSON ({err}): {}",
                    String::from_utf8_lossy(&output.stdout)
                )
            });
        let cli_available = cli_probe["available"]
            .as_bool()
            .expect("probe JSON has boolean `available`");
        let cli_executable = cli_probe["executable"].as_str().map(str::to_owned);

        // 2. `WorkerAdapter::new_builtin` agrees with `--probe-json` on availability & executable.
        let exe_for_resolver = resolved.clone();
        let adapter = WorkerAdapter::new_builtin(
            adapter_id,
            vendor,
            AdapterCapabilities {
                mode: Some(SessionMode::Sdk),
                interactive_approvals: true,
            },
            Arc::new(move || Ok(exe_for_resolver.clone())),
        );
        let adapter_available = matches!(
            adapter.probe(),
            Some(cadre_adapter::availability::AdapterAvailability::Available)
        );
        assert_eq!(
            adapter_available, cli_available,
            "{stem}: WorkerAdapter::probe disagreed with --probe-json"
        );
        let adapter_exe = adapter.executable().and_then(Result::ok);
        assert_eq!(
            adapter_exe, cli_executable,
            "{stem}: WorkerAdapter::executable disagreed with --probe-json"
        );
    }
}

#[tokio::test]
async fn installed_native_gemini_package_shadows_sibling_binary() {
    let dir = temp_dir("shadow-gemini");
    let state_dir = dir.join("state");
    std::fs::create_dir_all(&state_dir).unwrap();

    let gemini_bin = provider_binary_path("cadre-provider-gemini");
    assert!(
        gemini_bin.is_file(),
        "build cadre-provider-gemini before running this test: {}",
        gemini_bin.display()
    );
    let bin_bytes = std::fs::read(&gemini_bin).expect("read gemini worker binary");
    let bin_entry = format!("bin/cadre-provider-gemini{}", std::env::consts::EXE_SUFFIX);

    let mut manifest: serde_json::Value = serde_json::from_str(include_str!(
        "../../../packages/protocol/schema/generated/provider-plugins/gemini.json"
    ))
    .expect("parse generated gemini manifest");
    manifest["version"] = json!("9.9.9");
    let manifest_bytes = serde_json::to_vec_pretty(&manifest).unwrap();

    let archive = dir.join("cadre.gemini-9.9.9.tgz");
    write_tar_gz(
        &archive,
        &[("manifest.json", &manifest_bytes), (&bin_entry, &bin_bytes)],
    );

    let roots = test_roots(&state_dir);
    let manager = test_manager();
    let shared = Arc::new(PluginsShared::with_roots(roots.clone(), manager.clone()));
    let outcome = shared
        .install(
            InstallSource::Path(archive),
            &test_install_deps(&state_dir, manager),
        )
        .await
        .expect("install native cadre.gemini package");
    assert_eq!(outcome.plugin_id, "cadre.gemini");
    assert_eq!(outcome.version, "9.9.9");

    // Resolution must now return the installed package's binary under `state_dir/plugins/...`.
    let resolved = resolve_provider_worker_executable(Vendor::Gemini, Some(&roots))
        .expect("resolve installed gemini binary");
    let canonical_state = std::fs::canonicalize(&state_dir).unwrap();
    assert!(
        resolved.starts_with(&canonical_state),
        "expected installed binary under {}, got {}",
        canonical_state.display(),
        resolved.display()
    );
    assert!(resolved.is_file());

    // Adapter built with these roots probes through the installed binary cleanly.
    let adapters = registrations_with_roots(None, None, Some(roots));
    let gemini = adapters
        .iter()
        .find(|a| cadre_daemon::AgentAdapter::vendor(*a) == Vendor::Gemini)
        .expect("gemini adapter registered");
    let probe = cadre_daemon::AgentAdapter::probe(gemini);
    assert!(probe.is_some());

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn third_party_native_provider_package_installs_and_loads_cleanly() {
    let dir = temp_dir("third-party-native");
    let state_dir = dir.join("state");
    std::fs::create_dir_all(&state_dir).unwrap();

    let gemini_bin = provider_binary_path("cadre-provider-gemini");
    let bin_bytes = std::fs::read(&gemini_bin).expect("read sample native binary");
    let bin_entry = format!("bin/acme-worker{}", std::env::consts::EXE_SUFFIX);

    let manifest = json!({
        "id": "acme.custom",
        "name": "Acme Custom Agent",
        "version": "1.0.0",
        "engines": { "cadre": ">=0.2.0" },
        "description": "Custom native Rust agent provider",
        "permissions": [],
        "contributions": [
            {
                "kind": "agentProvider",
                "id": "acme.custom.provider",
                "version": "^1.0.0",
                "provider": {
                    "providerId": "acme.custom.agent",
                    "label": "Acme",
                    "productName": "Acme CLI",
                    "experimental": true,
                    "newChat": true,
                    "drivers": [
                        {
                            "id": "acme-acp",
                            "kind": "session",
                            "mode": "acp",
                            "enabled": true,
                            "runtime": "native",
                            "entry": "bin/acme-worker"
                        }
                    ],
                    "executable": {
                        "command": "acme",
                        "envVar": "ACME_BIN"
                    },
                    "installUrl": "https://example.com/acme",
                    "loginCommand": "acme",
                    "endpointEnv": "ACME_BASE_URL",
                    "capabilities": {
                        "setsModel": false,
                        "requeriesMcp": false,
                        "planMode": false,
                        "autoApproval": false,
                        "branching": false,
                        "forkNeedsSameFolder": false,
                        "rewindCaveat": false,
                        "readsSettingsFile": false,
                        "appServerRestart": false,
                        "promptEnhancement": false
                    },
                    "models": {
                        "aliases": {},
                        "longContext": []
                    }
                }
            }
        ]
    });
    let manifest_bytes = serde_json::to_vec_pretty(&manifest).unwrap();

    let archive = dir.join("acme.custom-1.0.0.tgz");
    write_tar_gz(
        &archive,
        &[("manifest.json", &manifest_bytes), (&bin_entry, &bin_bytes)],
    );

    let roots = test_roots(&state_dir);
    let manager = test_manager();
    let shared = Arc::new(PluginsShared::with_roots(roots.clone(), manager.clone()));
    let outcome = shared
        .install(
            InstallSource::Path(archive),
            &test_install_deps(&state_dir, manager),
        )
        .await
        .expect("install third-party native agentProvider package");
    assert_eq!(outcome.plugin_id, "acme.custom");

    let roster = load_roster(&roots, &daemon_version());
    let pkg = roster
        .packages
        .get("acme.custom")
        .expect("acme.custom loaded in roster");
    let exe = pkg
        .native_driver_executable("acme-acp")
        .expect("native driver executable resolved");
    assert!(exe.is_file());
    let canonical_state = std::fs::canonicalize(&state_dir).unwrap();
    assert!(exe.starts_with(&canonical_state));

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn manifest_only_builtin_provider_install_without_binary_is_refused() {
    let dir = temp_dir("manifest-only-refused");
    let state_dir = dir.join("state");
    std::fs::create_dir_all(&state_dir).unwrap();

    let mut manifest: serde_json::Value = serde_json::from_str(include_str!(
        "../../../packages/protocol/schema/generated/provider-plugins/gemini.json"
    ))
    .expect("parse generated gemini manifest");
    manifest["version"] = json!("9.9.9");
    let manifest_bytes = serde_json::to_vec_pretty(&manifest).unwrap();

    // Archive intentionally omits `bin/cadre-provider-gemini[.exe]`.
    let archive = dir.join("cadre.gemini-missing-bin.tgz");
    write_tar_gz(&archive, &[("manifest.json", &manifest_bytes)]);

    let roots = test_roots(&state_dir);
    let manager = test_manager();
    let shared = Arc::new(PluginsShared::with_roots(roots, manager.clone()));
    let err = shared
        .install(
            InstallSource::Path(archive),
            &test_install_deps(&state_dir, manager),
        )
        .await
        .expect_err("manifest-only native provider archive must be refused");
    assert!(
        err.contains("cadre-provider-gemini") || err.contains("missing") || err.contains("bin/"),
        "unexpected refusal error: {err}"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn mismatched_builtin_provider_driver_id_is_refused() {
    let dir = temp_dir("mismatched-driver-id");
    let state_dir = dir.join("state");
    std::fs::create_dir_all(&state_dir).unwrap();

    let gemini_bin = provider_binary_path("cadre-provider-gemini");
    let bin_bytes = std::fs::read(&gemini_bin).expect("read gemini worker binary");
    let bin_entry = format!("bin/bogus-worker{}", std::env::consts::EXE_SUFFIX);

    let mut manifest: serde_json::Value = serde_json::from_str(include_str!(
        "../../../packages/protocol/schema/generated/provider-plugins/gemini.json"
    ))
    .expect("parse generated gemini manifest");
    manifest["version"] = json!("9.9.9");
    manifest["contributions"][0]["provider"]["drivers"][0]["id"] = json!("not-gemini-acp");
    manifest["contributions"][0]["provider"]["drivers"][0]["entry"] = json!("bin/bogus-worker");
    let manifest_bytes = serde_json::to_vec_pretty(&manifest).unwrap();

    let archive = dir.join("cadre.gemini-wrong-driver.tgz");
    write_tar_gz(
        &archive,
        &[("manifest.json", &manifest_bytes), (&bin_entry, &bin_bytes)],
    );

    let roots = test_roots(&state_dir);
    let manager = test_manager();
    let shared = Arc::new(PluginsShared::with_roots(roots, manager.clone()));
    let err = shared
        .install(
            InstallSource::Path(archive),
            &test_install_deps(&state_dir, manager),
        )
        .await
        .expect_err("built-in provider with mismatched driver ID must be refused");
    assert!(
        err.contains("canonical native session driver"),
        "unexpected refusal error: {err}"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn symlinked_native_driver_escaping_package_is_refused() {
    let dir = temp_dir("symlink-escape");
    let pkg_dir = dir.join("pkg");
    let bin_dir = pkg_dir.join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();

    // Target executable placed outside the package directory.
    let outside = dir.join(format!("outside{}", std::env::consts::EXE_SUFFIX));
    std::fs::write(&outside, b"not inside pkg").unwrap();

    let link_path = bin_dir.join(format!(
        "cadre-provider-gemini{}",
        std::env::consts::EXE_SUFFIX
    ));
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(&outside, &link_path).is_ok();
    #[cfg(windows)]
    let linked = std::os::windows::fs::symlink_file(&outside, &link_path).is_ok();

    if linked {
        let mut manifest: serde_json::Value = serde_json::from_str(include_str!(
            "../../../packages/protocol/schema/generated/provider-plugins/gemini.json"
        ))
        .expect("parse generated gemini manifest");
        manifest["version"] = json!("9.9.9");
        std::fs::write(
            pkg_dir.join("manifest.json"),
            serde_json::to_vec_pretty(&manifest).unwrap(),
        )
        .unwrap();

        let roots = PackageRoots {
            bundled: Some(dir.clone()),
            builtin: None,
            state_dir: dir.join("state"),
        };
        let roster = load_roster(&roots, &daemon_version());
        assert!(
            !roster.packages.contains_key("cadre.gemini"),
            "symlinked native binary outside package must not load"
        );
        assert!(
            roster
                .broken
                .iter()
                .any(|b| b.reason.contains("resolves outside the package")),
            "expected escape refusal in broken list, got: {:?}",
            roster.broken
        );
    }

    let _ = std::fs::remove_dir_all(&dir);
}
