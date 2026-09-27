//! Focused probe for the Windows reserved-device-name question: does a write to
//! `<root>\NUL` land in the root, or leave the filesystem?
//! `cargo run -p cadre-fs --example device-probe`
use std::fs;

fn main() {
    let base = std::env::temp_dir().join("deviceprobe-rs");
    let _ = fs::remove_dir_all(&base);
    fs::create_dir_all(&base).unwrap();
    for name in ["NUL", "CON", "NUL.txt", "COM1", "AUX", "regular.txt"] {
        let full = base.join(name);
        let w = fs::write(&full, b"escaped");
        let back = fs::read_to_string(&full).map_err(|e| e.kind());
        println!(
            "{name:<12} write {:?} | read back {:?}",
            w.map_err(|e| e.kind()),
            back
        );
    }
    let listed: Vec<String> = fs::read_dir(&base)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    println!("directory now contains: {listed:?}");
    let _ = fs::remove_dir_all(&base);
}
