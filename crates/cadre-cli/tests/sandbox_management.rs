//! Exercise management dispatch without invoking UAC or changing the installed sandbox.

#[cfg(windows)]
#[test]
fn sandbox_management_preserves_runtime_paths_and_propagates_failure() {
    let runtime = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/sandbox runtime/cli.cjs");
    for verb in ["setup", "uninstall"] {
        for code in [0, 1, 2] {
            let output = cadre_process::command(env!("CARGO_BIN_EXE_cadre"))
                .args(["sandbox", verb])
                .env("CADRE_SANDBOX_RUNTIME", &runtime)
                .env("CADRE_SANDBOX_NODE", "node.exe")
                .env("CADRE_TEST_SANDBOX_EXIT", code.to_string())
                .output()
                .expect("run cadre against the inert Node fixture");
            let args: Vec<String> = serde_json::from_slice(&output.stdout)
                .unwrap_or_else(|err| panic!("{err}: {}", String::from_utf8_lossy(&output.stderr)));
            assert_eq!(
                args,
                [format!(
                    "windows-{}",
                    if verb == "setup" { "install" } else { verb }
                )]
            );
            assert_eq!(output.status.success(), code == 0, "{verb}: {code}");
            if code != 0 {
                assert!(String::from_utf8_lossy(&output.stderr).contains("exited with"));
            }
        }
    }
}
