//! A one-use socket bootstrapped by an encrypted, relay-authorized machine response.
//! These sockets carry relay frames and never enter the privileged local daemon handler.

use crate::channel::{ChannelError, PeerChannel};
use crate::RelayForwarder;
use cadre_crypto::{secretbox_open, secretbox_seal, Sealed};
use futures::{SinkExt, StreamExt};
use std::net::Ipv4Addr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot, watch};
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::http::{header, StatusCode};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

pub(crate) const OFFER: &str = "transport.loopback.offer";
pub(crate) const RESULT: &str = "transport.loopback.result";
const DEADLINE: Duration = Duration::from_secs(4);
const HELLO: &str = "cadre-loopback:hello:v1";
const ACCEPT: &str = "cadre-loopback:accept:v1";

#[derive(Debug)]
struct LoopbackChannel {
    open: AtomicBool,
    writes: mpsc::Sender<Write>,
    shutdown: watch::Sender<bool>,
}

#[derive(Debug)]
struct Write {
    wire: String,
    written: oneshot::Sender<()>,
}

#[async_trait::async_trait]
impl PeerChannel for LoopbackChannel {
    fn is_open(&self) -> bool {
        self.open.load(Ordering::Acquire)
    }

    async fn send(&self, wire: &str) -> Result<(), ChannelError> {
        if !self.is_open() {
            return Err(ChannelError::Closed);
        }
        let (written, receipt) = oneshot::channel();
        self.writes
            .try_send(Write {
                wire: wire.to_owned(),
                written,
            })
            .map_err(|_| ChannelError::Closed)?;
        receipt.await.map_err(|_| ChannelError::Closed)
    }

    async fn close(&self) {
        self.open.store(false, Ordering::Release);
        let _ = self.shutdown.send(true);
    }
}

pub(crate) async fn listen() -> std::io::Result<TcpListener> {
    TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await
}

pub(crate) async fn serve(
    listener: TcpListener,
    forwarder: RelayForwarder,
    user: String,
    secret: String,
    permit: tokio::sync::OwnedSemaphorePermit,
    mut epoch: watch::Receiver<u64>,
) {
    let handshake = tokio::select! {
        biased;
        _ = epoch.changed() => return,
        result = tokio::time::timeout(DEADLINE, authenticate(listener, &secret)) => result,
    };
    let Ok(Some(mut socket)) = handshake else {
        return;
    };
    drop(permit);
    let (tx, mut rx) = mpsc::channel(64);
    let (shutdown, mut stopping) = watch::channel(false);
    let channel = Arc::new(LoopbackChannel {
        open: AtomicBool::new(true),
        writes: tx,
        shutdown,
    });
    if !forwarder.attach_loopback_channel(&user, channel.clone()) {
        return;
    }
    if socket.send(Message::Text("ready".into())).await.is_err() {
        channel.close().await;
        return;
    }
    let (mut sink, mut stream) = socket.split();
    let mut reader_stop = stopping.clone();
    let reading_forwarder = forwarder.clone();
    let reading_user = user.clone();
    // Once dispatched, a command can finish even if the socket closes mid-await.
    let reader = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = reader_stop.changed() => break,
                next = stream.next() => match next {
                    Some(Ok(Message::Text(wire))) => {
                        if !reading_forwarder.loopback_admitted(&reading_user) { break; }
                        reading_forwarder.dispatch_loopback_frame(&reading_user, wire.as_str()).await;
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                    _ => break,
                }
            }
        }
    });
    let writer = async {
        loop {
            tokio::select! {
                _ = stopping.changed() => break,
                next = rx.recv() => {
                    let Some(Write { wire, written }) = next else { break };
                    if !forwarder.loopback_admitted(&user)
                        || !matches!(tokio::time::timeout(DEADLINE, sink.send(Message::Text(wire.into()))).await, Ok(Ok(()))) {
                        break;
                    }
                    let _ = written.send(());
                }
            }
        }
    };
    tokio::select! {
        biased;
        _ = epoch.changed() => {},
        _ = reader => {},
        () = writer => {},
    }
    channel.close().await;
}

async fn authenticate(listener: TcpListener, secret: &str) -> Option<WebSocketStream<TcpStream>> {
    loop {
        let (stream, _) = listener.accept().await.ok()?;
        // Authentication has an outer deadline; a failed proof does not consume the offer.
        if let Ok(Some(socket)) = tokio::time::timeout(
            Duration::from_millis(500),
            authenticate_socket(stream, secret),
        )
        .await
        {
            return Some(socket);
        }
    }
}

async fn authenticate_socket(
    stream: TcpStream,
    secret: &str,
) -> Option<WebSocketStream<TcpStream>> {
    stream.set_nodelay(true).ok()?;
    let policy = cadre_transport::OriginPolicy::default();
    #[allow(clippy::result_large_err)]
    // tokio-tungstenite's Callback trait fixes the Err type to ErrorResponse
    let check = |request: &Request, response: Response| {
        let mut origins = request.headers().get_all(header::ORIGIN).iter();
        let allowed = match (origins.next(), origins.next()) {
            (None, _) => true,
            (Some(origin), None) => origin
                .to_str()
                .is_ok_and(|origin| policy.allows(Some(origin))),
            _ => false,
        };
        if allowed && request.uri().path() == "/" {
            Ok(response)
        } else {
            let mut denied =
                tokio_tungstenite::tungstenite::handshake::server::ErrorResponse::new(None);
            *denied.status_mut() = StatusCode::FORBIDDEN;
            Err(denied)
        }
    };
    let config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
        .max_message_size(Some(cadre_webrtc::chunking::MAX_DATACHANNEL_MESSAGE_BYTES));
    let mut socket = tokio_tungstenite::accept_hdr_async_with_config(stream, check, Some(config))
        .await
        .ok()?;
    let hello = secretbox_seal(HELLO, secret).ok()?;
    let wire = serde_json::json!({ "nonce": hello.nonce, "ciphertext": hello.ciphertext });
    socket
        .send(Message::Text(wire.to_string().into()))
        .await
        .ok()?;
    let Message::Text(proof) = socket.next().await?.ok()? else {
        return None;
    };
    let proof: serde_json::Value = serde_json::from_str(proof.as_str()).ok()?;
    let sealed = Sealed {
        nonce: proof.get("nonce")?.as_str()?.to_owned(),
        ciphertext: proof.get("ciphertext")?.as_str()?.to_owned(),
    };
    (secretbox_open(&sealed, secret)?.as_str() == ACCEPT).then_some(socket)
}
