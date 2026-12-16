use std::path::Path;

fn main() {
    // The private submodule is optional. Only embed the theme manifest shipped
    // with this build, never a manifest from a connected machine.
    let plugin = Path::new("../../../plugins/zero-theme/manifest.json");
    println!("cargo:rerun-if-changed={}", plugin.display());
    println!("cargo:rustc-check-cfg=cfg(bundled_zero_theme)");
    if plugin.is_file() {
        println!("cargo:rustc-cfg=bundled_zero_theme");
    }
}
