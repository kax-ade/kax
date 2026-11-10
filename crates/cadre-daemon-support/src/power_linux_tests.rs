use super::*;
use std::os::fd::AsRawFd;

#[test]
fn logind_descriptor_is_owned_close_on_exec_and_released_on_every_error() {
    const CHILD: &str = "CADRE_TEST_LOGIND_ISOLATED";
    if std::env::var_os(CHILD).is_none() {
        // The fixture owns both ends of its fake logind pipe in this process, unlike real
        // logind. Keep other parallel tests' forks from temporarily inheriting the server end
        // and making its deliberate close look like a still-live server.
        let output = cadre_process::command(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "power::linux::tests::logind_descriptor_is_owned_close_on_exec_and_released_on_every_error",
                "--nocapture",
            ])
            .env(CHILD, "1")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "isolated logind ABI test failed:\n{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("mock.c");
    let library_path = dir.path().join("mock.so");
    std::fs::write(&source, include_str!("power_logind_mock.c")).unwrap();
    let mut compiler = cadre_process::command("cc");
    #[cfg(target_os = "macos")]
    compiler.arg("-dynamiclib");
    #[cfg(not(target_os = "macos"))]
    compiler.args(["-shared", "-fPIC"]);
    let status = compiler
        .arg(&source)
        .arg("-o")
        .arg(&library_path)
        .status()
        .unwrap();
    assert!(status.success(), "compile logind ABI test library");
    // SAFETY: this is the test's own just-compiled fixture and these exact symbols/ABIs are
    // defined in it. Retaining library keeps fixture state available across acquire attempts.
    unsafe {
        let library = Library::new(&library_path).unwrap();
        let reset = library
            .get::<unsafe extern "C" fn(c_int)>(b"mock_reset\0")
            .unwrap();
        let open_connections = library
            .get::<unsafe extern "C" fn() -> c_int>(b"mock_connections\0")
            .unwrap();
        let open_messages = library
            .get::<unsafe extern "C" fn() -> c_int>(b"mock_messages\0")
            .unwrap();
        reset(0);
        let guard = SleepInhibitor::acquire_from(library_path.as_os_str()).unwrap();
        let fd = guard._fd.as_raw_fd();
        assert_eq!(libc::fcntl(fd, libc::F_GETFD), libc::FD_CLOEXEC);
        assert_eq!(open_connections(), 0);
        assert_eq!(
            open_messages(),
            0,
            "original descriptor closed with its message"
        );
        guard.check().unwrap();
        let close_server = library
            .get::<unsafe extern "C" fn()>(b"mock_server_drop\0")
            .unwrap();
        close_server();
        assert!(
            guard.check().unwrap_err().contains("pipe closed"),
            "logind restart is detected"
        );
        drop(guard);
        assert_eq!(
            libc::fcntl(fd, libc::F_GETFD),
            -1,
            "owned FD closed on release"
        );
        for failure in 1..=11 {
            reset(failure);
            let started = std::time::Instant::now();
            assert!(
                SleepInhibitor::acquire_from(library_path.as_os_str()).is_err(),
                "failure {failure}"
            );
            if failure == 11 {
                assert!(started.elapsed() < std::time::Duration::from_secs(2));
            }
            assert_eq!(
                open_connections(),
                0,
                "failure {failure} connection cleanup"
            );
            assert_eq!(open_messages(), 0, "failure {failure} message cleanup");
        }
    }
    assert!(Api::load(dir.path().join("missing.so").as_os_str()).is_err());
}
