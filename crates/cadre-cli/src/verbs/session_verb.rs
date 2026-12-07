//! Scripted clients use the same attach, history, and input frames as the desktop.

use std::collections::BTreeMap;
use std::fmt;
use std::io;
use std::sync::Arc;
use std::time::Duration;

use cadre_forwarder::relay_transport::{
    RelayIdentity, RelayTransportClient, RelayTransportClientOptions,
};
use cadre_protocol::generated::{
    ClientCommand, ClientHello, DaemonEvent, EventKind, SessionAttach, SessionEvent,
    SessionHistoryCmd, SessionInput,
};
use cadre_transport::{
    host::Subscription, SessionTransport, TransportClient, TransportClientOptions,
};
use tokio::sync::{mpsc, watch};
use tokio::time::{timeout_at, Instant};

use crate::cli::{SessionTargetArgs, SessionVerb};
use crate::probe::{loopback_dial_for, LoopbackDial};

use super::spawn_verb::{report_error, DEFAULT_DAEMON_URL};

const LOCAL_MACHINE: &str = "local";
// Above the daemon's 1,000-event replay ring. Keep a stalled stdout reader from turning
// the process into an unbounded buffer; the watch reports failure and can be resumed.
const EVENT_CAPACITY: usize = 2048;
const NO_REPLAY: i64 = 9_007_199_254_740_991;

pub async fn run(verb: SessionVerb) -> u8 {
    let target = verb.target();
    let is_watch = matches!(&verb, SessionVerb::Watch { .. });
    let client = match Connection::new(target, is_watch) {
        Ok(client) => client,
        Err(code) => return code,
    };
    let deadline = Instant::now() + Duration::from_millis(target.timeout_ms);
    let mut output = io::stdout();
    let result = match execute(&client, verb, deadline, &mut output).await {
        Err(Error::Output(error)) if is_watch && error.kind() == io::ErrorKind::BrokenPipe => {
            Ok(())
        }
        result => result,
    };
    // Don't leave a socket (or an in-flight join) behind on any error path.
    client.transport.close().await;
    match result {
        Ok(()) => 0,
        Err(error) => report_error(&error.to_string()),
    }
}

#[derive(Debug)]
enum Error {
    Daemon(String),
    Closed(String),
    Connect(cadre_transport::ClientError),
    Identity(String),
    Timeout(String),
    Overflow,
    Json(serde_json::Error),
    Output(io::Error),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Daemon(message) => f.write_str(message),
            Self::Closed(reason) => write!(f, "connection closed: {reason}"),
            Self::Connect(error) => write!(f, "could not connect to the daemon: {error}"),
            Self::Identity(error) => {
                write!(f, "could not authenticate to the local daemon: {error}")
            }
            Self::Timeout(what) => write!(f, "timed out waiting for {what}"),
            Self::Overflow => {
                f.write_str("event buffer filled; resume at the first sequence not yet persisted")
            }
            Self::Json(error) => write!(f, "could not encode a daemon event: {error}"),
            Self::Output(error) => write!(f, "could not write a daemon event: {error}"),
        }
    }
}

struct Connection {
    machine: String,
    name: String,
    user_id: String,
    transport: Arc<dyn SessionTransport>,
    loopback: Option<LoopbackDial>,
}

impl Connection {
    fn new(target: &SessionTargetArgs, is_watch: bool) -> Result<Self, u8> {
        if let Some(machine) = &target.machine {
            let user = super::account_auth::resolve_for_verb(
                target.account.as_deref(),
                target.url.as_deref(),
            )?;
            let relay_url = target.url.as_deref().unwrap_or(&user.relay_url);
            let options = RelayTransportClientOptions {
                relay_only: target.relay_only,
                machine_key_pins: Some(super::machine_key_pins(relay_url)),
                ..RelayTransportClientOptions::new(
                    relay_url,
                    machine,
                    RelayIdentity {
                        user_id: user.user_id.clone(),
                        public_key: user.public_key,
                        secret_key: user.secret_key,
                    },
                    Arc::new(cadred::http::DaemonHttpTransport::default()),
                )
            };
            let options = super::relay_trust::RelayGrantPin::configure(options);
            let transport = RelayTransportClient::new(if is_watch {
                options.without_reconnect()
            } else {
                options
            });
            Ok(Self {
                machine: machine.clone(),
                name: user.display_name,
                user_id: user.user_id,
                transport,
                loopback: None,
            })
        } else {
            let state_dir = cadred::paths::default_config_dir();
            let url = target.url.clone().unwrap_or_else(|| {
                cadred::lock::read_lock_record(&state_dir)
                    .filter(|record| record.port != 0)
                    .map_or_else(
                        || DEFAULT_DAEMON_URL.to_owned(),
                        |record| format!("ws://127.0.0.1:{}", record.port),
                    )
            });
            let identity = super::default_identity();
            Ok(Self {
                machine: LOCAL_MACHINE.to_owned(),
                name: identity.clone(),
                user_id: identity,
                transport: Arc::new(TransportClient::new(
                    &url,
                    TransportClientOptions::default(),
                )),
                loopback: loopback_dial_for(&state_dir, &url),
            })
        }
    }

    async fn connect(&self, deadline: Instant) -> Result<(), Error> {
        timeout_at(deadline, async {
            self.transport.connect().await.map_err(Error::Connect)?;
            let hello = ClientHello {
                r#type: ClientHello::TYPE.to_owned(),
                user_id: self.user_id.clone(),
                name: self.name.clone(),
                protocol_version: Some(cadre_transport::PROTOCOL_VERSION.to_owned()),
                supported_contribution_kinds: Some(
                    cadre_protocol::plugin_roster::all_contribution_kinds(),
                ),
                token: None,
            };
            if let Some(dial) = &self.loopback {
                cadre_transport::present_loopback_token(
                    self.transport.as_ref(),
                    &dial.url,
                    &dial.credentials,
                    hello,
                    cadre_transport::IDENTITY_TIMEOUT_MS,
                )
                .await
                .map_err(|error| Error::Identity(error.to_string()))?;
            } else {
                self.transport.send(&ClientCommand::ClientHello(hello));
            }
            Ok(())
        })
        .await
        .map_err(|_| Error::Timeout(format!("machine {} to connect", self.machine)))?
    }

    fn attach(&self, session_id: &str, from_seq: i64) {
        self.transport
            .send(&ClientCommand::SessionAttach(SessionAttach {
                r#type: SessionAttach::TYPE.to_owned(),
                session_id: session_id.to_owned(),
                from_seq,
            }));
    }
}

struct Inbox {
    events: mpsc::Receiver<DaemonEvent>,
    failure: watch::Receiver<Option<Error>>,
    _events_subscription: Subscription,
    _close_subscription: Subscription,
}

impl Inbox {
    fn new(
        transport: &dyn SessionTransport,
        select: impl Fn(&DaemonEvent) -> bool + Send + Sync + 'static,
    ) -> Self {
        let (tx, events) = mpsc::channel(EVENT_CAPACITY);
        let (fail, failure) = watch::channel(None);
        let overflow = fail.clone();
        let event_subscription = transport.on_event(Arc::new(move |event| {
            if select(event) && overflow.borrow().is_none() && tx.try_send(event.clone()).is_err() {
                overflow.send_if_modified(|error| {
                    if error.is_none() {
                        *error = Some(Error::Overflow);
                        true
                    } else {
                        false
                    }
                });
            }
        }));
        let close_subscription = transport.on_close(Arc::new(move |info| {
            fail.send_if_modified(|error| {
                if error.is_none() {
                    let reason = info
                        .reason
                        .clone()
                        .unwrap_or_else(|| "peer disconnected".into());
                    *error = Some(Error::Closed(reason));
                    true
                } else {
                    false
                }
            });
        }));
        Self {
            events,
            failure,
            _events_subscription: event_subscription,
            _close_subscription: close_subscription,
        }
    }

    async fn next(&mut self) -> Result<DaemonEvent, Error> {
        tokio::select! {
            biased;
            event = self.events.recv() => event.ok_or_else(|| Error::Closed("event stream ended".into())),
            _ = self.failure.changed() => {
                // Don't discard events already queued ahead of a socket close. An overflow
                // likewise writes the intact prefix first so its last sequence can be reused.
                match &*self.failure.borrow() {
                    Some(Error::Overflow) => Err(Error::Overflow),
                    Some(Error::Closed(reason)) => Err(Error::Closed(reason.clone())),
                    _ => Err(Error::Closed("event stream ended".into())),
                }
            }
        }
    }

    async fn until(&mut self, deadline: Instant, what: String) -> Result<DaemonEvent, Error> {
        if Instant::now() >= deadline {
            return Err(Error::Timeout(what));
        }
        timeout_at(deadline, self.next())
            .await
            .map_err(|_| Error::Timeout(what))?
    }
}

fn message_error(event: &SessionEvent) -> Error {
    Error::Daemon(
        event
            .event
            .data
            .as_ref()
            .and_then(|data| data.get("message"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("the daemon refused the request")
            .to_owned(),
    )
}

fn attach_error(event: &SessionEvent, session: &str) -> bool {
    event.session_id == session
        && event.seq < 0
        && event.request_id.is_none()
        && event.event.kind == EventKind::Error
}

fn write_event(output: &mut impl io::Write, event: &DaemonEvent) -> Result<(), Error> {
    let mut json = serde_json::to_vec(event).map_err(Error::Json)?;
    json.push(b'\n');
    output.write_all(&json).map_err(Error::Output)?;
    output.flush().map_err(Error::Output)?;
    Ok(())
}

async fn execute(
    client: &Connection,
    verb: SessionVerb,
    deadline: Instant,
    output: &mut impl io::Write,
) -> Result<(), Error> {
    match verb {
        SessionVerb::History { target, before } => {
            let session_id = target.session_id;
            let request_id = uuid::Uuid::new_v4().to_string();
            let session = session_id.clone();
            let request = request_id.clone();
            let machine = client.machine.clone();
            let relay_attach = client.transport.session_events_require_attach();
            let mut inbox = Inbox::new(client.transport.as_ref(), move |event| {
                matches!(event, DaemonEvent::SessionHistoryResult(result)
                    if result.request_id == request && result.session_id == session
                        && result.machine_id == machine)
                    || (relay_attach
                        && matches!(event, DaemonEvent::SessionEvent(event)
                        if attach_error(event, &session)))
            });
            client.connect(deadline).await?;
            // Relay commands carrying a session id require room membership. The transport
            // queues history behind this join; localhost can ask directly.
            if relay_attach {
                client.attach(&session_id, NO_REPLAY);
            }
            client
                .transport
                .send(&ClientCommand::SessionHistoryCmd(SessionHistoryCmd {
                    r#type: SessionHistoryCmd::TYPE.to_owned(),
                    machine_id: client.machine.clone(),
                    session_id: session_id.clone(),
                    request_id,
                    before,
                    max_bytes: None,
                    max_lines: None,
                }));
            let event = inbox
                .until(deadline, format!("history for session {session_id}"))
                .await?;
            match event {
                DaemonEvent::SessionEvent(event) => Err(message_error(&event)),
                DaemonEvent::SessionHistoryResult(result) => {
                    if let Some(error) = result.error {
                        return Err(Error::Daemon(error));
                    }
                    write_event(output, &DaemonEvent::SessionHistoryResult(result))
                }
                _ => unreachable!("history inbox filters unrelated events"),
            }
        }
        SessionVerb::Send {
            target,
            text,
            client_msg_id,
        } => {
            let session_id = target.session_id;
            let client_msg_id = client_msg_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            let session = session_id.clone();
            let id = client_msg_id.clone();
            let relay_attach = client.transport.session_events_require_attach();
            let mut inbox = Inbox::new(client.transport.as_ref(), move |event| match event {
                DaemonEvent::SessionInputAccepted(receipt) => {
                    receipt.session_id == session && receipt.client_msg_id == id
                }
                DaemonEvent::SessionEvent(event) => {
                    (relay_attach && attach_error(event, &session))
                        || (event.session_id == session
                            && event.event.kind == EventKind::Error
                            && event.request_id.as_deref() == Some(id.as_str()))
                }
                _ => false,
            });
            client.connect(deadline).await?;
            if relay_attach {
                client.attach(&session_id, NO_REPLAY);
            }
            client
                .transport
                .send(&ClientCommand::SessionInput(SessionInput {
                    r#type: SessionInput::TYPE.to_owned(),
                    session_id: session_id.clone(),
                    user_id: client.user_id.clone(),
                    text,
                    client_msg_id: client_msg_id.clone(),
                    mentions: Vec::new(),
                    queue_when_busy: false,
                    steer: false,
                    effort: None,
                    plugin_origin: None,
                    reply_language: None,
                }));
            let event = inbox.until(
                deadline,
                format!("delivery confirmation for message {client_msg_id} in session {session_id}; the daemon may have received it"),
            ).await?;
            if let DaemonEvent::SessionEvent(event) = &event {
                return Err(message_error(event));
            }
            write_event(output, &event)
        }
        SessionVerb::Watch { target, from_seq } => {
            let signal = tokio::signal::ctrl_c();
            tokio::select! {
                result = watch_session(client, &target.session_id, from_seq, deadline, output) => result,
                interrupted = signal => interrupted.map_err(Error::Output),
            }
        }
    }
}

fn watch_event(event: &DaemonEvent, session_id: &str, from_seq: i64) -> bool {
    match event {
        DaemonEvent::SessionEvent(event) => {
            event.session_id == session_id && (event.seq >= from_seq || event.seq < 0)
        }
        DaemonEvent::SessionLifecycle(event) => event.session_id == session_id,
        DaemonEvent::Presence(event) => event.session_id == session_id,
        DaemonEvent::QueueState(event) => event.session_id == session_id,
        DaemonEvent::Turn(event) => event.session_id == session_id,
        _ => false,
    }
}

// Coalesce adjacent delivered sequences. Unlike a high-water mark this does not mistake a
// higher live event for evidence that the attach replay has already filled the gap below it.
fn record_sequence(ranges: &mut BTreeMap<i64, i64>, seq: i64) -> bool {
    let previous = ranges.range(..=seq).next_back().map(|(&a, &b)| (a, b));
    let start = match previous {
        Some((_, end)) if end >= seq => return false,
        Some((start, end)) if end.checked_add(1) == Some(seq) => start,
        _ => seq,
    };
    let end = seq
        .checked_add(1)
        .and_then(|next| ranges.remove(&next))
        .unwrap_or(seq);
    ranges.insert(start, end);
    true
}

async fn watch_session(
    client: &Connection,
    session_id: &str,
    from_seq: i64,
    deadline: Instant,
    output: &mut impl io::Write,
) -> Result<(), Error> {
    let session = session_id.to_owned();
    let mut inbox = Inbox::new(client.transport.as_ref(), move |event| {
        watch_event(event, &session, from_seq)
    });
    client.connect(deadline).await?;
    client.attach(session_id, from_seq);

    // Local live broadcasts can arrive before the attach replay, and the relay may deliver
    // live frames as soon as it admits this socket to the room. The daemon replies with
    // queue.state after replay even for an empty queue. A queue broadcast can race that reply,
    // so use it to flush the initial sort but keep accepting unseen replay events afterwards.
    let mut initial = BTreeMap::new();
    let mut delivered = BTreeMap::new();
    loop {
        let event = inbox
            .until(deadline, format!("session {session_id} to attach"))
            .await?;
        match &event {
            DaemonEvent::SessionEvent(update) if update.seq >= 0 => {
                if initial.len() == EVENT_CAPACITY {
                    return Err(Error::Overflow);
                }
                initial.insert(update.seq, event);
            }
            DaemonEvent::SessionEvent(update) if attach_error(update, session_id) => {
                return Err(message_error(update));
            }
            DaemonEvent::QueueState(_) => {
                for (seq, replay) in initial {
                    write_event(output, &replay)?;
                    record_sequence(&mut delivered, seq);
                }
                write_event(output, &event)?;
                break;
            }
            _ => write_event(output, &event)?,
        }
    }
    loop {
        let event = inbox.next().await?;
        if let DaemonEvent::SessionEvent(update) = &event {
            if attach_error(update, session_id) {
                return Err(message_error(update));
            }
            if update.seq >= 0 && !record_sequence(&mut delivered, update.seq) {
                continue;
            }
            if delivered.len() > EVENT_CAPACITY {
                return Err(Error::Overflow);
            }
        }
        write_event(output, &event)?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_transport::host::EventHandler;
    use cadre_transport::session_transport::{BoxFuture, CloseHandler, TransportCloseInfo};
    use clap::Parser as _;
    use serde_json::{json, Value};
    use std::sync::Mutex;

    type Script = Box<dyn Fn(&Fake, &ClientCommand) + Send + Sync>;

    struct Fake {
        relay: bool,
        events: Mutex<Option<EventHandler>>,
        closed: Mutex<Option<CloseHandler>>,
        sent: Mutex<Vec<String>>,
        script: Script,
    }

    impl Fake {
        fn event(&self, value: Value) {
            let event = serde_json::from_value(value).expect("valid daemon event");
            self.events.lock().unwrap().as_ref().unwrap()(&event);
        }

        fn disconnect(&self) {
            self.closed.lock().unwrap().as_ref().unwrap()(&TransportCloseInfo {
                code: None,
                reason: Some("test peer disconnected".into()),
            });
        }
    }

    impl SessionTransport for Fake {
        fn connect(&self) -> BoxFuture<'_, Result<(), cadre_transport::ClientError>> {
            Box::pin(async { Ok(()) })
        }

        fn close(&self) -> BoxFuture<'_, ()> {
            Box::pin(async {})
        }

        fn send(&self, command: &ClientCommand) {
            let value = serde_json::to_value(command).unwrap();
            self.sent
                .lock()
                .unwrap()
                .push(value["type"].as_str().unwrap().into());
            (self.script)(self, command);
        }

        fn on_event(&self, handler: EventHandler) -> Subscription {
            self.events.lock().unwrap().replace(handler);
            Subscription::noop()
        }

        fn on_close(&self, handler: CloseHandler) -> Subscription {
            self.closed.lock().unwrap().replace(handler);
            Subscription::noop()
        }

        fn session_events_require_attach(&self) -> bool {
            self.relay
        }
    }

    fn conn(relay: bool, script: Script) -> (Arc<Fake>, Connection) {
        let transport = Arc::new(Fake {
            relay,
            events: Mutex::new(None),
            closed: Mutex::new(None),
            sent: Mutex::new(Vec::new()),
            script,
        });
        let client = Connection {
            machine: if relay {
                "remote".into()
            } else {
                LOCAL_MACHINE.into()
            },
            name: "test client".into(),
            user_id: "test user".into(),
            transport: transport.clone(),
            loopback: None,
        };
        (transport, client)
    }

    fn verb(args: &[&str]) -> SessionVerb {
        let cli = crate::cli::Cli::try_parse_from(
            ["cadre", "session"].into_iter().chain(args.iter().copied()),
        )
        .expect("session CLI parses");
        let crate::cli::Command::Session(args) = cli.command else {
            panic!("session subcommand")
        };
        args.verb
    }

    fn decoded(output: &[u8]) -> Vec<Value> {
        std::str::from_utf8(output)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    fn deadline() -> Instant {
        Instant::now() + Duration::from_secs(1)
    }

    #[tokio::test]
    async fn history_joins_the_relay_and_accepts_only_the_requested_page() {
        let (fake, client) = conn(
            true,
            Box::new(|peer, command| {
                if let ClientCommand::SessionHistoryCmd(request) = command {
                    assert_eq!(request.before.as_deref(), Some("cursor-1"));
                    let mut page = json!({
                        "type": "session.history.result", "sessionId": "s", "machineId": "wrong",
                        "requestId": request.request_id, "events": [], "hasMore": true,
                        "cursor": "cursor-2"
                    });
                    peer.event(page.clone());
                    page["machineId"] = json!("remote");
                    page["requestId"] = json!("wrong");
                    peer.event(page.clone());
                    page["requestId"] = json!(request.request_id);
                    peer.event(page);
                }
            }),
        );
        let mut output = Vec::new();
        execute(
            &client,
            verb(&["history", "s", "--before", "cursor-1"]),
            deadline(),
            &mut output,
        )
        .await
        .unwrap();
        assert_eq!(
            *fake.sent.lock().unwrap(),
            ["client.hello", "session.attach", "session.history"]
        );
        let frames = decoded(&output);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0]["machineId"], "remote");
        assert_eq!(frames[0]["cursor"], "cursor-2");
    }

    #[tokio::test]
    async fn history_on_loopback_uses_local_machine_and_surfaces_daemon_errors() {
        let (fake, client) = conn(
            false,
            Box::new(|peer, command| {
                if let ClientCommand::SessionHistoryCmd(request) = command {
                    assert_eq!(request.machine_id, LOCAL_MACHINE);
                    peer.event(json!({
                    "type": "session.history.result", "sessionId": "s", "machineId": LOCAL_MACHINE,
                    "requestId": request.request_id, "events": [], "hasMore": false,
                    "error": "no transcript is available"
                }));
                }
            }),
        );
        let mut output = Vec::new();
        let result = execute(&client, verb(&["history", "s"]), deadline(), &mut output).await;
        assert!(
            matches!(result, Err(Error::Daemon(message)) if message == "no transcript is available")
        );
        assert_eq!(
            *fake.sent.lock().unwrap(),
            ["client.hello", "session.history"]
        );
        assert!(output.is_empty());
    }

    fn session_event(session: &str, seq: i64, kind: &str) -> Value {
        json!({
            "type": "session.event", "sessionId": session, "seq": seq, "ts": "2026-11-28T00:00:00Z",
            "event": {"kind": kind, "data": {"message": "no input permitted"}}
        })
    }

    #[tokio::test]
    async fn relay_commands_report_attach_errors_instead_of_timing_out() {
        for args in [vec!["history", "s"], vec!["send", "s", "--text", "sample"]] {
            let (_, client) = conn(
                true,
                Box::new(|peer, command| {
                    if let ClientCommand::SessionAttach(_) = command {
                        peer.event(session_event("s", -1, "error"));
                    }
                }),
            );
            let mut output = Vec::new();
            let result = execute(&client, verb(&args), deadline(), &mut output).await;
            assert!(
                matches!(result, Err(Error::Daemon(message)) if message == "no input permitted")
            );
            assert!(output.is_empty());
        }
    }

    #[tokio::test]
    async fn send_filters_receipts_and_refusals_by_session_and_message() {
        let (fake, client) = conn(
            true,
            Box::new(|peer, command| {
                if let ClientCommand::SessionInput(input) = command {
                    assert_eq!(input.text, "one prompt");
                    assert_eq!(input.client_msg_id, "correlation-id");
                    assert!(!input.queue_when_busy);
                    let mut refusal = session_event("s", -1, "error");
                    refusal["requestId"] = json!("someone-else");
                    peer.event(refusal);
                    let mut receipt = json!({
                        "type": "session.inputAccepted", "sessionId": "wrong",
                        "clientMsgId": input.client_msg_id
                    });
                    peer.event(receipt.clone());
                    receipt["sessionId"] = json!("s");
                    receipt["recoverySaved"] = json!(true);
                    peer.event(receipt);
                }
            }),
        );
        let mut output = Vec::new();
        execute(
            &client,
            verb(&[
                "send",
                "s",
                "--text",
                "one prompt",
                "--client-msg-id",
                "correlation-id",
            ]),
            deadline(),
            &mut output,
        )
        .await
        .unwrap();
        assert_eq!(
            *fake.sent.lock().unwrap(),
            ["client.hello", "session.attach", "session.input"]
        );
        assert_eq!(
            decoded(&output),
            [json!({
                "type": "session.inputAccepted", "sessionId": "s", "clientMsgId": "correlation-id",
                "recoverySaved": true
            })]
        );
    }

    #[tokio::test]
    async fn send_reports_a_correlated_refusal() {
        let (_, client) = conn(
            false,
            Box::new(|peer, command| {
                if let ClientCommand::SessionInput(input) = command {
                    let mut refusal = session_event("s", -1, "error");
                    refusal["requestId"] = json!(input.client_msg_id);
                    peer.event(refusal);
                }
            }),
        );
        let mut output = Vec::new();
        let result = execute(
            &client,
            verb(&["send", "s", "--text", "x"]),
            deadline(),
            &mut output,
        )
        .await;
        assert!(matches!(result, Err(Error::Daemon(message)) if message == "no input permitted"));
        assert!(output.is_empty());
    }

    #[tokio::test]
    async fn watch_orders_replay_filters_other_sessions_and_preserves_the_last_live_event_on_close()
    {
        let (_, client) = conn(
            true,
            Box::new(|peer, command| {
                if let ClientCommand::SessionAttach(attach) = command {
                    assert_eq!(attach.from_seq, 2);
                    peer.event(json!({"type": "presence", "sessionId": "s", "viewers": []}));
                    // Live seq 3 arrived before replay, seq 1 predates the requested range,
                    // and the live copy of seq 3 should not be printed again after the replay.
                    for (session, seq) in [("s", 3), ("other", 2), ("s", 1), ("s", 2), ("s", 3)] {
                        peer.event(session_event(session, seq, "assistant_text"));
                    }
                    peer.event(json!({"type": "queue.state", "sessionId": "s", "entries": []}));
                    peer.event(session_event("s", 3, "assistant_text"));
                    peer.event(session_event("s", 4, "assistant_text"));
                    peer.disconnect();
                }
            }),
        );
        let mut output = Vec::new();
        let result = watch_session(&client, "s", 2, deadline(), &mut output).await;
        assert!(matches!(result, Err(Error::Closed(reason)) if reason == "test peer disconnected"));
        assert_eq!(
            decoded(&output)
                .iter()
                .map(|event| (event["type"].as_str().unwrap(), event["seq"].as_i64()))
                .collect::<Vec<_>>(),
            [
                ("presence", None),
                ("session.event", Some(2)),
                ("session.event", Some(3)),
                ("queue.state", None),
                ("session.event", Some(4))
            ]
        );
    }

    #[tokio::test]
    async fn an_early_queue_broadcast_does_not_discard_late_replay() {
        let (_, client) = conn(
            true,
            Box::new(|peer, command| {
                if let ClientCommand::SessionAttach(_) = command {
                    peer.event(session_event("s", 3, "assistant_text"));
                    peer.event(json!({"type": "queue.state", "sessionId": "s", "entries": []}));
                    for seq in [1, 2, 3, 1] {
                        peer.event(session_event("s", seq, "assistant_text"));
                    }
                    peer.disconnect();
                }
            }),
        );
        let mut output = Vec::new();
        let result = watch_session(&client, "s", 1, deadline(), &mut output).await;
        assert!(matches!(result, Err(Error::Closed(_))));
        assert_eq!(
            decoded(&output)
                .iter()
                .filter_map(|event| event["seq"].as_i64())
                .collect::<Vec<_>>(),
            [3, 1, 2]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn relay_presence_without_an_attach_reply_times_out() {
        let (_, client) = conn(
            true,
            Box::new(|peer, command| {
                if let ClientCommand::SessionAttach(_) = command {
                    peer.event(json!({"type": "presence", "sessionId": "s", "viewers": []}));
                }
            }),
        );
        let result = watch_session(&client, "s", 0, deadline(), &mut Vec::new()).await;
        assert!(matches!(result, Err(Error::Timeout(what)) if what == "session s to attach"));
    }
}
