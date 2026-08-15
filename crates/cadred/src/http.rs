//! The `fetch` `cadre-archive` refuses to link, supplied where that crate says it belongs.
//!
//! `cadre-archive/src/http.rs` makes an explicit trade: the archive crate takes an
//! [`HttpTransport`] rather than bringing its own client, because "the daemon already needs an HTTP
//! client for the relay uplink; making the archive path bring its own would mean two connection
//! pools, two TLS backends and two sets of proxy/CA settings that can disagree". This file is that
//! one client — and it is the *only* implementation of the trait in the workspace outside test
//! modules, which is why nothing could construct a `RelayForwarder` before this crate existed.
//!
//! # Why not `reqwest`
//!
//! The rejected alternative is named in the same header: ~80 crates in a workspace whose stated
//! purpose is footprint. The volume this transport carries is a relay authentication, a machine
//! record and the archive's chunk registrations — single-digit requests per minute, none of them
//! latency-critical. So `Connection: close`, one TCP connection per request, no pool. That choice
//! removes response framing entirely: **the body is everything up to EOF**, so neither
//! `Content-Length` nor chunked transfer-encoding has to be parsed, and the class of bug where a
//! keep-alive connection desynchronises after a mis-framed response cannot occur.
//!
//! # The TLS gap, stated rather than discovered
//!
//! `https://` is **refused**, loudly, at request time. That is not a shortcut taken here: nothing in
//! this workspace speaks TLS today — `cadre-relay-client` pins `tokio-tungstenite = "0.30"` with no
//! TLS feature, so the *WebSocket* uplink cannot reach a `wss://` relay either. A daemon that
//! silently failed to archive against an `https://` relay would be worse than one that says, on the
//! first request, exactly which dependency is missing. When TLS is added to the relay client, this
//! is one `tokio-rustls` connector away from following it, and the refusal below is the marker for
//! where.

use async_trait::async_trait;
use cadre_archive::{ArchiveError, HttpRequest, HttpResponse, HttpTransport};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

/// How long one request may take end to end. Generous: an archive chunk registration on a slow
/// link is not a failure, and the retry policy above this belongs to `SessionArchiver`.
const REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// A response larger than this is not something the relay's JSON APIs produce.
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

/// Plain-HTTP transport over `tokio::net`.
#[derive(Debug, Default)]
pub struct PlainHttpTransport;

struct Target {
    authority: String,
    path: String,
    host_header: String,
}

/// Headers this transport generates itself. A caller supplying one of them would produce a
/// duplicate, and duplicate `content-length` / `transfer-encoding` is request smuggling rather than
/// a cosmetic problem. Nothing in `cadre-archive` sets any of these, so a hit here is a bug in the
/// caller and is reported as one instead of being silently deduplicated.
const GENERATED_HEADERS: [&str; 4] = ["host", "connection", "content-length", "transfer-encoding"];

fn parse(url: &str) -> Result<Target, String> {
    if let Some(rest) = url.strip_prefix("https://") {
        let host = rest.split('/').next().unwrap_or(rest);
        return Err(format!(
            "cadred cannot reach {host} over https: this build links no TLS stack, and neither              does its relay WebSocket client (cadre-relay-client pins tokio-tungstenite without a              TLS feature). Point the daemon at an http:// relay, or add TLS to both."
        ));
    }
    let rest = url.strip_prefix("http://").ok_or_else(|| {
        format!("{url} is not an http:// URL; cadred builds relay requests from the binding's relayUrl")
    })?;
    // The authority ends at the first `/`, `?` or `#`. Splitting on `/` alone made `host?x` an
    // authority, which fails to resolve with a message about a hostname nobody wrote.
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, path) = rest.split_at(end);
    if authority.is_empty() {
        return Err(format!("{url} has no host"));
    }
    // An IPv6 literal is bracketed and full of colons, so "does it contain `:`" is the wrong
    // question — `[::1]` would be read as already carrying a port. The port, if any, follows the
    // closing bracket.
    let has_port = match authority.rfind(']') {
        Some(bracket) => authority[bracket + 1..].starts_with(':'),
        None => authority.contains(':'),
    };
    let path = if path.is_empty() { "/".to_string() } else { path.to_string() };
    // A request target is interpolated into the request line, so it is exactly as dangerous as a
    // header value: a space or a CRLF in it ends the line early and whatever follows becomes HTTP
    // syntax of the sender's choosing.
    if path.chars().any(char::is_whitespace) {
        return Err(format!("{url} has a path containing whitespace, which cannot be sent"));
    }
    Ok(Target {
        // A URL with no explicit port is port 80. Spelled out because `TcpStream::connect` takes an
        // authority and would otherwise fail with "invalid socket address" on the common case.
        authority: if has_port { authority.to_string() } else { format!("{authority}:80") },
        path,
        host_header: authority.to_string(),
    })
}

#[async_trait]
impl HttpTransport for PlainHttpTransport {
    async fn send(&self, request: HttpRequest) -> Result<HttpResponse, ArchiveError> {
        let target = parse(&request.url).map_err(ArchiveError::Transport)?;
        tokio::time::timeout(REQUEST_TIMEOUT, exchange(&target, &request))
            .await
            .map_err(|_| ArchiveError::Transport(format!("{} timed out", request.url)))?
            .map_err(|e| ArchiveError::Transport(format!("{}: {e}", request.url)))
    }
}

async fn exchange(target: &Target, request: &HttpRequest) -> std::io::Result<HttpResponse> {
    let mut stream = tokio::net::TcpStream::connect(&target.authority).await?;
    let body = request.body.as_deref().unwrap_or(&[]);
    let mut head = format!(
        "{} {} HTTP/1.1\r\nhost: {}\r\nconnection: close\r\ncontent-length: {}\r\n",
        request.method,
        target.path,
        target.host_header,
        body.len()
    );
    for (name, value) in &request.headers {
        // Header injection is a real hazard here: `value` carries a bearer token and, for the
        // archive routes, an object key derived from ids. A CR or LF in either would let a caller
        // append headers or a second request. Refusing is the only safe answer — dropping the
        // header would send an *unauthenticated* request that the relay might answer.
        if name.contains(['\r', '\n', ':', ' ']) || value.contains(['\r', '\n']) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("header {name} contains a character that cannot appear in a request"),
            ));
        }
        if GENERATED_HEADERS.contains(&name.to_ascii_lowercase().as_str()) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!(
                    "header {name} is generated by this transport; a second one would make the \
                     request's framing ambiguous"
                ),
            ));
        }
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await?;
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    stream.flush().await?;

    let mut raw = Vec::new();
    // `MAX_RESPONSE_BYTES + 1`, and the `+ 1` is the whole point: `take(n).read_to_end` reports a
    // clean EOF at exactly `n`, so a cap of `n` would turn an over-limit response into a *truncated
    // success* — a JSON body cut in half, parsed as a protocol error rather than as the transport
    // failure it is. Reading one byte past the cap is how "exactly at the limit" is told from
    // "over it".
    tokio::io::AsyncReadExt::take(&mut stream, MAX_RESPONSE_BYTES as u64 + 1)
        .read_to_end(&mut raw)
        .await?;
    if raw.len() > MAX_RESPONSE_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("the response exceeded {MAX_RESPONSE_BYTES} bytes"),
        ));
    }
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidData, "no header terminator"))?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidData, "no status line"))?;
    Ok(HttpResponse { status, body: decode_body(&head, &raw[split + 4..])? })
}

/// The response body, framed the way the *response* says rather than the way the request asked for.
///
/// This function is a correction. An earlier version of this file asserted that `Connection: close`
/// "makes EOF the frame, so neither `Content-Length` nor chunked transfer-encoding has to be
/// parsed". That is false, and the falsity is not theoretical: `Connection: close` constrains reuse
/// of the connection, not the framing an HTTP/1.1 server chooses, and a server streaming a JSON
/// response it has not sized will send `Transfer-Encoding: chunked` and then close. The body would
/// have come back with hex chunk sizes interleaved through it, and `serde_json` would have reported
/// a malformed relay reply for a reply that was perfectly well formed.
///
/// Three cases, in the order RFC 9112 §6 puts them:
///
/// 1. `Transfer-Encoding: chunked` — decode the chunks; the trailer section is discarded, because
///    nothing in the relay or archive API reads one.
/// 2. `Content-Length: n` — take `n` bytes, and refuse a short read: a truncated body that looks
///    complete is exactly the failure mode this whole function exists to remove.
/// 3. Neither — EOF is the frame, which is what the original code assumed universally.
fn decode_body(head: &str, body: &[u8]) -> std::io::Result<Vec<u8>> {
    let header = |name: &str| -> Option<String> {
        head.lines()
            .skip(1)
            .find(|line| line.to_ascii_lowercase().starts_with(&format!("{name}:")))
            .and_then(|line| line.split_once(':'))
            .map(|(_, value)| value.trim().to_ascii_lowercase())
    };
    if header("transfer-encoding").is_some_and(|value| value.contains("chunked")) {
        return decode_chunked(body);
    }
    if let Some(length) = header("content-length").and_then(|value| value.parse::<usize>().ok()) {
        if body.len() < length {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                format!("the response promised {length} bytes and delivered {}", body.len()),
            ));
        }
        return Ok(body[..length].to_vec());
    }
    Ok(body.to_vec())
}

fn decode_chunked(mut body: &[u8]) -> std::io::Result<Vec<u8>> {
    let malformed = || std::io::Error::new(std::io::ErrorKind::InvalidData, "malformed chunked body");
    let mut out = Vec::new();
    loop {
        let line_end = body.windows(2).position(|w| w == b"\r\n").ok_or_else(malformed)?;
        let line = std::str::from_utf8(&body[..line_end]).map_err(|_| malformed())?;
        // A chunk size may carry `;ext=value` extensions, which are ignored.
        let size = usize::from_str_radix(line.split(';').next().unwrap_or(line).trim(), 16)
            .map_err(|_| malformed())?;
        body = &body[line_end + 2..];
        if size == 0 {
            return Ok(out);
        }
        if body.len() < size + 2 {
            return Err(malformed());
        }
        out.extend_from_slice(&body[..size]);
        body = &body[size + 2..];
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn serve(response: &'static [u8]) -> (std::net::SocketAddr, tokio::task::JoinHandle<Vec<u8>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let handle = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.expect("accept");
            // Read the request head only: the client closes its write side after the body, but a
            // read to EOF here would deadlock against a client waiting for the response.
            let mut seen = Vec::new();
            let mut buffer = [0u8; 1024];
            loop {
                let read = socket.read(&mut buffer).await.expect("read");
                seen.extend_from_slice(&buffer[..read]);
                if read == 0 || seen.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            socket.write_all(response).await.expect("write");
            socket.shutdown().await.expect("shutdown");
            seen
        });
        (addr, handle)
    }

    #[tokio::test]
    async fn a_post_carries_its_headers_and_body_and_reads_the_status_back() {
        let (addr, server) = serve(b"HTTP/1.1 201 Created\r\ncontent-type: application/json\r\n\r\n{\"ok\":true}").await;
        let response = PlainHttpTransport
            .send(HttpRequest {
                method: "POST",
                url: format!("http://{addr}/relay/v1/auth"),
                headers: vec![("authorization".into(), "Bearer abc".into())],
                body: Some(b"{\"k\":1}".to_vec()),
            })
            .await
            .expect("exchange");
        assert_eq!(response.status, 201);
        assert!(response.ok());
        assert_eq!(response.text(), "{\"ok\":true}");
        let request = String::from_utf8(server.await.expect("server")).expect("utf8");
        assert!(request.starts_with("POST /relay/v1/auth HTTP/1.1\r\n"), "{request}");
        assert!(request.contains("\r\nauthorization: Bearer abc\r\n"), "{request}");
        assert!(request.contains("\r\ncontent-length: 7\r\n"), "{request}");
        assert!(request.contains("\r\nconnection: close\r\n"), "{request}");
    }

    #[tokio::test]
    async fn a_500_is_a_response_and_not_a_transport_failure() {
        // The distinction `SessionArchiver` branches on: a server that answered must not look like
        // a server that could not be reached, or a permanent refusal gets retried forever.
        let (addr, _server) = serve(b"HTTP/1.1 500 Internal Server Error\r\n\r\nboom").await;
        let response = PlainHttpTransport
            .send(HttpRequest { method: "GET", url: format!("http://{addr}/x"), headers: vec![], body: None })
            .await
            .expect("a 500 is Ok(response)");
        assert_eq!(response.status, 500);
        assert!(!response.ok());
        assert_eq!(response.text(), "boom");
    }

    #[tokio::test]
    async fn a_chunked_response_is_decoded_rather_than_handed_back_with_its_chunk_sizes() {
        // The bug the original `Connection: close makes EOF the frame` comment would have shipped.
        // A server streaming JSON it has not sized answers exactly like this, and the undecoded
        // body would have reached `serde_json` as `b\r\n{"ok":true}\r\n0\r\n\r\n`.
        let (addr, _server) = serve(
            b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nTransfer-Encoding: chunked\r\n\r\nb\r\n{\"ok\":true}\r\n0\r\n\r\n",
        )
        .await;
        let response = PlainHttpTransport
            .send(HttpRequest { method: "GET", url: format!("http://{addr}/x"), headers: vec![], body: None })
            .await
            .expect("exchange");
        assert_eq!(response.text(), "{\"ok\":true}");
    }

    #[tokio::test]
    async fn a_body_shorter_than_its_content_length_is_a_failure_and_not_a_short_reply() {
        // A connection cut mid-body. Returning the prefix would report a malformed relay reply for
        // a reply that was never fully sent — a permanent-looking error from a transient fault.
        let (addr, _server) = serve(b"HTTP/1.1 200 OK\r\ncontent-length: 40\r\n\r\n{\"ok\":true}").await;
        let err = PlainHttpTransport
            .send(HttpRequest { method: "GET", url: format!("http://{addr}/x"), headers: vec![], body: None })
            .await
            .expect_err("a truncated body must not look complete");
        assert!(err.to_string().contains("promised 40 bytes"), "{err}");
    }

    #[tokio::test]
    async fn surplus_bytes_past_content_length_do_not_reach_the_body() {
        let (addr, _server) =
            serve(b"HTTP/1.1 200 OK\r\ncontent-length: 4\r\n\r\ntrue-and-then-some").await;
        let response = PlainHttpTransport
            .send(HttpRequest { method: "GET", url: format!("http://{addr}/x"), headers: vec![], body: None })
            .await
            .expect("exchange");
        assert_eq!(response.text(), "true");
    }

    #[tokio::test]
    async fn a_caller_supplied_framing_header_is_refused() {
        // Two `content-length`s is request smuggling through any intermediary, not a duplicate.
        let (addr, _server) = serve(b"HTTP/1.1 200 OK\r\n\r\n").await;
        let err = PlainHttpTransport
            .send(HttpRequest {
                method: "POST",
                url: format!("http://{addr}/x"),
                headers: vec![("Content-Length".into(), "0".into())],
                body: Some(b"{}".to_vec()),
            })
            .await
            .expect_err("a generated header must be refused");
        assert!(err.to_string().contains("Content-Length"), "{err}");
    }

    #[test]
    fn the_authority_ends_at_the_first_slash_question_mark_or_hash() {
        let target = parse("http://relay.example.com?token=x").expect("parse");
        assert_eq!(target.authority, "relay.example.com:80");
        assert_eq!(target.host_header, "relay.example.com");
        assert_eq!(target.path, "?token=x");
    }

    #[test]
    fn an_ipv6_literal_without_a_port_still_gets_one() {
        // `[::1]` is full of colons and has no port; "contains a colon" would have concluded
        // otherwise and handed `TcpStream::connect` an address with no port at all.
        let target = parse("http://[::1]/x").expect("parse");
        assert_eq!(target.authority, "[::1]:80");
        assert_eq!(parse("http://[::1]:9000/x").expect("parse").authority, "[::1]:9000");
    }

    #[test]
    fn a_request_target_containing_whitespace_is_refused() {
        // The request line is `METHOD <target> HTTP/1.1`; whitespace in the target ends it early
        // and whatever follows becomes HTTP syntax of the URL's choosing.
        assert!(parse("http://h/a b").is_err());
        assert!(parse("http://h/a\r\nx: 1").is_err());
    }

    #[tokio::test]
    async fn https_is_refused_by_name_rather_than_attempted() {
        let err = PlainHttpTransport
            .send(HttpRequest {
                method: "GET",
                url: "https://relay.example.com/x".into(),
                headers: vec![],
                body: None,
            })
            .await
            .expect_err("https must be refused");
        let message = err.to_string();
        assert!(message.contains("relay.example.com"), "{message}");
        assert!(message.contains("TLS"), "{message}");
    }

    #[tokio::test]
    async fn a_header_value_carrying_a_newline_is_refused_rather_than_sent() {
        // Header injection with a bearer token in hand is the one failure here that is a security
        // bug rather than an outage.
        let (addr, _server) = serve(b"HTTP/1.1 200 OK\r\n\r\n").await;
        let err = PlainHttpTransport
            .send(HttpRequest {
                method: "GET",
                url: format!("http://{addr}/x"),
                headers: vec![("authorization".into(), "Bearer a\r\nx-admin: 1".into())],
                body: None,
            })
            .await
            .expect_err("injection must be refused");
        assert!(err.to_string().contains("authorization"), "{err}");
    }
}
