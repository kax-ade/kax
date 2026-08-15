//! What `tasklist` answers for a pid that is not running — the input `registry::default_is_alive`
//! has to distinguish from a hit. Re-runnable evidence for `reported_images`'s INFO-line handling.
fn main() {
    for pid in [4u32, 999_999] {
        let out = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
            .output()
            .expect("tasklist");
        println!(
            "pid {pid}: status={:?}\n  stdout={:?}\n  stderr={:?}",
            out.status.code(),
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
    }
}
