//! Writes `src/generated.rs`. The only thing in this crate that touches the source tree.
//!
//! A separate binary rather than a `build.rs`, for the same reason `schema/generate.ts` is a
//! separate module from `schema/build.ts`: the output is **committed**, and a build script that
//! writes into `src/` would regenerate silently on every `cargo build`, so a change to the
//! artifact would rewrite the checked-in file behind the author's back and the freshness test
//! could never fail. Keeping the write behind an explicit command means the diff shows up in
//! review, exactly as the two committed artifacts do on the TypeScript side.
//!
//! Run with `cargo run -p cadre-protocol --bin generate`.

use std::fs;
use std::process::ExitCode;

use cadre_protocol::{artifact_path, codegen, CODEGEN_ARTIFACT, PERMISSIVE_ARTIFACT};

fn main() -> ExitCode {
    match run() {
        Ok(message) => {
            println!("{message}");
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("generate: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<String, String> {
    let codegen_artifact = read(CODEGEN_ARTIFACT)?;
    let permissive_artifact = read(PERMISSIVE_ARTIFACT)?;
    let source = codegen::generate(&codegen_artifact, &permissive_artifact)?;

    let out = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/generated.rs");
    fs::write(&out, &source).map_err(|e| format!("writing {}: {e}", out.display()))?;
    let types = source.matches("\npub struct ").count()
        + source.matches("\npub enum ").count()
        + source.matches("\npub type ").count();
    Ok(format!(
        "wrote {} ({types} types, {} bytes)",
        out.display(),
        source.len()
    ))
}

fn read(file: &str) -> Result<serde_json::Value, String> {
    let path = artifact_path(file);
    let text = fs::read_to_string(&path).map_err(|e| format!("reading {}: {e}", path.display()))?;
    serde_json::from_str(&text).map_err(|e| format!("parsing {}: {e}", path.display()))
}
