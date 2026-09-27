//! Which kind of Windows link can this host create, and what does a *dangling* one look like?
//!
//! The answer decides whether the link tests are real or vacuous: `symlink_dir` needs
//! `SeCreateSymbolicLinkPrivilege` (Developer Mode or an elevated process) and fails with
//! `1314` on a normal developer machine, while a junction needs no privilege at all. Cited by
//! `src/authorizer.rs`'s `link_dir`, and re-runnable so the citation stays a measurement.
//!
//! `cargo run -p cadre-fs --example junction-probe`

#[cfg(not(windows))]
fn main() {
    println!("Windows only: elsewhere `std::os::unix::fs::symlink` needs no privilege.");
}

#[cfg(windows)]
fn main() {
    use std::fs;
    use std::os::windows::process::CommandExt;
    use std::path::Path;
    use std::process::Command;

    /// One command string via `raw_arg`: Rust's normal argument escaping would wrap the whole
    /// command in quotes, nesting them inside the ones the paths need, and `cmd` would parse a
    /// mangled path.
    fn mklink(link: &Path, target: &Path) -> String {
        let line = format!(r#"mklink /J "{}" "{}""#, link.display(), target.display());
        let out = Command::new("cmd")
            .arg("/c")
            .raw_arg(&line)
            .output()
            .unwrap();
        format!(
            "status={} err={}",
            out.status,
            String::from_utf8_lossy(&out.stderr).trim()
        )
    }

    let base = std::env::temp_dir().join("junction-probe");
    let _ = fs::remove_dir_all(&base);
    fs::create_dir_all(base.join("project")).unwrap();
    fs::create_dir_all(base.join("elsewhere")).unwrap();
    fs::write(base.join("elsewhere/secret.txt"), "classified").unwrap();

    println!(
        "symlink_dir (needs privilege): {:?}",
        std::os::windows::fs::symlink_dir(base.join("elsewhere"), base.join("project/sym"))
    );

    let link = base.join("project/escape");
    println!(
        "junction to an existing dir: {}",
        mklink(&link, &base.join("elsewhere"))
    );
    println!(
        "  read through it:  {:?}",
        fs::read_to_string(link.join("secret.txt"))
    );
    println!("  canonicalize:     {:?}", fs::canonicalize(&link));
    println!(
        "  is_symlink:       {:?}",
        fs::symlink_metadata(&link).map(|m| m.is_symlink())
    );

    // The shape the "exists and will not resolve" branch needs, and the reason a junction is the
    // only way to get it here: `canonicalize` and `metadata` both fail, `symlink_metadata` does not.
    let dangling = base.join("project/dangling");
    println!(
        "junction to a MISSING dir: {}",
        mklink(&dangling, &base.join("elsewhere/absent"))
    );
    println!(
        "  canonicalize:     {:?}",
        fs::canonicalize(&dangling).map_err(|e| e.kind())
    );
    println!(
        "  metadata:         {:?}",
        fs::metadata(&dangling).map_err(|e| e.kind())
    );
    println!(
        "  symlink_metadata: {:?}",
        fs::symlink_metadata(&dangling)
            .map(|m| m.is_symlink())
            .map_err(|e| e.kind())
    );

    let _ = fs::remove_dir_all(&base);
}
