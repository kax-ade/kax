use std::future::Future;
use std::sync::Arc;
use tokio::sync::Semaphore;

#[cfg(test)]
struct AttachmentCleanup<C: FnOnce()>(Option<C>);

#[cfg(test)]
impl<C: FnOnce()> Drop for AttachmentCleanup<C> {
    fn drop(&mut self) {
        if let Some(cancel) = self.0.take() {
            cancel();
        }
    }
}

#[cfg(test)]
pub async fn await_attachment<T, F, C>(work: F, cancel: C) -> Result<T, String>
where
    F: Future<Output = Result<T, String>>,
    C: FnOnce(),
{
    let mut cleanup = AttachmentCleanup(Some(cancel));
    let result = work.await;
    if result.is_ok() {
        cleanup.0 = None;
    }
    result
}

pub async fn serialized<T, F>(requests: Arc<Semaphore>, work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: Future<Output = Result<T, String>> + Send + 'static,
{
    let permit = requests
        .try_acquire_owned()
        .map_err(|_| "A game request is already pending")?;
    // Dropping the IPC waiter detaches this task. The native callback or timeout still
    // owns the permit, so another request cannot overlap abandoned game execution.
    tokio::spawn(async move {
        let _permit = permit;
        work.await
    })
    .await
    .map_err(|_| "The native game request task failed")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::oneshot;

    #[tokio::test]
    async fn cancelled_attachment_settles_its_native_owner() {
        let (started_tx, started_rx) = oneshot::channel();
        let (cancel_tx, mut cancel_rx) = oneshot::channel();
        let waiting = tokio::spawn(await_attachment(
            async move {
                started_tx.send(()).unwrap();
                std::future::pending::<Result<(), String>>().await
            },
            move || {
                let _ = cancel_tx.send(());
            },
        ));
        started_rx.await.unwrap();
        waiting.abort();
        assert!(waiting.await.unwrap_err().is_cancelled());
        assert!(matches!(cancel_rx.try_recv(), Ok(())));
    }

    #[tokio::test]
    async fn confirmed_attachment_keeps_its_owner_but_failed_attachment_cleans_up() {
        let cleaned = Arc::new(std::sync::atomic::AtomicBool::new(false));
        for success in [true, false] {
            let cleanup = cleaned.clone();
            let answer = await_attachment(
                async move {
                    if success {
                        Ok(())
                    } else {
                        Err("attach failed".into())
                    }
                },
                move || cleanup.store(true, std::sync::atomic::Ordering::SeqCst),
            )
            .await;
            assert_eq!(answer.is_ok(), success);
            assert_eq!(cleaned.load(std::sync::atomic::Ordering::SeqCst), !success);
        }
    }

    #[tokio::test]
    async fn cancelling_the_waiter_cannot_release_an_executing_game_request() {
        let requests = Arc::new(Semaphore::new(1));
        let (started_tx, started_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        let (done_tx, done_rx) = oneshot::channel();
        let waiting = tokio::spawn(serialized(requests.clone(), async move {
            started_tx.send(()).unwrap();
            release_rx.await.unwrap();
            done_tx.send(()).unwrap();
            Ok(())
        }));
        started_rx.await.unwrap();
        waiting.abort();
        assert!(waiting.await.unwrap_err().is_cancelled());
        assert!(serialized(requests.clone(), async { Ok(()) })
            .await
            .is_err());
        release_tx.send(()).unwrap();
        done_rx.await.unwrap();
        while requests.available_permits() == 0 {
            tokio::task::yield_now().await;
        }
        assert!(serialized(requests, async { Ok(()) }).await.is_ok());
    }
}
