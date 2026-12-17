//! One offerer per connected machine. The socket carries admission and signaling
//! even when encrypted application frames are travelling over the data channel.

use super::{Inner, RelayTransportClient};
use crate::channel::{self, Floor, NoChannel, OutboundChannel, WebRtcChannel};
use kax_protocol::generated::{RelayFrame, SignalMessage};
use kax_relay_client::RelayClient;
use kax_webrtc::{PeerRole, SignalingChannel, WebRtcDataPath, WebRtcDataPathOptions};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, Weak,
};
use std::time::Duration;
use tokio::sync::{mpsc, watch};

#[derive(Debug)]
struct Socket(RelayClient, Weak<Inner>);
impl Floor for Socket {
    fn send(&self, frame: &RelayFrame) {
        if let Err(err) = self.0.send_frame(frame) {
            if let Some(inner) = self.1.upgrade() {
                (inner.log)(&format!("[kax:relay] socket refused a queued frame: {err}"));
            }
        }
    }
}

#[derive(Debug)]
struct Bus {
    client: RelayClient,
    online: watch::Receiver<bool>,
    tx: mpsc::UnboundedSender<SignalMessage>,
    rx: Mutex<Option<mpsc::UnboundedReceiver<SignalMessage>>>,
}

impl SignalingChannel for Bus {
    fn subscribe(&self) -> mpsc::UnboundedReceiver<SignalMessage> {
        self.rx.lock().unwrap().take().expect("one path per offer")
    }
    fn send_signal(&self, msg: SignalMessage) {
        // An intervening disconnect invalidates the attempt even if the socket
        // has already rejoined by the time an ICE candidate arrives.
        if matches!(self.online.has_changed(), Ok(false)) {
            let _ = self.client.send_signal(&msg);
        }
    }
}

pub(super) struct Link {
    pub outbound: OutboundChannel,
    pub sessions: std::collections::HashMap<String, Admission>,
    online: watch::Sender<bool>,
    bus: Arc<Mutex<Option<Arc<Bus>>>>,
    done: tokio::task::JoinHandle<()>,
}

#[derive(PartialEq)]
pub(super) enum Admission {
    Denied,
    Joined,
    Admitted,
}

impl Link {
    pub fn start(inner: &Arc<Inner>, client: RelayClient) -> Self {
        let socket = Arc::new(Socket(client, Arc::downgrade(inner)));
        let (outbound, pump) = channel::attach(
            Arc::new(NoChannel),
            socket.clone(),
            inner.log.clone(),
            inner.machine_id.clone(),
        );
        let (online, mut state) = watch::channel(true);
        let bus = Arc::new(Mutex::new(None));
        let slot = bus.clone();
        let queue = outbound.clone();
        let done = tokio::spawn(async move {
            let run = async move {
                let mut delay = 1;
                loop {
                    if *state.borrow_and_update() {
                        let Some(inner) = socket.1.upgrade() else {
                            break;
                        };
                        let attempt =
                            attempt(inner, &socket.0, &queue, &slot, state.clone(), &mut delay);
                        let interrupted = tokio::select! {
                            biased;
                            _ = state.changed() => true,
                            () = attempt => false,
                        };
                        let old = queue.swap(Arc::new(NoChannel));
                        slot.lock().unwrap().take();
                        old.close().await;
                        if state.has_changed().is_err() {
                            break;
                        }
                        if interrupted {
                            delay = 1;
                            continue;
                        }
                        tokio::select! {
                            _ = state.changed() => {}
                            () = tokio::time::sleep(Duration::from_secs(delay)) => {
                                delay = (delay*2).min(30);
                            }
                        }
                    } else {
                        delay = 1;
                        if state.changed().await.is_err() {
                            break;
                        }
                    }
                    if state.has_changed().is_err() {
                        break;
                    }
                }
            };
            tokio::join!(run, pump);
        });
        Self {
            outbound,
            sessions: Default::default(),
            online,
            bus,
            done,
        }
    }

    pub fn signal(&self, msg: SignalMessage) {
        if let Some(bus) = self.bus.lock().unwrap().as_ref() {
            let _ = bus.tx.send(msg);
        }
    }

    pub fn set_online(&self, online: bool) {
        self.online.send_replace(online);
    }

    pub async fn stop(self) {
        drop(self.online);
        drop(self.outbound);
        let _ = self.done.await;
    }
}

async fn attempt(
    inner: Arc<Inner>,
    client: &RelayClient,
    queue: &OutboundChannel,
    slot: &Mutex<Option<Arc<Bus>>>,
    online: watch::Receiver<bool>,
    delay: &mut u64,
) {
    let ice_servers = tokio::time::timeout(Duration::from_secs(10), inner.rest.ice_servers())
        .await
        .unwrap_or_default();
    if inner.relay_only
        && !kax_webrtc::usable_ice_servers(&ice_servers)
            .iter()
            .flat_map(|server| &server.urls)
            .any(|url| {
                url.split_once(':').is_some_and(|(scheme, _)| {
                    scheme.eq_ignore_ascii_case("turn") || scheme.eq_ignore_ascii_case("turns")
                })
            })
    {
        // Never try host candidates as a substitute for unavailable TURN.
        return;
    }
    let (tx, rx) = mpsc::unbounded_channel();
    let bus = Arc::new(Bus {
        client: client.clone(),
        online,
        tx,
        rx: Mutex::new(Some(rx)),
    });
    *slot.lock().unwrap() = Some(bus.clone());
    let path = WebRtcDataPath::new(WebRtcDataPathOptions {
        role: PeerRole::Offerer,
        machine_id: inner.machine_id.clone(),
        peer_id: uuid::Uuid::new_v4().to_string(),
        ice_servers,
        relay_only: inner.relay_only,
        peer_factory: inner.peer_factory.clone().expect("opted in"),
        signaling: bus.clone(),
        user_id: None,
    });
    let mut states = path.subscribe_states();
    let mut frames = path.subscribe_frames();
    let open = Arc::new(AtomicBool::new(false));
    queue.swap(Arc::new(WebRtcChannel::new(
        path.clone(),
        open.clone(),
        channel::DEFAULT_CHANNEL_MESSAGE_LIMIT,
    )));
    let client = RelayTransportClient { inner };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    if !matches!(
        tokio::time::timeout_at(deadline, path.start()).await,
        Ok(Ok(()))
    ) {
        return;
    }
    loop {
        tokio::select! {
            state = states.recv() => match state.as_deref() {
                Ok("open") => {
                    *delay = 1;
                    open.store(true, Ordering::SeqCst);
                }
                Ok("failed" | "closed" | "disconnected") => return,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => open.store(path.is_open().await,Ordering::SeqCst),
                Err(_) => return,
                _ => {}
            },
            frame = frames.recv() => {
                let wire = match frame {
                    Ok(wire)=>wire,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n))=>{
                        client.log(&format!("[kax:webrtc] missed {n} inbound frames"));
                        continue;
                    }
                    Err(_) => return,
                };
                if let Ok(frame) = serde_json::from_str(&wire) {
                    if matches!(bus.online.has_changed(), Ok(false)) {
                        client.on_frame(&frame);
                    }
                }
            }
            () = tokio::time::sleep_until(deadline), if !open.load(Ordering::SeqCst) => return,
        }
    }
}
