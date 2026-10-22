//! **Does anything answer at this address?** One short TCP connect, no bytes sent.
//!
//! The environment check asks this of every MCP server URL, proxy variable and base URL it finds,
//! *before* any chat or test turn spends a request on it (#1380 items 3 and 5). A connect is the
//! cheapest question that separates "nothing is listening" (refused, timed out, unresolvable) from
//! "something is", and it sends nothing — no credential, no request line — to whatever answers.

use std::time::Duration;

/// A host and port to connect to.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Address {
    pub host: String,
    pub port: u16,
}

impl std::fmt::Display for Address {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.host.contains(':') {
            write!(f, "[{}]:{}", self.host, self.port)
        } else {
            write!(f, "{}:{}", self.host, self.port)
        }
    }
}

/// The address a URL names, with the scheme's default port where it names none.
///
/// A value with no scheme (`127.0.0.1:7890`, which proxy variables often hold) is read as `http://`.
/// `None` for anything that names no host, or a scheme with no port to assume.
#[must_use]
pub fn address_of(value: &str) -> Option<Address> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    let parsed = match url::Url::parse(value) {
        Ok(url) if url.has_host() => url,
        // `localhost:8080` parses as scheme `localhost`; a bare `host:port` has no `//`.
        _ if !value.contains("://") => url::Url::parse(&format!("http://{value}")).ok()?,
        _ => return None,
    };
    let host = parsed
        .host_str()?
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    if host.is_empty() {
        return None;
    }
    let port = parsed.port().or_else(|| match parsed.scheme() {
        "http" | "ws" => Some(80),
        "https" | "wss" => Some(443),
        "socks" | "socks4" | "socks4a" | "socks5" | "socks5h" => Some(1080),
        _ => None,
    })?;
    Some(Address { host, port })
}

/// Whether `host` is this machine: a proxy on loopback is never routed through another proxy.
#[must_use]
pub fn is_loopback(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

/// Connect to `address` within `timeout`. `Err` is a short sentence about why nothing answered.
///
/// # Errors
/// When the name does not resolve, every resolved address refuses or fails, or the time runs out.
pub async fn probe(address: &Address, timeout: Duration) -> Result<(), String> {
    let attempt = async {
        let resolved: Vec<std::net::SocketAddr> =
            tokio::net::lookup_host((address.host.as_str(), address.port))
                .await
                .map_err(|_| format!("{} could not be resolved", address.host))?
                .take(16)
                .collect();
        if resolved.is_empty() {
            return Err(format!("{address} could not be resolved"));
        }
        // **Every address at once**: one that drops packets must not spend the whole budget while
        // the next would have answered at once, which would call a working server dead.
        let attempts = resolved.into_iter().map(|socket| {
            Box::pin(async move { tokio::net::TcpStream::connect(socket).await.map(drop) })
        });
        futures::future::select_ok(attempts)
            .await
            .map(drop)
            .map_err(|err| {
                if err.kind() == std::io::ErrorKind::ConnectionRefused {
                    format!("{address} refused the connection; nothing is listening there")
                } else {
                    format!("{address} could not be reached: {err}")
                }
            })
    };
    match tokio::time::timeout(timeout, attempt).await {
        Ok(answer) => answer,
        Err(_) => Err(format!(
            "{address} did not answer within {}s",
            timeout.as_secs_f32()
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(host: &str, port: u16) -> Option<Address> {
        Some(Address {
            host: host.to_string(),
            port,
        })
    }

    #[test]
    fn urls_and_bare_host_ports_name_their_address() {
        assert_eq!(
            address_of("http://127.0.0.1:8080/mcp"),
            at("127.0.0.1", 8080)
        );
        assert_eq!(
            address_of("https://api.example.com/v1"),
            at("api.example.com", 443)
        );
        assert_eq!(address_of("http://proxy.local"), at("proxy.local", 80));
        assert_eq!(address_of("socks5h://127.0.0.1"), at("127.0.0.1", 1080));
        assert_eq!(address_of("127.0.0.1:7890"), at("127.0.0.1", 7890));
        assert_eq!(address_of("localhost:7890"), at("localhost", 7890));
        assert_eq!(address_of("http://user:pw@[::1]:3128"), at("::1", 3128));
        assert_eq!(address_of(""), None);
        assert_eq!(address_of("file:///tmp/x"), None);
    }

    #[tokio::test]
    async fn a_listening_port_answers_and_a_closed_one_does_not() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let open = listener.local_addr().unwrap().port();
        let closed = {
            let spare = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            spare.local_addr().unwrap().port()
        };
        let timeout = Duration::from_secs(2);
        assert_eq!(
            probe(
                &Address {
                    host: "127.0.0.1".into(),
                    port: open
                },
                timeout
            )
            .await,
            Ok(())
        );
        let refused = probe(
            &Address {
                host: "127.0.0.1".into(),
                port: closed,
            },
            timeout,
        )
        .await;
        assert!(refused.is_err(), "{refused:?}");
        drop(listener);
    }
}
