//! `cadre plugin pack | install | list` against a **real daemon**, through the real binary.
//!
//! The unit tests beside the verb prove what `pack` writes and how a roster is read; what only this
//! file can prove is the round trip — that the archive `pack` produces is one the daemon's installer
//! accepts over its own socket, and that `list` then shows it. Every intermediate step is a place
//! the two halves could agree with themselves and not with each other.
//!
//! The harness is `daemon_lifecycle.rs`'s, because that is where the pattern already lives: a
//! throwaway state dir with mirroring off, a free port, and a `Drop` guard that force-stops whatever
//! the test started. Two things are added.
//!
//! **`CADRE_PLUGIN_ROOT` points at an empty directory.** Without it the daemon walks up from
//! `crates/target/debug/cadre.exe` and finds the checkout's `plugins/`, whose seven packages then
//! appear in every listing — as rows if they have been built and as `broken` entries if they have
//! not. Neither is this file's subject, and both make the roster depend on whether somebody ran
//! `build-plugin-packages.mjs`.
//!
//! **The daemon is started, not assumed.** `cadre plugin install` needs a daemon with an installer
//! wired in, which is what `cadred::start_daemon` does (`daemon.rs`'s `set_install_deps`) and what
//! no in-process fake would.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

struct Run {
    code: i32,
    stdout: String,
    stderr: String,
}

/// A throwaway state dir with mirroring switched off and no bundled plugin root.
struct Fixture {
    state_dir: PathBuf,
    plugin_root: PathBuf,
    scratch: PathBuf,
}

impl Fixture {
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "cadre-cli-plugin-e2e-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let fixture = Self {
            state_dir: root.join("state"),
            plugin_root: root.join("no-bundled-plugins"),
            scratch: root.join("scratch"),
        };
        for dir in [&fixture.state_dir, &fixture.plugin_root, &fixture.scratch] {
            std::fs::create_dir_all(dir).expect("fixture dir");
        }
        // Discovery walks the developer's `~/.claude/projects` and `~/.codex/sessions` otherwise —
        // see `daemon_lifecycle.rs`'s note. `--no-mirror` does not reach every verb; this does.
        std::fs::write(
            fixture.state_dir.join("config.json"),
            r#"{"mirror":{"enabled":false}}"#,
        )
        .expect("mirror off");
        fixture
    }

    /// The `cadre` binary, with the environment every case in this file needs.
    fn cadre(&self, args: &[&str]) -> Run {
        let output = Command::new(env!("CARGO_BIN_EXE_cadre"))
            .args(args)
            // The fixture's state dir as the config dir too: `cadre plugin` reads the loopback token
            // from `daemon.lock` there (#746), and the daemon was started with `--state-dir` on it.
            .env("CADRE_CONFIG_DIR", &self.state_dir)
            .env_remove("CADRE_STARTED_BY")
            .env("CADRE_PLUGIN_ROOT", &self.plugin_root)
            .current_dir(&self.scratch)
            .stdin(Stdio::null())
            .output()
            .unwrap_or_else(|err| panic!("spawn cadre {args:?}: {err}"));
        Run {
            code: output.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&output.stdout).trim().to_string(),
            stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
        }
    }
}

/// The daemon's own fixture package: a manifest, one editor frame, one icon.
fn fixture_package() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../cadred/tests/fixtures/plugin-packages/hello-frame")
}

/// A port nothing is listening on — bounded exactly as `daemon_lifecycle.rs`'s is.
fn free_port() -> u16 {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    listener.local_addr().expect("addr").port()
}

/// Leaves nothing running, whatever the test did or how it failed.
struct Daemon<'a> {
    fixture: &'a Fixture,
    port: u16,
}

impl Daemon<'_> {
    fn start(fixture: &Fixture, port: u16) -> Daemon<'_> {
        let guard = Daemon { fixture, port };
        let started = fixture.cadre(&[
            "daemon",
            "start",
            "--port",
            &port.to_string(),
            "--wait",
            "30000",
            "--no-mirror",
            "--state-dir",
            &fixture.state_dir.to_string_lossy(),
            "--json",
        ]);
        assert_eq!(
            started.code, 0,
            "stdout: {} stderr: {}",
            started.stdout, started.stderr
        );
        guard
    }

    fn url(&self) -> String {
        format!("ws://127.0.0.1:{}", self.port)
    }
}

impl Drop for Daemon<'_> {
    fn drop(&mut self) {
        let _ = self.fixture.cadre(&[
            "daemon",
            "stop",
            "--port",
            &self.port.to_string(),
            "--force",
            "--state-dir",
            &self.fixture.state_dir.to_string_lossy(),
        ]);
    }
}

/// The whole verb group, in the order a plugin author uses it: pack the directory, install the
/// archive on the running daemon, then see it in the listing.
///
/// One test rather than three because the three share one daemon and one archive, and starting a
/// daemon per assertion would triple the slowest part of the file for nothing.
#[test]
fn a_packed_fixture_installs_on_a_real_daemon_and_then_appears_in_the_listing() {
    let fixture = Fixture::new("round-trip");
    let daemon = Daemon::start(&fixture, free_port());

    // Nothing is installed and no bundled root has anything, so the listing is exactly the packages
    // compiled into the daemon itself: the three agent providers, on, as every machine has them.
    let fresh = fixture.cadre(&["plugin", "list", "--url", &daemon.url()]);
    assert_eq!(
        fresh.code, 0,
        "stdout: {} stderr: {}",
        fresh.stdout, fresh.stderr
    );
    assert_eq!(
        fresh.stdout,
        "cadre.claude  1.0.0  bundled  enabled\n\
         cadre.codex   1.0.0  bundled  enabled\n\
         cadre.gemini  1.0.0  bundled  enabled"
    );

    // `pack` writes into the working directory by default, which the fixture points at its scratch.
    let packed = fixture.cadre(&["plugin", "pack", &fixture_package().to_string_lossy()]);
    assert_eq!(
        packed.code, 0,
        "stdout: {} stderr: {}",
        packed.stdout, packed.stderr
    );
    let archive = fixture.scratch.join("hello-frame-1.0.0.tgz");
    assert!(
        archive.is_file(),
        "the default name is <id>-<version>.tgz: {}",
        packed.stdout
    );
    let printed_sha = packed
        .stdout
        .lines()
        .find_map(|line| line.strip_prefix("sha256 "))
        .expect("pack prints the digest")
        .to_string();

    // …and the digest it printed is the file's own, computed by a second reader.
    use sha2::Digest as _;
    let digest = sha2::Sha256::digest(std::fs::read(&archive).expect("read the archive"));
    let on_disk: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    assert_eq!(printed_sha, on_disk);

    // The install goes over the daemon's own socket and is answered by the daemon's own installer.
    // A **relative** archive path, deliberately: the daemon is another process with another working
    // directory, so this is the case that proves the verb absolutises what it sends.
    let installed = fixture.cadre(&[
        "plugin",
        "install",
        "hello-frame-1.0.0.tgz",
        "--url",
        &daemon.url(),
    ]);
    assert_eq!(
        installed.code, 0,
        "stdout: {} stderr: {}",
        installed.stdout, installed.stderr
    );
    assert_eq!(installed.stdout, "installed hello-frame 1.0.0");

    // And it landed where the roster reads from, with the provenance an install by path has.
    let listed = fixture.cadre(&["plugin", "list", "--url", &daemon.url()]);
    assert_eq!(
        listed.code, 0,
        "stdout: {} stderr: {}",
        listed.stdout, listed.stderr
    );
    let row = listed
        .stdout
        .lines()
        .find(|line| line.starts_with("hello-frame"))
        .unwrap_or_else(|| panic!("hello-frame is missing from the listing: {}", listed.stdout));
    let fields: Vec<&str> = row.split_whitespace().collect();
    assert_eq!(fields, ["hello-frame", "1.0.0", "path", "enabled"], "{row}");
}

/// A refusal is the daemon's sentence, on stderr, with a non-zero code — never a success the caller
/// has to notice was empty.
#[test]
fn an_install_the_daemon_refuses_prints_its_reason_and_exits_non_zero() {
    let fixture = Fixture::new("refused");
    let daemon = Daemon::start(&fixture, free_port());

    let run = fixture.cadre(&[
        "plugin",
        "install",
        "no-such-package.tgz",
        "--url",
        &daemon.url(),
    ]);

    assert_ne!(run.code, 0, "stdout: {} stderr: {}", run.stdout, run.stderr);
    assert!(
        run.stderr.contains("no-such-package"),
        "the reason names what was asked for: {}",
        run.stderr
    );
    assert!(
        run.stdout.is_empty(),
        "a refusal says nothing on stdout: {}",
        run.stdout
    );
}

/// No daemon at all is a refusal that says what to do about it, rather than a hang or a panic.
#[test]
fn a_verb_with_no_daemon_to_talk_to_refuses_and_names_the_remedy() {
    let fixture = Fixture::new("no-daemon");
    let url = format!("ws://127.0.0.1:{}", free_port());

    let run = fixture.cadre(&["plugin", "list", "--url", &url]);

    assert_ne!(run.code, 0, "stdout: {} stderr: {}", run.stdout, run.stderr);
    assert!(run.stderr.contains("cadre daemon start"), "{}", run.stderr);
}

/// `--machine` is accepted by the parser and refused by the verb, on both verbs. A flag that parsed
/// and then installed locally would put code on a machine nobody named.
#[test]
fn machine_is_refused_for_now_on_both_verbs_and_never_falls_back_to_this_machine() {
    let fixture = Fixture::new("remote");
    // No daemon is started: the refusal must come before anything is dialled, so a case that
    // reaches the socket at all would fail here for the wrong reason and still be visible.
    for args in [
        vec!["plugin", "install", "p.tgz", "--machine", "m-1"],
        vec!["plugin", "list", "--machine", "m-1"],
    ] {
        let run = fixture.cadre(&args);
        assert_ne!(
            run.code, 0,
            "{args:?}: stdout: {} stderr: {}",
            run.stdout, run.stderr
        );
        assert!(run.stderr.contains("m-1"), "{args:?}: {}", run.stderr);
        assert!(run.stderr.contains("registry"), "{args:?}: {}", run.stderr);
        assert!(run.stdout.is_empty(), "{args:?}: {}", run.stdout);
    }
}

/// `pack` refuses a package the daemon would refuse, by the name of the file that is missing, and
/// writes nothing — so a broken package cannot be published by accident.
#[test]
fn pack_refuses_a_package_missing_a_file_its_manifest_names() {
    let fixture = Fixture::new("pack-refusal");
    let package = fixture.scratch.join("pkg");
    std::fs::create_dir_all(package.join("frame")).expect("package dir");
    std::fs::copy(
        fixture_package().join("manifest.json"),
        package.join("manifest.json"),
    )
    .expect("copy the manifest");

    let run = fixture.cadre(&["plugin", "pack", &package.to_string_lossy()]);

    assert_ne!(run.code, 0, "stdout: {} stderr: {}", run.stdout, run.stderr);
    assert!(
        run.stderr.contains("frame/hello-frame.editor.html"),
        "{}",
        run.stderr
    );
    assert!(
        !fixture.scratch.join("hello-frame-1.0.0.tgz").exists(),
        "a refused pack left an archive behind"
    );
}
