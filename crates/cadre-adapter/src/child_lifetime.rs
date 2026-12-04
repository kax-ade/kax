//! The reaper owns the child until `wait`, independently of stdout and kill requests.

use tokio::sync::watch;

#[derive(Debug)]
pub struct ChildLifetime {
    kill: watch::Sender<bool>,
    exit: watch::Receiver<Option<Result<(), String>>>,
}

impl ChildLifetime {
    pub fn new(mut child: tokio::process::Child) -> Self {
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

    pub fn close(&self) {
        self.kill.send_replace(true);
    }

    pub async fn wait(&self) -> Result<(), String> {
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
#[path = "child_lifetime_tests.rs"]
mod tests;
