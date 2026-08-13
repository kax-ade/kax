use std::path::Path;

/// `bundle.resources` ships the packaged engine (bundled-daemon design §6), and `tauri-build`
/// copies every declared resource on *every* cargo build — `cargo test` and `tauri dev` included.
/// A missing source directory is a hard error there, yet the engine bundle is a packaging step
/// (`pnpm --filter cadre build:engine`) that a contributor running the app from a checkout has no
/// reason to run: a dev build resolves the repository's own `packages/cli/dist/bin.js` and never
/// looks at the packaged copy (`src/paths.rs`).
///
/// So a build with debug assertions gets the empty directory created for it, plus a warning naming
/// the command that fills it, and a release build gets the opposite treatment: it must have a
/// **non-empty** engine directory or fail. Both halves matter. Tauri walks a resource directory and
/// reports no error when it finds nothing in it, so the empty directory a debug build leaves behind
/// would otherwise let a later release build produce an installer with an empty `engine/` — the
/// silent breakage this whole file exists to prevent, reintroduced by its own workaround.
///
/// `CARGO_CFG_DEBUG_ASSERTIONS` is the gate rather than `PROFILE` because it is the *same* flag the
/// app itself keys on: `main.rs` picks dev mode with `cfg!(debug_assertions)`. A build that gets the
/// empty directory is by construction a build whose app will never look inside it.
///
/// The paths come from `tauri.conf.json` rather than being repeated here — one place decides where
/// the engine is bundled from, and `src/paths.rs`'s tests hold it to what the app opens.
fn check_resource_dirs() {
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
    let Some(resources) = config["bundle"]["resources"].as_object() else {
        return;
    };
    for source in resources.keys() {
        // Only plain directory sources are handled: a glob is matched rather than walked, and a
        // missing *file* resource stays the hard error it should be rather than becoming a
        // directory of that name which the bundler would silently walk and find empty.
        let source_path = manifest_dir.join(source);
        if source.contains('*') || source_path.extension().is_some() {
            continue;
        }
        if !source_path.exists() {
            // Absent: tauri-build's own `resource path ... doesn't exist` is the better error, so a
            // release build is left to it.
            if dev && std::fs::create_dir_all(&source_path).is_ok() {
                println!(
                    "cargo:warning=`{source}` is empty, so this build bundles no engine. \
                     Run `pnpm --filter cadre build:engine` before packaging."
                );
            }
            continue;
        }
        let empty = std::fs::read_dir(&source_path)
            .map(|mut entries| entries.next().is_none())
            .unwrap_or(false);
        assert!(
            dev || !empty,
            "`{source}` is empty, so this build would package no engine and the installed app \
             would find nothing to run. Run `pnpm --filter cadre build:engine` first \
             (`tauri build` does it through `beforeBuildCommand`).",
        );
    }
}

fn main() {
    check_resource_dirs();
    tauri_build::build()
}
