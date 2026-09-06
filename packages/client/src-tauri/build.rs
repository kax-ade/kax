use std::path::Path;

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
    let Ok(config) = std::fs::read_to_string(manifest_dir.join("tauri.conf.json")) else {
        return;
    };
    let Ok(config) = serde_json::from_str::<serde_json::Value>(&config) else {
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
    let Ok(config) = std::fs::read_to_string(manifest_dir.join("tauri.conf.json")) else {
        return;
    };
    let Ok(config) = serde_json::from_str::<serde_json::Value>(&config) else {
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

fn main() {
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
    tauri_build::build()
}
