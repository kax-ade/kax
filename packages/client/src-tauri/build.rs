use std::path::Path;

mod core_plugins;

/// `tauri.conf.json` with the CLI's `--config` overlay applied, which is the configuration
/// `tauri-build` itself acts on: the Tauri CLI hands the overlay to cargo as `TAURI_CONFIG`, and
/// `tauri_build::try_build` merges it as a JSON merge patch (RFC 7396). Reading only the file would
/// miss a resource `scripts/tauri.mjs` declares in the overlay — the Claude host's.
fn read_config(manifest_dir: &Path) -> Option<serde_json::Value> {
    let config = std::fs::read_to_string(manifest_dir.join("tauri.conf.json")).ok()?;
    let mut config = serde_json::from_str::<serde_json::Value>(&config).ok()?;
    if let Some(overlay) = std::env::var("TAURI_CONFIG")
        .ok()
        .and_then(|overlay| serde_json::from_str::<serde_json::Value>(&overlay).ok())
    {
        merge_patch(&mut config, &overlay);
    }
    Some(config)
}

/// RFC 7396: objects merge key by key, `null` deletes, anything else replaces.
fn merge_patch(target: &mut serde_json::Value, patch: &serde_json::Value) {
    let serde_json::Value::Object(patch) = patch else {
        *target = patch.clone();
        return;
    };
    if !target.is_object() {
        *target = serde_json::Value::Object(serde_json::Map::new());
    }
    let serde_json::Value::Object(target) = target else {
        return;
    };
    for (key, value) in patch {
        if value.is_null() {
            target.remove(key);
        } else {
            merge_patch(
                target.entry(key.clone()).or_insert(serde_json::Value::Null),
                value,
            );
        }
    }
}

/// Tauri resolves `bundle.resources` even for `cargo test`. A clean checkout intentionally has no
/// packed plugin bundle, so give debug builds the empty directory the bundler needs to proceed;
/// release builds still fail unless `build:sidecar` populated the real resource first.
fn prepare_dev_resource_dirs() {
    if std::env::var_os("CARGO_CFG_DEBUG_ASSERTIONS").is_none() {
        return;
    }
    let Ok(manifest_dir) = std::env::var("CARGO_MANIFEST_DIR") else {
        return;
    };
    let manifest_dir = Path::new(&manifest_dir);
    let Some(config) = read_config(manifest_dir) else {
        return;
    };
    let Some(resources) = config["bundle"]["resources"].as_object() else {
        return;
    };
    for source in resources.keys().filter(|source| source.ends_with('/')) {
        std::fs::create_dir_all(manifest_dir.join(source)).unwrap_or_else(|error| {
            panic!("failed to prepare debug resource directory `{source}`: {error}")
        });
    }
}

/// `bundle.externalBin` ships the native `cadre` binary as a Tauri **sidecar**, which is the only
/// executable `cadre_exec` runs (`src/main.rs`, `src/paths.rs`).
///
/// It inherits the hazard the retired `bundle.resources` engine directory carried (#24: an installer
/// that shipped an empty `engine/`, with nothing failing at build time), one notch sharper — and
/// with no fallback behind it now that the Node engine is gone, so an installer that gets this wrong
/// produces an app that starts and does nothing at all.
///
/// Sharper because `tauri-build` copies every declared sidecar on *every* cargo build — `cargo test`
/// and `tauri dev` included — and a missing source file is a hard error there (`ResourcePathNotFound`
/// out of `ResourcePaths`). Declaring the sidecar with no further care would therefore break
/// `cargo test` in any checkout that has not built the Rust CLI, including `ci.yml`'s `rust` job.
///
/// So the same shape of answer, for the same reasons. A build with debug assertions gets an **empty
/// placeholder** created for it, plus a warning naming the command that fills it: a dev build
/// resolves the repository's own `crates/target/<profile>/cadre` by walking up and never looks
/// beside its own executable (`src/paths.rs`), so the placeholder is never run. A release build must
/// have a **non-empty** sidecar or fail outright — an installer whose `cadre` is a zero-byte file
/// installs, starts and then fails on the first daemon poll, which is #24's silent breakage wearing
/// a different hat, and the placeholder is exactly what would let it through unnoticed.
///
/// Emptiness rather than mere absence is the test for that reason: absence alone would be caught by
/// `tauri-build` itself, and it is the placeholder this function creates that needs catching.
///
/// The name is built the way `tauri_utils::resources::external_binaries` builds it — `-<triple>`,
/// plus `.exe` for a Windows *target* — from cargo's own environment, so a cross-compile is checked
/// against the file its target needs rather than this host's.
fn check_external_bin() {
    let dev = std::env::var_os("CARGO_CFG_DEBUG_ASSERTIONS").is_some();
    let Ok(manifest_dir) = std::env::var("CARGO_MANIFEST_DIR") else {
        return;
    };
    let manifest_dir = Path::new(&manifest_dir);
    let Some(config) = read_config(manifest_dir) else {
        return;
    };
    let Some(binaries) = config["bundle"]["externalBin"].as_array() else {
        return;
    };
    let Ok(triple) = std::env::var("TARGET") else {
        return;
    };
    let windows = std::env::var("CARGO_CFG_TARGET_OS").is_ok_and(|os| os == "windows");
    let exe_suffix = if windows { ".exe" } else { "" };
    for entry in binaries.iter().filter_map(|value| value.as_str()) {
        let name = format!("{entry}-{triple}{exe_suffix}");
        let path = manifest_dir.join(&name);
        let usable = std::fs::metadata(&path).is_ok_and(|meta| meta.len() > 0);
        assert!(
            dev || usable,
            "`{name}` is missing or empty, so this build would package no `{entry}` sidecar and the \
             installed app would have nothing to run. Run \
             `pnpm --filter @cadre/client build:sidecar` first (`tauri build` does it through \
             `beforeBuildCommand`).",
        );
        if usable {
            continue;
        }
        let placed = path
            .parent()
            .is_none_or(|dir| std::fs::create_dir_all(dir).is_ok())
            && (path.exists() || std::fs::write(&path, []).is_ok());
        if placed {
            println!(
                "cargo:warning=`{name}` is empty, so this build bundles no native CLI. \
                 Run `pnpm --filter @cadre/client build:sidecar` before packaging."
            );
        }
    }
}

/// The Claude host's resource directory, `claude-host/`, is declared by `tauri.conf.json`: every
/// installer ships the host, with the owner's approval (#1366). Only a local build that opts out
/// (`CADRE_BUNDLE_CLAUDE_HOST=0`) removes the declaration, through `scripts/tauri.mjs`'s overlay.
///
/// When it is declared, a release build must find a non-empty `claude-host/host.mjs` or fail. This
/// is the guard #1366 asked for: 0.2.20 to 0.2.22 installed apps whose daemon disabled Claude for
/// want of this file, and nothing in the build said so. An empty directory — which the debug branch
/// of [`prepare_dev_resource_dirs`] creates — would let the same thing through again. A debug build
/// is not checked, because a dev app hands the daemon no host path and the daemon finds the
/// checkout's own `packages/claude-host/src/host.mjs` instead.
fn check_claude_host() {
    let dev = std::env::var_os("CARGO_CFG_DEBUG_ASSERTIONS").is_some();
    let Ok(manifest_dir) = std::env::var("CARGO_MANIFEST_DIR") else {
        return;
    };
    let manifest_dir = Path::new(&manifest_dir);
    let Some(config) = read_config(manifest_dir) else {
        return;
    };
    println!("cargo:rerun-if-env-changed=CADRE_UPDATE_FEED_URL");
    let declared = config["bundle"]["resources"]
        .as_object()
        .is_some_and(|resources| {
            resources
                .get("claude-host/")
                .and_then(|target| target.as_str())
                == Some("claude-host/")
        });
    // An **official** build — the release workflow sets the update feed, and no local build does —
    // must ship the host whatever the overlay says. `scripts/tauri.mjs` refuses the env opt-out on
    // such a build, but a `--config` file nulling the entry would remove the declaration without
    // passing through it, and this check would then return early and let #1366 through again.
    // Raised by an independent review.
    let official = std::env::var("CADRE_UPDATE_FEED_URL").is_ok_and(|url| !url.is_empty());
    assert!(
        dev || !official || declared,
        "this is an official build (CADRE_UPDATE_FEED_URL is set) but its effective config does not \
         map `claude-host/` to `claude-host/` in `bundle.resources`, so the installer would ship no \
         Claude host and the daemon would disable Claude (#1366). Remove whatever overlay drops it.",
    );
    if !declared {
        return;
    }
    let host = manifest_dir.join("claude-host").join("host.mjs");
    println!("cargo:rerun-if-changed={}", host.display());
    let usable = std::fs::metadata(&host).is_ok_and(|meta| meta.len() > 0);
    assert!(
        dev || usable,
        "`claude-host/` is declared as a resource but `claude-host/host.mjs` is missing or empty, \
         so this installer would ship no Claude host and the daemon would disable Claude (#1366). \
         Run `pnpm --filter @cadre/client build:sidecar` first (`tauri build` does it through \
         `beforeBuildCommand`). A local build can opt out with `CADRE_BUNDLE_CLAUDE_HOST=0 pnpm \
         --filter @cadre/client tauri build`, which drops the declaration.",
    );
    // No warning for a debug build: a dev app never reads the bundled host (it hands the daemon no
    // path, and the daemon finds the checkout's own `packages/claude-host/src/host.mjs`), so a
    // warning on every `cargo test` would be noise about a file nothing there uses.
}

/// Every installer carries the package-owned core set; providers are embedded in its sidecar.
fn check_core_plugins() {
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR");
    let manifest_dir = Path::new(&manifest_dir);
    println!("cargo:rerun-if-changed=../core-plugin-packages.json");
    println!("cargo:rerun-if-changed=core_plugins.rs");
    println!("cargo:rerun-if-changed=plugin-bundles");
    println!("cargo:rerun-if-env-changed=CADRE_DESKTOP_PACKAGING");
    let packaging = std::env::var("CADRE_DESKTOP_PACKAGING").as_deref() == Ok("1");
    if std::env::var_os("CARGO_CFG_DEBUG_ASSERTIONS").is_some() && !packaging {
        return;
    }
    let config = read_config(manifest_dir).expect("the effective Tauri config is valid JSON");
    core_plugins::verify(manifest_dir, &config).unwrap_or_else(|error| {
        panic!("{error}. Run `pnpm --filter @cadre/client build:sidecar` before packaging.")
    });
}

fn check_dev_origin() {
    println!("cargo:rerun-if-env-changed=CADRE_TAURI_DEV");
    if std::env::var("CADRE_TAURI_DEV").as_deref() != Ok("1") {
        return;
    }
    let dir = std::env::var("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR");
    let config = read_config(Path::new(&dir)).expect("the effective Tauri config is valid JSON");
    let url = config["build"]["devUrl"].as_str();
    assert!(
        matches!(url, Some("http://localhost:3000" | "http://localhost:3000/")),
        "CADRE desktop dev requires http://localhost:3000, the relay's allowed development origin. Remove the build.devUrl override.",
    );
}

fn main() {
    check_dev_origin();
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        let probe = std::env::var_os("CARGO_FEATURE_GODOT_EMBED_PROBE").is_some();
        let mut native = cc::Build::new();
        native.file("src/godot_play/native.m").flag("-fobjc-arc");
        if probe {
            native.define("CADRE_GODOT_EMBED_PROBE", None);
        }
        native.compile("cadre_godot_play");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=QuartzCore");
        println!("cargo:rerun-if-changed=src/godot_play/native.m");
        if probe {
            cc::Build::new()
                .file("examples/godot_embed_probe.m")
                .flag("-fobjc-arc")
                .compile("cadre_godot_probe_input");
            println!("cargo:rerun-if-changed=examples/godot_embed_probe.m");
        }
    }
    prepare_dev_resource_dirs();
    check_external_bin();
    check_claude_host();
    check_core_plugins();
    tauri_build::build()
}
