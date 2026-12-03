use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, Mutex};

use cadre_adapter::version::{version_probe, VersionProbe};
use cadre_daemon_support::liveness::{DefaultProcessProbe, ProcessProbe};

/// Adds the owning executable's version without launching a probe during event emission.
pub(crate) struct VersionedProcessProbe {
    processes: Arc<dyn ProcessProbe>,
    versions: Option<Arc<VersionProbe>>,
    in_flight: Arc<Mutex<HashSet<String>>>,
}

impl VersionedProcessProbe {
    pub(crate) fn new() -> Self {
        Self {
            processes: Arc::new(DefaultProcessProbe::new()),
            versions: None,
            in_flight: Arc::default(),
        }
    }

    fn versions(&self) -> &VersionProbe {
        self.versions.as_deref().unwrap_or_else(|| version_probe())
    }

    fn vendor_executable(&self, pid: i64) -> Option<String> {
        let path = self.processes.executable_of(pid)?;
        let name = path.rsplit(['/', '\\']).next()?.to_ascii_lowercase();
        // Other hosts (such as node) would report their own runtime version, not the vendor's.
        matches!(
            name.as_str(),
            "claude" | "claude.exe" | "codex" | "codex.exe"
        )
        .then_some(path)
    }
}

#[async_trait::async_trait]
impl ProcessProbe for VersionedProcessProbe {
    fn is_alive(&self, pid: i64) -> bool {
        self.processes.is_alive(pid)
    }
    fn booted_at_ms(&self) -> i64 {
        self.processes.booted_at_ms()
    }
    async fn start_token_of(&self, pid: i64) -> Option<String> {
        self.processes.start_token_of(pid).await
    }
    fn request_stop(&self, pid: i64) -> bool {
        self.processes.request_stop(pid)
    }
    async fn holders_of(&self, path: &Path) -> Option<Vec<i64>> {
        self.processes.holders_of(path).await
    }
    async fn holders_of_batch(&self, paths: &[std::path::PathBuf]) -> Vec<Option<Vec<i64>>> {
        self.processes.holders_of_batch(paths).await
    }
    fn executable_of(&self, pid: i64) -> Option<String> {
        self.processes.executable_of(pid)
    }
    async fn prepare_name(&self, pid: i64) {
        let Some(path) = self.vendor_executable(pid) else {
            return;
        };
        if self.versions().memoised(&path).is_some() {
            return;
        }
        {
            let mut running = self.in_flight.lock().expect("version probes");
            if running.len() >= 4 || !running.insert(path.clone()) {
                return;
            }
        }
        let versions = self.versions.clone();
        let in_flight = Arc::clone(&self.in_flight);
        tokio::spawn(async move {
            let versions = versions.as_deref().unwrap_or_else(|| version_probe());
            versions.of(&path).await;
            in_flight.lock().expect("version probes").remove(&path);
        });
    }
    fn name_of(&self, pid: i64) -> Option<String> {
        let name = self.processes.name_of(pid)?;
        let version = self
            .vendor_executable(pid)
            .and_then(|path| self.versions().memoised(&path))
            .and_then(|found| found.version());
        Some(match version {
            Some(version) => format!("{name} {version}"),
            None => name,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_adapter::version::Stamp;

    struct FakeProcess(&'static str);
    #[async_trait::async_trait]
    impl ProcessProbe for FakeProcess {
        fn is_alive(&self, _: i64) -> bool {
            true
        }
        fn booted_at_ms(&self) -> i64 {
            0
        }
        async fn start_token_of(&self, _: i64) -> Option<String> {
            None
        }
        async fn holders_of(&self, _: &Path) -> Option<Vec<i64>> {
            Some(vec![42])
        }
        fn request_stop(&self, _: i64) -> bool {
            false
        }
        fn name_of(&self, _: i64) -> Option<String> {
            self.0.rsplit(['/', '\\']).next().map(str::to_string)
        }
        fn executable_of(&self, _: i64) -> Option<String> {
            Some(self.0.into())
        }
    }

    fn probe(path: &'static str, output: Result<String, String>) -> VersionedProcessProbe {
        VersionedProcessProbe {
            processes: Arc::new(FakeProcess(path)),
            in_flight: Arc::default(),
            versions: Some(Arc::new(VersionProbe::scripted(
                move |actual| {
                    assert_eq!(actual, path);
                    output.clone()
                },
                |_| {
                    Some(Stamp {
                        len: 1,
                        modified_ms: 1,
                    })
                },
            ))),
        }
    }

    #[tokio::test]
    async fn named_vendor_processes_keep_their_version() {
        for (path, output, expected) in [
            ("/opt/custom/codex", "codex-cli 0.160.0", "codex 0.160.0"),
            (
                r"C:\custom\claude.exe",
                "2.1.280 (Claude Code)",
                "claude.exe 2.1.280",
            ),
        ] {
            let probe = probe(path, Ok(output.into()));
            probe.prepare_name(42).await;
            finish_names(&probe).await;
            assert_eq!(probe.name_of(42).as_deref(), Some(expected));
        }
    }

    #[tokio::test]
    async fn missing_versions_and_version_named_binaries_preserve_the_name() {
        for path in ["/opt/codex", "/opt/versions/2.1.280", "/opt/node"] {
            let probe = probe(path, Err("unavailable".into()));
            probe.prepare_name(42).await;
            finish_names(&probe).await;
            assert_eq!(probe.name_of(42), probe.processes.name_of(42));
        }
    }

    #[tokio::test]
    async fn discovery_publishes_the_version_after_background_lookup() {
        use cadre_daemon_support::liveness::{ClaudeLiveness, CodexLiveness, LivenessProbe};
        use cadre_protocol::generated::Vendor;

        let dir =
            std::env::temp_dir().join(format!("cadre-process-version-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("42.json"), r#"{"pid":42,"sessionId":"session"}"#).unwrap();
        std::fs::write(dir.join("session.lock"), "").unwrap();
        let processes = Arc::new(probe("/opt/codex", Ok("codex-cli 0.160.0".into())));
        let codex = CodexLiveness::with_dir(&dir, processes.clone());
        codex.refresh().await;
        finish_names(&processes).await;
        codex.refresh().await;
        assert_eq!(
            codex
                .occupant_of(Vendor::Codex, "session")
                .unwrap()
                .process_name
                .as_deref(),
            Some("codex 0.160.0")
        );

        let processes = Arc::new(probe("/opt/claude", Ok("2.1.280 (Claude Code)".into())));
        let claude = ClaudeLiveness::with_dir(&dir, processes.clone());
        claude.refresh().await;
        finish_names(&processes).await;
        claude.refresh().await;
        assert_eq!(
            claude
                .occupant_of(Vendor::Claude, "session")
                .unwrap()
                .process_name
                .as_deref(),
            Some("claude 2.1.280")
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn discovery_reuses_the_version_probe_and_skips_runtime_hosts() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let calls = Arc::new(AtomicUsize::new(0));
        let called = Arc::clone(&calls);
        let versions = Arc::new(VersionProbe::scripted(
            move |_| {
                called.fetch_add(1, Ordering::SeqCst);
                Ok("codex-cli 0.160.0".into())
            },
            |_| {
                Some(Stamp {
                    len: 1,
                    modified_ms: 1,
                })
            },
        ));
        let probe = VersionedProcessProbe {
            processes: Arc::new(FakeProcess("/opt/codex")),
            versions: Some(Arc::clone(&versions)),
            in_flight: Arc::default(),
        };
        probe.prepare_name(42).await;
        probe.prepare_name(42).await;
        assert_eq!(
            calls.load(Ordering::SeqCst),
            0,
            "discovery must not execute the version query inline"
        );
        finish_names(&probe).await;
        probe.prepare_name(42).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let runtime = VersionedProcessProbe {
            processes: Arc::new(FakeProcess("/opt/node")),
            versions: Some(versions),
            in_flight: Arc::default(),
        };
        runtime.prepare_name(42).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(runtime.name_of(42).as_deref(), Some("node"));
    }

    async fn finish_names(probe: &VersionedProcessProbe) {
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            while !probe.in_flight.lock().unwrap().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn a_replaced_linux_image_never_uses_the_replacement_version() {
        let probe = probe("/opt/codex (deleted)", Ok("codex-cli 99.0.0".into()));
        probe.prepare_name(42).await;
        assert!(probe.in_flight.lock().unwrap().is_empty());
        assert_eq!(probe.name_of(42).as_deref(), Some("codex (deleted)"));
    }

    #[tokio::test]
    async fn forwards_holders_of_batch_to_inner_probe() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct CountingBatchInner {
            batch_calls: AtomicUsize,
            single_calls: AtomicUsize,
        }
        #[async_trait::async_trait]
        impl ProcessProbe for CountingBatchInner {
            fn is_alive(&self, _: i64) -> bool {
                true
            }
            fn booted_at_ms(&self) -> i64 {
                0
            }
            async fn start_token_of(&self, _: i64) -> Option<String> {
                None
            }
            fn request_stop(&self, _: i64) -> bool {
                false
            }
            async fn holders_of(&self, _: &Path) -> Option<Vec<i64>> {
                self.single_calls.fetch_add(1, Ordering::SeqCst);
                Some(vec![])
            }
            async fn holders_of_batch(
                &self,
                paths: &[std::path::PathBuf],
            ) -> Vec<Option<Vec<i64>>> {
                self.batch_calls.fetch_add(1, Ordering::SeqCst);
                vec![Some(vec![77]); paths.len()]
            }
        }

        let inner = Arc::new(CountingBatchInner {
            batch_calls: AtomicUsize::new(0),
            single_calls: AtomicUsize::new(0),
        });
        let wrapper = VersionedProcessProbe {
            processes: inner.clone(),
            versions: None,
            in_flight: Arc::default(),
        };
        let paths = vec![
            std::path::PathBuf::from("a.lock"),
            std::path::PathBuf::from("b.lock"),
        ];
        let ans = wrapper.holders_of_batch(&paths).await;
        assert_eq!(ans, vec![Some(vec![77]), Some(vec![77])]);
        assert_eq!(inner.batch_calls.load(Ordering::SeqCst), 1);
        assert_eq!(inner.single_calls.load(Ordering::SeqCst), 0);
    }
}
