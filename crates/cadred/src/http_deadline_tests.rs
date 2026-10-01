use super::*;
use crate::plugins::install::MAX_ARCHIVE_BYTES;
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
async fn bounded_asset_download_supports_more_than_json_limit_and_rejects_oversize() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    for limit in [9 * 1024 * 1024, 1024] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0u8; 4096];
            let _ = socket.read(&mut request).await;
            let bytes = vec![7u8; 9 * 1024 * 1024];
            let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", bytes.len());
            if socket.write_all(head.as_bytes()).await.is_ok() {
                let _ = socket.write_all(&bytes).await;
            }
        });
        let result = super::DaemonHttpTransport::default()
            .send_bounded(
                cadre_archive::HttpRequest {
                    method: "GET",
                    url: format!("http://{addr}/asset"),
                    headers: vec![],
                    body: None,
                },
                limit,
            )
            .await;
        if limit > 1024 {
            assert_eq!(result.unwrap().body.len(), limit);
        } else {
            assert!(matches!(result, Err(ArchiveError::ResponseTooLarge)));
        }
        server.await.unwrap();
    }
}

#[tokio::test]
async fn ordinary_requests_keep_the_30_second_deadline() {
    assert!(matches!(
        delayed_request(35, None).await,
        Err(ArchiveError::Timeout)
    ));
}

#[tokio::test]
async fn bounded_reader_refuses_oversize_before_the_server_finishes() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = [0; 4096];
        let _ = socket.read(&mut request).await;
        let _ = socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 9999999\r\n\r\n")
            .await;
        let _ = socket.write_all(&vec![0; 100_000]).await;
        std::future::pending::<()>().await;
    });
    let result = tokio::time::timeout(
        Duration::from_secs(2),
        DaemonHttpTransport::default().send_bounded(
            HttpRequest {
                method: "GET",
                url: format!("http://{address}/asset"),
                headers: vec![],
                body: None,
            },
            1024,
        ),
    )
    .await
    .unwrap();
    assert!(matches!(result, Err(ArchiveError::ResponseTooLarge)));
    server.abort();
}

/* ------------------------------------------------------------------ *
 * The deadline, from the body size
 * ------------------------------------------------------------------ */

/// **The defect this exists to prevent.** `asset-studio@0.3.1` — a 21 MiB archive — timed out
/// against a registry that was answering every other request in 0.1 s, because one flat 30 s
/// deadline covered both a relay authentication and a plugin upload. See the constants' docs.
#[test]
fn a_larger_body_is_given_a_longer_deadline() {
    let none = request_deadline(0);
    let small = request_deadline(254_786); // the packages that published on 2026-10-01
    let large = request_deadline(21_031_559); // asset-studio's native archive
    assert!(
        none < small && small < large,
        "the deadline must grow with the body: {none:?} {small:?} {large:?}"
    );
    // The specific numbers, asserted rather than described, so a change to either constant has to
    // come here and say so: 30 s + 21_031_559/102_400 = 30 + 205 = 235 s.
    assert_eq!(none, Duration::from_secs(30));
    assert_eq!(large, Duration::from_secs(235));
}

/// The floor, and that it is a floor rather than a default: a request with no body — or one so small
/// the per-byte term rounds to zero — still gets the whole floor.
#[test]
fn a_bodyless_request_gets_the_floor_and_never_less() {
    assert_eq!(request_deadline(0), REQUEST_FLOOR);
    for bytes in [1, 500, 1024, ASSUMED_UPLINK_BYTES_PER_SEC as usize - 1] {
        assert_eq!(
            request_deadline(bytes),
            REQUEST_FLOOR,
            "{bytes} bytes is under one second of transfer, so the deadline stays at the floor"
        );
    }
    // And nothing can produce a deadline *below* the floor, whatever it is handed.
    for bytes in [0, 1, 1_000_000, usize::MAX / 2] {
        assert!(request_deadline(bytes) >= REQUEST_FLOOR);
    }
}

/// The ceiling, and that it actually binds — a huge body must not buy an unbounded deadline.
#[test]
fn an_enormous_body_is_capped_rather_than_unbounded() {
    let at_the_cap = request_deadline(MAX_ARCHIVE_BYTES as usize);
    assert!(
        at_the_cap < REQUEST_CEILING,
        "the legal maximum is under the ceiling"
    );
    // Anything past what the per-byte term can spend is clamped, and stays clamped. `usize::MAX`
    // alone covers "absurd", and a literal like `1 << 40` would not compile on a 32-bit target where
    // `usize` is 32 bits wide — a shift that large overflows the type.
    for bytes in [usize::MAX, usize::MAX / 2] {
        assert_eq!(
            request_deadline(bytes),
            REQUEST_CEILING,
            "an absurd body must not exceed the ceiling"
        );
    }
    // **The overflow direction specifically.** `body_bytes as u64` of a `usize` on a 32-bit target
    // is fine, but the multiply that would be the obvious way to write this is not: this asserts the
    // saturating path by handing it a value whose seconds exceed the ceiling by a wide margin.
    assert!(request_deadline(usize::MAX) <= REQUEST_CEILING);
}

/// The ceiling leaves room for everything legal, so it is a bound on nonsense rather than a second
/// deadline that real uploads meet.
///
/// **This is the assertion that would have caught the first version of this change**, which set the
/// ceiling to 600 s — enough for 55 MiB, while the largest archive the transport may legally carry
/// is 256 MiB. That would have replaced one too-short deadline with another, quieter one, arriving
/// only for packages big enough to be rare. The ceiling is now derived from the cap and this holds
/// the two together: raise `MAX_ARCHIVE_BYTES` and this test fails until the ceiling follows.
#[test]
fn the_ceiling_does_not_truncate_a_legal_upload() {
    let transfer_seconds =
        (REQUEST_CEILING - REQUEST_FLOOR).as_secs() * ASSUMED_UPLINK_BYTES_PER_SEC;
    assert!(
        transfer_seconds >= MAX_ARCHIVE_BYTES,
        "the ceiling allows {transfer_seconds} bytes, less than the {MAX_ARCHIVE_BYTES} a package may be"
    );
    // And the cap itself gets a real deadline rather than sitting exactly on the ceiling, so the
    // largest legal upload is bounded by its own size rather than by the clamp.
    assert!(request_deadline(MAX_ARCHIVE_BYTES as usize) < REQUEST_CEILING);
}

/// **The measurement, on a real 21 MiB body.** A loopback server that reads the whole request before
/// answering, so the client genuinely has to write 21 MiB — the shape of the `asset-studio` upload
/// that timed out twice on 2026-10-01, with no registry and nothing outward-facing involved.
///
/// Returns how long the send took, or `None` if it hit the deadline.
async fn time_a_real_upload(
    bytes: usize,
    deadline: Option<Duration>,
) -> (Result<HttpResponse, ArchiveError>, Duration) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        // **Read the headers, then exactly `Content-Length` bytes, then answer.** An earlier version
        // of this helper read to EOF, which deadlocks against this client: the client writes its
        // body and then waits for a response without closing its write half, so neither side moves
        // and only the deadline ends the request. It made the test report the *deadline* as the
        // transfer time — a 235.00 s "measurement" that was exactly `request_deadline(21 MiB)`, and
        // therefore a measurement of nothing. Found by the number being identical twice.
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            if stream.read(&mut byte).await.unwrap_or(0) == 0 {
                return 0;
            }
            head.push(byte[0]);
        }
        let declared: usize = String::from_utf8_lossy(&head)
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse().ok())?
            })
            .unwrap_or(0);
        let mut seen = 0usize;
        let mut buffer = vec![0u8; 64 * 1024];
        while seen < declared {
            match stream.read(&mut buffer).await {
                Ok(0) => break,
                Ok(n) => seen += n,
                Err(_) => break,
            }
        }
        let _ = stream
            .write_all(b"HTTP/1.1 201 Created\r\nContent-Length: 2\r\n\r\n{}")
            .await;
        seen
    });
    let request = HttpRequest {
        method: "PUT",
        url: format!("http://{address}/upload"),
        headers: vec![("content-type".to_string(), "application/gzip".to_string())],
        body: Some(vec![0u8; bytes]),
    };
    let started = std::time::Instant::now();
    let result = match deadline {
        Some(deadline) => {
            DaemonHttpTransport::new()
                .send_with_timeout(request, deadline)
                .await
        }
        None => DaemonHttpTransport::new().send(request).await,
    };
    let elapsed = started.elapsed();
    server.abort();
    // **The error is returned rather than folded into an `Option`.** An earlier version mapped every
    // failure to `None`, so the timeout test below would have passed for a connection or write
    // failure just as well — it proved "something went wrong", not "the deadline fired".
    (result, elapsed)
}

/// The measurement: a 21 MiB upload completes in well under the old flat 30 s on loopback, so this
/// test cannot *reproduce* the deployed failure — and saying so is the honest result rather than
/// pretending otherwise.
///
/// What it does establish is the two ends of the claim: that this transport can carry a 21 MiB body
/// at all, and that the deadline it is given for one is far above what the transfer needs locally.
/// The deployed timeout happened over a CI runner's uplink to a remote registry, which is not
/// reproducible from a test; the size and the assumed floor rate in `ASSUMED_UPLINK_BYTES_PER_SEC`
/// are what justify the new number for that case.
#[tokio::test]
async fn a_twenty_one_mib_upload_is_carried_and_measured() {
    let bytes = 21_031_559; // asset-studio's linux-x64 archive, the exact size that failed
    let (outcome, elapsed) = time_a_real_upload(bytes, None).await;
    let response = outcome.expect("a 21 MiB upload must succeed on loopback");
    // The server answered `201`, so the whole body reached it and the reply came back — that is what
    // makes this a transfer rather than just a write that did not error.
    assert_eq!(
        response.status, 201,
        "the server's own status must come back"
    );
    // Generous, because this is a shared machine under other agents' load; the number being asserted
    // is that it is far inside the *old* 30 s deadline, not a performance claim. The observed figure
    // on an idle machine is milliseconds, so a body of this size is not itself the problem.
    eprintln!("21 MiB upload on loopback: {elapsed:?} (old flat deadline: 30 s)");
    assert!(
        elapsed < Duration::from_secs(25),
        "21 MiB took {elapsed:?} on loopback; the old flat deadline was 30 s, and the point of this \
         test is that the failure was the remote uplink rather than the body itself"
    );
}

/// The same upload against a deadline that cannot carry it, on **paused virtual time** so the
/// result does not depend on how loaded the machine is.
///
/// An earlier version used a 1 ms deadline against a 4 MiB loopback body and passed alone but failed
/// in a full run: on an idle machine the write beats the timer, under load it does not. A test whose
/// verdict is a race is worse than no test, because it teaches people to re-run rather than to look.
///
/// Virtual time removes the race rather than narrowing it. The clock does not advance while the
/// client is runnable, so the deadline can only fire when nothing can make progress — which is what
/// "the body does not fit in the deadline" actually means.
#[tokio::test(start_paused = true)]
async fn a_deadline_that_cannot_carry_the_body_reports_a_timeout() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut buffer = vec![0u8; 1024];
        while let Ok(read) = stream.read(&mut buffer).await {
            if read == 0 {
                break;
            }
        }
        std::future::pending::<()>().await;
    });
    let outcome = DaemonHttpTransport::new()
        .send_with_timeout(
            HttpRequest {
                method: "PUT",
                url: format!("http://{address}/upload"),
                headers: vec![],
                body: Some(vec![0u8; 4 * 1024 * 1024]),
            },
            Duration::from_millis(1),
        )
        .await;
    server.abort();
    assert!(
        matches!(outcome, Err(ArchiveError::Timeout)),
        "expected a deadline, not a transport failure: {outcome:?}"
    );
}

/// **`send` itself applies the deadline the body earns — the wiring, not the arithmetic.**
///
/// Every other test here would pass with `send` reverted to a flat floor, which is how this one came
/// to exist: an independent review pointed out that nothing connected `request_deadline` to the call
/// that uses it, so the fix could be silently undone. This runs on **paused virtual time**, so it is
/// deterministic and instant: the server accepts and never answers, and the clock is advanced by
/// hand to find exactly when the client gives up.
///
/// Two bodies, same server, same elapsed virtual time: the small one must be over by the floor, and
/// the large one must still be waiting. That is the difference the fix makes, asserted on the wire.
#[tokio::test(start_paused = true)]
async fn send_waits_for_a_large_body_longer_than_a_small_one() {
    async fn deadline_for(body_bytes: usize) -> Option<Duration> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            // Accept and read, but never answer: the client's only way out is its deadline.
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buffer = vec![0u8; 64 * 1024];
            while let Ok(read) = stream.read(&mut buffer).await {
                if read == 0 {
                    break;
                }
            }
            std::future::pending::<()>().await;
        });
        let transport = DaemonHttpTransport::new();
        let request = || HttpRequest {
            method: "PUT",
            url: format!("http://{address}/upload"),
            headers: vec![],
            body: Some(vec![0u8; body_bytes]),
        };
        let started = tokio::time::Instant::now();
        let outcome = transport.send(request()).await;
        let elapsed = started.elapsed();
        server.abort();
        // **The variant, not `is_err`.** `ArchiveError::Timeout` specifically: a connection or write
        // failure would mean this test proved nothing about the deadline.
        assert!(
            matches!(outcome, Err(ArchiveError::Timeout)),
            "expected a timeout, got {outcome:?}"
        );
        Some(elapsed)
    }

    // A bodyless request gets the floor: it must be over by then, and not before.
    let small = deadline_for(0).await.expect("a timeout");
    assert_eq!(small, REQUEST_FLOOR);

    // 21 MiB earns 235s, so at the floor it must *still be running* — which is the whole fix. The
    // join below is what proves it: this future only completes if `send` outlasted the floor.
    let large = deadline_for(21_031_559).await.expect("a timeout");
    assert_eq!(large, request_deadline(21_031_559));
    assert!(
        large > REQUEST_FLOOR,
        "a 21 MiB body must outlast the floor, or `send` is not using the body size: {large:?}"
    );
}
