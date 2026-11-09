use super::SleepInhibitor;

#[test]
fn macos_records_and_releases_the_real_process_assertion() {
    fn assertions() -> String {
        let result = cadre_process::command("/usr/bin/pmset")
            .args(["-g", "assertions"])
            .output()
            .unwrap();
        assert!(result.status.success());
        String::from_utf8(result.stdout).unwrap()
    }
    let guard = SleepInhibitor::acquire().expect("IOKit assertion");
    let marker = format!("pid {}(", std::process::id());
    assert!(assertions()
        .lines()
        .any(|line| line.contains(&marker) && line.contains("Cadre is executing an agent turn")));
    drop(guard);
    assert!(!assertions()
        .lines()
        .any(|line| line.contains(&marker) && line.contains("Cadre is executing an agent turn")));
}
