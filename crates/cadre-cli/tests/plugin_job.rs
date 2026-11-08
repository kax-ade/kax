//! The shipped helper owns exactly the runner it starts, beyond the service's lifetime.
use std::{
    fs,
    path::PathBuf,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

struct Fixture {
    dir: PathBuf,
    child: Option<Child>,
}
impl Fixture {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("cadre plugin job-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        fs::write(
            dir.join("runner.mjs"),
            r#"
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const dir = process.argv[2];
appendFileSync(join(dir, 'starts'), 'one\n');
writeFileSync(join(dir, 'ready'), 'ready');
const timer = setInterval(() => {
  if (existsSync(join(dir, 'finish'))) { clearInterval(timer); process.exit(7); }
}, 20);
"#,
        )
        .unwrap();
        Self { dir, child: None }
    }
    fn node(&self) -> PathBuf {
        let output = cadre_process::command("node")
            .args(["-p", "process.execPath"])
            .output()
            .expect("Node is required for the plugin runner tests");
        assert!(output.status.success());
        PathBuf::from(String::from_utf8(output.stdout).unwrap().trim())
    }
    fn command(&self) -> Command {
        let mut command = cadre_process::command(env!("CARGO_BIN_EXE_cadre"));
        command
            .arg("--plugin-job-runner")
            .arg(self.node())
            .arg(self.dir.join("runner.mjs"))
            .arg(&self.dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        command
    }
    fn state(&self) -> Option<serde_json::Value> {
        serde_json::from_slice(&fs::read(self.dir.join("sleep-prevention.json")).ok()?).ok()
    }
    fn finish(&mut self) {
        fs::write(self.dir.join("finish"), "finish").unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(status) = self.child.as_mut().unwrap().try_wait().unwrap() {
                assert_eq!(
                    status.code(),
                    Some(7),
                    "runner exit code must survive the helper"
                );
                break;
            }
            assert!(Instant::now() < deadline, "helper did not finish");
            thread::sleep(Duration::from_millis(30));
        }
        assert_eq!(self.state().unwrap()["state"], "released");
        assert_eq!(
            fs::read_to_string(self.dir.join("starts")).unwrap(),
            "one\n",
            "no implicit replay"
        );
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        // A failed assertion must still let the test-owned runner finish before removing its tree.
        let _ = fs::write(self.dir.join("finish"), "finish");
        if let Some(child) = &mut self.child {
            for _ in 0..100 {
                if child.try_wait().ok().flatten().is_some() {
                    break;
                }
                thread::sleep(Duration::from_millis(20));
            }
            let _ = child.kill();
            let _ = child.wait();
        }
        for _ in 0..100 {
            if self
                .state()
                .is_some_and(|state| state["state"] == "released")
                || !self.dir.join("starts").exists()
            {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}
fn until(mut check: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !check() {
        assert!(
            Instant::now() < deadline,
            "plugin runner did not reach the expected state"
        );
        thread::sleep(Duration::from_millis(30));
    }
}

#[test]
fn disabled_helper_runs_once_preserves_the_exit_code_and_releases() {
    let mut fixture = Fixture::new();
    fixture.child = Some(
        fixture
            .command()
            .env("CADRE_KEEP_AWAKE", "0")
            .spawn()
            .unwrap(),
    );
    until(|| {
        fixture.dir.join("ready").exists()
            && fixture
                .state()
                .is_some_and(|state| state["state"] == "disabled")
    });
    fixture.finish();
}

#[test]
fn malformed_helper_does_not_fall_through_to_daemon_start() {
    let fixture = Fixture::new();
    let output = cadre_process::command(env!("CARGO_BIN_EXE_cadre"))
        .args(["--plugin-job-runner", "node", "relative.mjs", "."])
        .env("CADRE_HOME", &fixture.dir)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(!fixture.dir.join("daemon.json").exists());
    assert!(!fixture.dir.join("starts").exists());
    assert!(output.stdout.is_empty());
}

#[cfg(target_os = "macos")]
fn assertion_present(pid: u32) -> bool {
    let output = cadre_process::command("/usr/bin/pmset")
        .args(["-g", "assertions"])
        .output()
        .unwrap();
    assert!(output.status.success());
    let text = String::from_utf8(output.stdout).unwrap();
    text.lines().any(|line| {
        line.contains(&format!("pid {pid}(")) && line.contains("PreventUserIdleSystemSleep")
    })
}

#[cfg(target_os = "macos")]
#[test]
fn native_macos_assertion_is_owned_by_the_live_runner_helper_and_released_on_exit() {
    let mut fixture = Fixture::new();
    fixture.child = Some(
        fixture
            .command()
            .env_remove("CADRE_KEEP_AWAKE")
            .spawn()
            .unwrap(),
    );
    let pid = fixture.child.as_ref().unwrap().id();
    until(|| {
        fixture.dir.join("ready").exists()
            && fixture
                .state()
                .is_some_and(|state| state["state"] == "held")
    });
    assert!(
        assertion_present(pid),
        "the exact native helper must hold a real OS assertion"
    );
    fixture.finish();
    assert!(
        !assertion_present(pid),
        "finishing the runner releases its native OS assertion"
    );
}

#[test]
fn the_native_runner_and_its_status_outlive_the_starting_service() {
    let fixture = Fixture::new();
    let starter = fixture.dir.join("starter.mjs");
    fs::write(&starter, r#"
import { spawn } from 'node:child_process';
const [helper, script, dir] = process.argv.slice(2);
const child = spawn(helper, ['--plugin-job-runner', process.execPath, script, dir], { detached: true, stdio: 'ignore' });
child.once('spawn', () => { process.stdout.write(String(child.pid)); child.unref(); });
child.once('error', () => process.exit(1));
"#).unwrap();
    let output = cadre_process::command(fixture.node())
        .arg(starter)
        .arg(env!("CARGO_BIN_EXE_cadre"))
        .arg(fixture.dir.join("runner.mjs"))
        .arg(&fixture.dir)
        .env("CADRE_KEEP_AWAKE", "0")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "starting service must exit while its job is still running"
    );
    assert!(String::from_utf8(output.stdout)
        .unwrap()
        .parse::<u32>()
        .is_ok());
    until(|| {
        fixture.dir.join("ready").exists()
            && fixture
                .state()
                .is_some_and(|state| state["state"] == "disabled")
    });
    // The service is gone; the helper still owns actual runner completion and records settlement.
    fs::write(fixture.dir.join("finish"), "finish").unwrap();
    until(|| {
        fixture
            .state()
            .is_some_and(|state| state["state"] == "released")
    });
    assert_eq!(
        fs::read_to_string(fixture.dir.join("starts")).unwrap(),
        "one\n"
    );
}
