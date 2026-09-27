//! The freshness gate on `src/generated.rs`.
//!
//! The Rust half of what `schema/generated.test.ts` does for the artifacts themselves: the
//! committed file must be byte-identical to a fresh run of the generator over the committed
//! artifacts. Without this, a protocol change would regenerate the artifact, leave
//! `generated.rs` describing last week's protocol, and every other test in this crate would
//! still pass — the conformance runner validates raw JSON against the artifact, and the round
//! trips it does perform only touch five of the generated types.
//!
//! It also fences the other direction: `generated.rs` is a normal file that a well-meaning edit
//! can improve. Any such edit fails here, which is the intended answer — the fix belongs in
//! `src/codegen.rs`, where it applies to every generated type instead of one.

use std::fs;
use std::path::Path;

use cadre_protocol::{artifact_path, codegen, CODEGEN_ARTIFACT, PERMISSIVE_ARTIFACT};

fn read_artifact(file: &str) -> serde_json::Value {
    let path = artifact_path(file);
    let text =
        fs::read_to_string(&path).unwrap_or_else(|e| panic!("reading {}: {e}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("parsing {}: {e}", path.display()))
}

#[test]
fn generated_rs_is_a_fresh_build_of_the_committed_artifacts() {
    let fresh = codegen::generate(
        &read_artifact(CODEGEN_ARTIFACT),
        &read_artifact(PERMISSIVE_ARTIFACT),
    )
    .expect("the committed artifacts must be generatable");

    // Read from disk rather than `include_str!`: the committed file has to be compared as it is
    // *now*, not as it was when this test binary was compiled. With `include_str!` an edit to
    // `generated.rs` would trigger a rebuild and the comparison would be against the edit, which
    // is the same thing — but an edit to the *artifact* would not, and the stale-artifact case is
    // the one this test exists for.
    let committed_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/generated.rs");
    let committed = fs::read_to_string(&committed_path)
        .unwrap_or_else(|e| panic!("reading {}: {e}", committed_path.display()));

    if committed == fresh {
        return;
    }

    // A 4000-line diff in an assertion message is unreadable, so report the first differing line
    // and the size delta — enough to tell "stale by one field" from "generator rewritten".
    let first_difference = committed
        .lines()
        .zip(fresh.lines())
        .enumerate()
        .find(|(_, (a, b))| a != b)
        .map_or_else(
            || {
                format!(
                    "the shorter file is a prefix of the longer: committed {} lines, fresh {} lines",
                    committed.lines().count(),
                    fresh.lines().count()
                )
            },
            |(line, (a, b))| format!("line {}:\n  committed: {a}\n  fresh:     {b}", line + 1),
        );
    panic!(
        "src/generated.rs is stale. Run `cargo run -p cadre-protocol --bin generate` and commit \
         the result.\n{first_difference}"
    );
}

/// The generator's output must be a function of the artifacts alone.
///
/// Two runs in one process, compared. This is the cheap half of `determinism.test.ts`'s claim on
/// the TypeScript side: it catches a `HashMap` sneaking into the generator, which would produce
/// a file that differs run to run and turn the freshness gate into a coin flip that fails
/// review at random. It cannot catch a dependence on the artifact's own key order, because
/// `serde_json` has already sorted that away by the time the generator sees it — which is
/// itself why the generator is order-independent for free.
#[test]
fn the_generator_is_deterministic() {
    let codegen_artifact = read_artifact(CODEGEN_ARTIFACT);
    let permissive_artifact = read_artifact(PERMISSIVE_ARTIFACT);
    let first = codegen::generate(&codegen_artifact, &permissive_artifact).expect("first run");
    let second = codegen::generate(&codegen_artifact, &permissive_artifact).expect("second run");
    assert_eq!(first, second, "the generator is not deterministic");
}
