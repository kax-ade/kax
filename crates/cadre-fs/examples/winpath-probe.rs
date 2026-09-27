//! Scratch probe: what Rust's `std::fs` and `std::path` actually do with the Windows path
//! spellings the authorizer has to survive. Kept in the tree because the answers are quoted in
//! `src/paths.rs`'s comments, and a comment that cites a measurement should be re-runnable.
//!
//! `cargo run -p cadre-fs --example winpath-probe`

use std::fs;
use std::path::{Path, PathBuf};

fn main() {
    let base = std::env::temp_dir().join("pathprobe-rs");
    let _ = fs::remove_dir_all(&base);
    fs::create_dir_all(base.join("root/a")).unwrap();
    fs::create_dir_all(base.join("elsewhere")).unwrap();
    fs::write(base.join("elsewhere/secret.txt"), "classified").unwrap();
    fs::write(base.join("root/a/in.txt"), "inside").unwrap();

    let cases = [
        (r"root\..\elsewhere\secret.txt", "baseline .."),
        (r"root\.. \elsewhere\secret.txt", "dotdot-space"),
        (r"root\a\. \..\..\elsewhere\secret.txt", "dot-space .. .."),
        (r"root\...\elsewhere\secret.txt", "triple dot"),
        (r"root\a\in.txt ", "trailing space on file"),
        (r"root\a\in.txt.", "trailing dot on file"),
        (r"root \a\in.txt", "trailing space on dir"),
        (r"root.\a\in.txt", "trailing dot on dir"),
        (r"root\a\in.txt::$DATA", "ADS ::$DATA"),
        (r"root/a/in.txt", "forward slashes"),
        (r"root\a\..\..\elsewhere\secret.txt", "plain .. .."),
    ];
    for (rel, label) in cases {
        let full = format!("{}\\{}", base.display(), rel);
        let read = match fs::read_to_string(&full) {
            Ok(s) => format!("READ {s:?}"),
            Err(e) => format!("ERR {:?}", e.kind()),
        };
        println!("{label:<24} {read}");
    }

    println!("--- verbatim \\\\?\\ ---");
    for rel in [r"root\..\elsewhere\secret.txt", r"root\a\in.txt"] {
        let full = format!("\\\\?\\{}\\{}", base.display(), rel);
        println!(
            "{rel:<34} -> {:?}",
            fs::read_to_string(&full).map_err(|e| e.kind())
        );
    }

    println!("--- reserved device names ---");
    for name in ["NUL", "CON", "NUL.txt", "COM1"] {
        let full = base.join("root").join(name);
        let w = fs::write(&full, b"escaped").map_err(|e| e.kind());
        let listed = fs::read_dir(base.join("root"))
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| e.file_name().to_string_lossy().eq_ignore_ascii_case(name));
        println!("write {name:<10} -> {w:?} | appears in the directory: {listed}");
    }

    println!("--- is_absolute ---");
    for p in [
        r"C:foo",
        r"\root\x",
        r"/root/x",
        r"\\srv\share\x",
        r"\\?\C:\x",
        r"C:\x",
    ] {
        println!("{p:<16} -> is_absolute {}", Path::new(p).is_absolute());
    }

    println!("--- absolute() ---");
    for p in [
        r"C:\root\.. \x",
        r"C:\root\...\x",
        r"C:\root\a\. \..\..\x",
        r"C:foo",
        r"\\?\C:\root\..\x",
        r"\\srv\share\..\..\x",
        r"C:/root/../x",
    ] {
        let abs = std::path::absolute(p).map(|p| p.display().to_string());
        println!("{p:<28} -> absolute {abs:?}");
    }

    println!("--- canonicalize ---");
    for p in [
        base.join("root").join("a"),
        base.join("root").join("..").join("elsewhere"),
        PathBuf::from(r"C:\PROGRA~1"),
    ] {
        println!("{:<60} -> {:?}", p.display(), fs::canonicalize(&p));
    }

    println!("--- interior NUL ---");
    let nul = format!("{}\\root\\a\\in.txt\0\\..\\..\\elsewhere", base.display());
    println!(
        "read -> {:?}",
        fs::read_to_string(&nul).map_err(|e| e.kind())
    );

    let _ = fs::remove_dir_all(&base);
}
