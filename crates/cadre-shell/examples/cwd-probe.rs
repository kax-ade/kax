//! What a Windows process creation actually does with each spelling of a working directory.
//!
//! Re-runnable evidence for `src/cwd.rs`. `shell.open`'s `cwd` arrives from a client and is handed
//! to `CreateProcessW`'s `lpCurrentDirectory` — and it is *also* echoed back to every viewer in
//! `ShellInfo.cwd`. So the question is not only "does it spawn" but "is what the client is told the
//! same place the shell is standing".
//!
//! Run with: `cargo run -p cadre-shell --example cwd-probe`
//!
//! It prints the child's own `cd` output for each spelling, which is the only authority on where
//! the child ended up.

fn main() {
    let temp = std::env::temp_dir().join("cadre-cwd-probe");
    let _ = std::fs::create_dir_all(temp.join("sub"));
    let temp_str = temp.to_string_lossy().into_owned();

    println!("daemon process cwd: {:?}", std::env::current_dir());
    println!("probe root: {temp_str}\n");

    let cases: Vec<(&str, String)> = if cfg!(windows) {
        vec![
            ("absolute", temp_str.clone()),
            ("relative", "sub".to_string()),
            ("dot-relative", ".".to_string()),
            ("dotdot", "..".to_string()),
            ("unc-bogus", r"\\nosuchserver\share".to_string()),
            ("drive-relative", format!("{}:sub", &temp_str[..1])),
            ("rooted-no-drive", r"\Windows".to_string()),
            ("verbatim", format!(r"\\?\{temp_str}")),
            ("device-NUL", "NUL".to_string()),
            ("device-in-path", format!(r"{temp_str}\NUL")),
            ("trailing-dot", format!("{temp_str}.")),
            ("trailing-space", format!("{temp_str} ")),
            ("nonexistent", format!(r"{temp_str}\does-not-exist")),
            ("empty", String::new()),
        ]
    } else {
        vec![
            ("absolute", temp_str.clone()),
            ("relative", "sub".to_string()),
            ("nonexistent", format!("{temp_str}/does-not-exist")),
            ("empty", String::new()),
        ]
    };

    for (name, cwd) in cases {
        let mut command = if cfg!(windows) {
            let mut c = std::process::Command::new("cmd.exe");
            c.args(["/c", "cd"]);
            c
        } else {
            let mut c = std::process::Command::new("/bin/sh");
            c.args(["-c", "pwd"]);
            c
        };
        command.current_dir(&cwd);
        let outcome = match command.output() {
            Ok(out) => format!(
                "spawned, child says {:?}",
                String::from_utf8_lossy(&out.stdout).trim().to_string()
            ),
            Err(e) => format!("refused: {e}"),
        };
        println!("{name:<18} cwd={cwd:<50?} -> {outcome}");
    }
}
