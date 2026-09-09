use super::*;
use std::time::Duration;

async fn delayed_request(
    delay: u64,
    timeout: Option<Duration>,
) -> Result<HttpResponse, ArchiveError> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let started = Arc::new(tokio::sync::Notify::new());
    let entered = started.clone();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut header = Vec::new();
        while !header.ends_with(b"\r\n\r\n") {
            header.push(stream.read_u8().await.unwrap());
        }
        let sleep = tokio::time::sleep(Duration::from_secs(delay));
        tokio::pin!(sleep);
        entered.notify_one();
        sleep.await;
        let _ = stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")
            .await;
    });
    let request = HttpRequest {
        method: "GET",
        url: format!("http://{address}/source"),
        headers: vec![],
        body: None,
    };
    let client = tokio::spawn(async move {
        // The existing proxy policy remains active; loopback tests inject no proxy.
        let transport = DaemonHttpTransport::new();
        match timeout {
            Some(timeout) => transport.send_with_timeout(request, timeout).await,
            None => transport.send(request).await,
        }
    });
    started.notified().await;
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(31)).await;
    tokio::task::yield_now().await;
    if timeout.is_some() {
        assert!(
            !client.is_finished(),
            "source request must survive the former 30 second deadline"
        );
    }
    tokio::time::advance(Duration::from_secs(delay.saturating_sub(31) + 1)).await;
    tokio::time::resume();
    let result = client.await.unwrap();
    server.abort();
    result
}

#[tokio::test]
async fn source_response_after_35_seconds_uses_its_120_second_deadline() {
    assert_eq!(
        delayed_request(35, Some(Duration::from_secs(120)))
            .await
            .unwrap()
            .status,
        200
    );
}

#[tokio::test]
async fn source_request_still_expires_after_120_seconds() {
    assert!(matches!(
        delayed_request(125, Some(Duration::from_secs(120))).await,
        Err(ArchiveError::Timeout)
    ));
}

#[tokio::test]
async fn ordinary_requests_keep_the_30_second_deadline() {
    assert!(matches!(
        delayed_request(35, None).await,
        Err(ArchiveError::Timeout)
    ));
}
