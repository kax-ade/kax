//! The reaper owns the child until `wait`, independently of stdout and kill requests.

use tokio::sync::watch;

#[derive(Debug)]
pub(crate) struct ChildLifetime {
    kill: watch::Sender<bool>,
    exit: watch::Receiver<Option<Result<(), String>>>,
}

impl ChildLifetime {
    pub(crate) fn new(mut child: tokio::process::Child) -> Self {
        let (kill, mut killed) = watch::channel(false);
        let (status, exit) = watch::channel(None);
        tokio::spawn(async move {
            let result = tokio::select! {
                result = child.wait() => result,
                _ = killed.changed() => {
                    // Dropping every handle does not abandon the reaper. It also requests
                    // termination so a failed handshake cannot orphan a writer.
                    let _ = child.start_kill();
                    child.wait().await
                }
            };
            status.send_replace(Some(result.map(|_| ()).map_err(|error| {
                format!("native process exit could not be observed: {error}")
            })));
        });
        Self { kill, exit }
    }

    pub(crate) fn close(&self) {
        self.kill.send_replace(true);
    }

    pub(crate) async fn wait(&self) -> Result<(), String> {
        let mut exit = self.exit.clone();
        loop {
            if let Some(result) = exit.borrow().clone() {
                return result;
            }
            if exit.changed().await.is_err() {
                return Err("the native child reaper ended without an exit status".into());
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::process::Stdio;
    use std::time::Duration;
    use tokio::io::AsyncReadExt;

    #[tokio::test]
    async fn stdout_eof_does_not_confirm_exit() {
        let mut child = cadre_process::tokio_command("sh")
            .args(["-c", "exec 1>&-; exec sleep 30"])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let lifetime = ChildLifetime::new(child);
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).await.unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(40), lifetime.wait())
                .await
                .is_err()
        );
        lifetime.close();
        tokio::time::timeout(Duration::from_secs(5), lifetime.wait())
            .await
            .unwrap()
            .unwrap();
        // Late observers see the same wait receipt.
        lifetime.wait().await.unwrap();
    }

    #[tokio::test]
    async fn natural_exit_is_observed_without_close() {
        let child = cadre_process::tokio_command("sh")
            .args(["-c", "exit 7"])
            .spawn()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), ChildLifetime::new(child).wait())
            .await
            .unwrap()
            .unwrap();
    }
}
