//! `--account`, through the real binary, against a fake relay (#203 §A acceptance).
//!
//! "`cadre ps`, `attach`, `spawn` and `enroll` resolve an account explicitly — a named flag,
//! defaulting to the persisted active account — and a test covers each of: the active account file
//! is missing, the pointer names an account that was signed out, and the account's device was
//! revoked on the relay. Each has a stated exit code and message." And: "Changing the active account
//! while a command is in flight does not move that command to another account; a test drives the
//! two concurrently."
//!
//! The relay is a few dozen lines of HTTP on a loopback port. It records which public key asked
//! for every challenge, which is how a test tells which account a verb acted as: an account *is* its
//! key as far as the relay can see. Exit code 1 is the stated code for every account failure; the
//! message is what distinguishes them (see `verbs::account_auth`'s module docs).

use std::collections::{HashMap, HashSet};
use std::io::{Read as _, Write as _};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

struct Run {
    code: i32,
    stderr: String,
}

/// A config dir with the accounts a test asks for.
struct ConfigDir(PathBuf);

impl ConfigDir {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cadre-account-select-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("config dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }

    /// Store an account for `user` on `relay` and return it.
    fn add(&self, relay: &str, user: &str) -> cadred::paths::Account {
        let keys = cadre_crypto::generate_signing_key_pair();
        let account = cadred::paths::Account {
            account_id: cadred::paths::account_id_for(relay, user),
            relay_url: relay.to_string(),
            user_id: user.to_string(),
            public_key: keys.public_key,
            secret_key: keys.secret_key,
            display_name: format!("name-{user}"),
            ..Default::default()
        };
        cadred::paths::append_account(&self.0, &account).expect("account");
        account
    }

    fn activate(&self, account: &cadred::paths::Account) {
        cadred::paths::write_active_account_id(&self.0, &account.account_id).expect("pointer");
    }
}

impl Drop for ConfigDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn cadre(config: &Path, args: &[&str]) -> Run {
    let output = Command::new(env!("CARGO_BIN_EXE_cadre"))
        .args(args)
        .env("CADRE_CONFIG_DIR", config)
        .env_remove("CADRE_STARTED_BY")
        .env("CADRE_TEST_SKIP_AUTOSTART", "1")
        // A proxy on the machine running the tests must not intercept a loopback relay.
        .env_remove("HTTP_PROXY")
        .env_remove("HTTPS_PROXY")
        .env_remove("ALL_PROXY")
        .env_remove("http_proxy")
        .env_remove("https_proxy")
        .env_remove("all_proxy")
        .env("NO_PROXY", "127.0.0.1,localhost")
        .stdin(Stdio::null())
        .output()
        .expect("spawn cadre");
    Run {
        code: output.status.code().unwrap_or(-1),
        stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
    }
}

/// What the fake relay has seen, and how it is told to behave.
#[derive(Default)]
struct RelayState {
    /// `challengeId` → the public key that asked for it.
    challenges: HashMap<String, String>,
    /// Issued token → the public key that earned it, so a protected route knows who is asking.
    tokens: HashMap<String, String>,
    /// The public key behind every valid token presented on a protected route, in order.
    callers: Vec<String>,
    /// Every public key a challenge was asked for, in order.
    signers: Vec<String>,
    /// Public keys whose device the relay has revoked.
    revoked: HashSet<String>,
    /// Run once, on the first challenge: the "something else happens meanwhile" hook.
    on_first_challenge: Option<Box<dyn FnOnce() + Send>>,
    /// Answer `GET /machines` with one online machine, so `ps` dials it.
    one_online_machine: bool,
}

struct FakeRelay {
    url: String,
    state: Arc<Mutex<RelayState>>,
}

impl FakeRelay {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let url = format!(
            "http://127.0.0.1:{}",
            listener.local_addr().expect("addr").port()
        );
        let state = Arc::new(Mutex::new(RelayState::default()));
        let served = Arc::clone(&state);
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let state = Arc::clone(&served);
                std::thread::spawn(move || serve(stream, &state));
            }
        });
        Self { url, state }
    }

    fn signers(&self) -> Vec<String> {
        self.state.lock().expect("relay").signers.clone()
    }

    /// Whose token every protected request carried.
    fn callers(&self) -> Vec<String> {
        self.state.lock().expect("relay").callers.clone()
    }
}

fn serve(mut stream: TcpStream, state: &Mutex<RelayState>) {
    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    let header_end = loop {
        let Ok(n) = stream.read(&mut buf) else { return };
        if n == 0 {
            return;
        }
        raw.extend_from_slice(&buf[..n]);
        if let Some(at) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            break at + 4;
        }
    };
    let head = String::from_utf8_lossy(&raw[..header_end]).to_string();
    let length = head
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse::<usize>().ok())?
        })
        .unwrap_or(0);
    while raw.len() < header_end + length {
        let Ok(n) = stream.read(&mut buf) else { return };
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&buf[..n]);
    }
    let body: serde_json::Value =
        serde_json::from_slice(&raw[header_end..]).unwrap_or(serde_json::Value::Null);
    let mut request_line = head.lines().next().unwrap_or_default().split_whitespace();
    let method = request_line.next().unwrap_or_default().to_string();
    let path = request_line.next().unwrap_or_default().to_string();

    let bearer = head.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("authorization")
            .then(|| value.trim().strip_prefix("Bearer ").map(str::to_owned))?
    });
    let (status, reply) = route(&method, &path, bearer.as_deref(), &body, state);
    let reply = reply.to_string();
    let _ = write!(
        stream,
        "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{reply}",
        reply.len()
    );
}

/// The nonce every challenge carries: 32 bytes of base64, the only kind a client signs (#995).
const NONCE: &str = "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=";

fn route(
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: &serde_json::Value,
    state: &Mutex<RelayState>,
) -> (u16, serde_json::Value) {
    // Every route but the two auth legs needs a token this relay issued, and records whose it was.
    if !path.starts_with("/auth/") {
        let mut state = state.lock().expect("relay");
        let Some(caller) = bearer.and_then(|token| state.tokens.get(token).cloned()) else {
            return (401, serde_json::json!({ "error": "unauthorized" }));
        };
        state.callers.push(caller);
    }
    match (method, path) {
        ("POST", "/auth/challenge") => {
            let public_key = body["publicKey"].as_str().unwrap_or_default().to_string();
            let hook = {
                let mut state = state.lock().expect("relay");
                let id = format!("c{}", state.challenges.len());
                state.challenges.insert(id.clone(), public_key.clone());
                state.signers.push(public_key);
                (id, state.on_first_challenge.take())
            };
            let (id, hook) = hook;
            if let Some(hook) = hook {
                hook();
            }
            (
                200,
                serde_json::json!({ "challengeId": id, "nonce": NONCE }),
            )
        }
        ("POST", "/auth/verify") => {
            let mut state = state.lock().expect("relay");
            let id = body["challengeId"].as_str().unwrap_or_default();
            let Some(public_key) = state.challenges.get(id).cloned() else {
                return (401, serde_json::json!({ "error": "unauthorized" }));
            };
            // The relay's real check: the signature must be the challenged key's. A verb that asked
            // for one account's challenge and signed with another's secret fails here, as it would
            // against a real relay.
            let signature = body["signature"].as_str().unwrap_or_default();
            if !cadre_crypto::verify_detached(NONCE, signature, &public_key) {
                return (401, serde_json::json!({ "error": "unauthorized" }));
            }
            if state.revoked.contains(&public_key) {
                return (403, serde_json::json!({ "error": "device revoked" }));
            }
            let token = format!("tok-{id}");
            state.tokens.insert(token.clone(), public_key);
            (
                200,
                serde_json::json!({
                    "token": token,
                    "principal": { "kind": "user", "id": "u" },
                }),
            )
        }
        ("GET", "/machines") => {
            let one = state.lock().expect("relay").one_online_machine;
            if one {
                (
                    200,
                    serde_json::json!([{
                        "machineId": "m1",
                        "name": "box",
                        "online": true,
                        "lastSeenAt": "2026-10-26T00:00:00.000Z",
                    }]),
                )
            } else {
                (200, serde_json::json!([]))
            }
        }
        ("GET", "/workspaces") => (200, serde_json::json!([])),
        _ => (404, serde_json::json!({ "error": "not found" })),
    }
}

// ---- the active account file is missing ----

#[test]
fn two_accounts_with_no_active_pointer_are_refused_and_told_about_account() {
    let relay = FakeRelay::start();
    let config = ConfigDir::new("no-pointer");
    config.add(&relay.url, "alice");
    config.add(&relay.url, "bob");

    let run = cadre(config.path(), &["ps"]);
    assert_eq!(run.code, 1, "{}", run.stderr);
    assert!(
        run.stderr.contains("--account <account-id>"),
        "the refusal names the flag that resolves it: {}",
        run.stderr
    );
    assert!(relay.signers().is_empty(), "nothing was signed as anyone");
}

#[test]
fn naming_an_account_acts_as_it_with_no_active_pointer() {
    let relay = FakeRelay::start();
    let config = ConfigDir::new("named-ps");
    config.add(&relay.url, "alice");
    let bob = config.add(&relay.url, "bob");

    let run = cadre(config.path(), &["ps", "--account", &bob.account_id]);
    assert_eq!(run.code, 0, "{}", run.stderr);
    assert_eq!(
        relay.signers(),
        vec![bob.public_key.clone()],
        "ps signed as bob"
    );
    assert_eq!(
        relay.callers(),
        vec![bob.public_key.clone()],
        "GET /machines carried bob's token, not alice's"
    );

    // `workspaces` (an enrolment verb) takes the same flag, and signs as the account it names.
    let run = cadre(
        config.path(),
        &["workspaces", "--json", "--account", &bob.account_id],
    );
    assert_eq!(run.code, 0, "{}", run.stderr);
    assert!(relay.signers().iter().all(|key| *key == bob.public_key));
    assert!(relay.callers().iter().all(|key| *key == bob.public_key));
}

#[test]
fn naming_an_account_overrides_the_active_pointer() {
    let relay = FakeRelay::start();
    let config = ConfigDir::new("named-over-active");
    let alice = config.add(&relay.url, "alice");
    let bob = config.add(&relay.url, "bob");
    config.activate(&alice);

    let run = cadre(config.path(), &["ps", "--account", &bob.account_id]);
    assert_eq!(run.code, 0, "{}", run.stderr);
    assert_eq!(relay.signers(), vec![bob.public_key]);
}

#[test]
fn naming_an_account_this_machine_does_not_hold_is_refused_on_every_verb() {
    let relay = FakeRelay::start();
    let config = ConfigDir::new("named-missing");
    let alice = config.add(&relay.url, "alice");
    config.activate(&alice);

    for args in [
        vec!["ps", "--account", "nosuchaccount"],
        vec!["attach", "s-1", "--account", "nosuchaccount"],
        vec![
            "spawn",
            "--vendor",
            "claude",
            "--machine",
            "m1",
            "--account",
            "nosuchaccount",
        ],
        vec!["workspaces", "--account", "nosuchaccount"],
        vec!["invite", "list", "--account", "nosuchaccount"],
        vec!["machine", "add", "--account", "nosuchaccount"],
    ] {
        let run = cadre(config.path(), &args);
        assert_eq!(run.code, 1, "{args:?}: {}", run.stderr);
        assert!(
            run.stderr
                .contains("this machine holds no account nosuchaccount"),
            "{args:?}: {}",
            run.stderr
        );
        assert!(
            run.stderr.contains(&alice.account_id),
            "the refusal lists what the machine does hold: {}",
            run.stderr
        );
    }
    assert!(
        relay.signers().is_empty(),
        "the active account was not a fallback"
    );
}

#[test]
fn spawn_refuses_account_without_machine() {
    let config = ConfigDir::new("spawn-local");
    let run = cadre(
        config.path(),
        &["spawn", "--vendor", "claude", "--account", "x"],
    );
    assert_eq!(run.code, 2, "{}", run.stderr);
    assert!(
        run.stderr
            .contains("--account selects the relay identity of a --machine spawn"),
        "{}",
        run.stderr
    );
}

// ---- the pointer names an account that was signed out ----

#[test]
fn a_pointer_naming_a_signed_out_account_is_refused_not_replaced() {
    let relay = FakeRelay::start();
    let config = ConfigDir::new("signed-out-pointer");
    let alice = config.add(&relay.url, "alice");
    config.add(&relay.url, "bob");
    // The interrupted sign-out: the record says signed out, the pointer still names it.
    let mut gone = alice.clone();
    gone.signed_out = true;
    cadred::paths::append_account(config.path(), &gone).expect("sign out");
    config.activate(&alice);

    for args in [vec!["ps"], vec!["attach", "s-1"], vec!["workspaces"]] {
        let run = cadre(config.path(), &args);
        assert_eq!(run.code, 1, "{args:?}: {}", run.stderr);
        assert!(
            run.stderr.contains(&format!(
                "the active account {} has been signed out",
                alice.account_id
            )),
            "{args:?}: {}",
            run.stderr
        );
    }
    // Naming it is refused the same way, in its own words.
    let run = cadre(config.path(), &["ps", "--account", &alice.account_id]);
    assert_eq!(run.code, 1, "{}", run.stderr);
    assert!(
        run.stderr.contains(&format!(
            "account {} has been signed out on this machine",
            alice.account_id
        )),
        "{}",
        run.stderr
    );
    assert!(relay.signers().is_empty(), "bob was not substituted");
}

// ---- the account's device was revoked on the relay ----

#[test]
fn a_revoked_device_is_said_and_names_the_account_on_every_verb() {
    let relay = FakeRelay::start();
    let config = ConfigDir::new("revoked");
    let alice = config.add(&relay.url, "alice");
    config.activate(&alice);
    relay
        .state
        .lock()
        .expect("relay")
        .revoked
        .insert(alice.public_key.clone());

    for args in [
        vec!["ps"],
        vec!["attach", "s-1"],
        vec!["spawn", "--vendor", "claude", "--machine", "m1"],
        vec!["workspaces"],
        vec!["invite", "list"],
    ] {
        let run = cadre(config.path(), &args);
        assert_eq!(run.code, 1, "{args:?}: {}", run.stderr);
        assert!(
            run.stderr.contains(&format!(
                "account {} (name-alice) was revoked on this device by {}",
                alice.account_id, relay.url
            )),
            "{args:?}: {}",
            run.stderr
        );
        assert!(
            run.stderr.contains(&format!("cadre login {}", relay.url)),
            "{args:?}: {}",
            run.stderr
        );
        assert!(
            !run.stderr.contains("failed: 403"),
            "not the bare status: {}",
            run.stderr
        );
    }
}

// ---- changing the active account while a command is in flight ----

/// The desktop app moves `active-account.json` to bob **while** `cadre ps` is between its two
/// sign-ins (the REST one, then the machine dial). Every challenge `ps` signs must still be alice's:
/// the account was resolved once, at the start, and travels with the command.
#[test]
fn switching_the_active_account_mid_command_does_not_move_the_command() {
    let relay = FakeRelay::start();
    let config = ConfigDir::new("switch-mid-flight");
    let alice = config.add(&relay.url, "alice");
    let bob = config.add(&relay.url, "bob");
    config.activate(&alice);
    {
        let mut state = relay.state.lock().expect("relay");
        state.one_online_machine = true;
        let dir = config.path().to_path_buf();
        let bob = bob.clone();
        state.on_first_challenge = Some(Box::new(move || {
            cadred::paths::write_active_account_id(&dir, &bob.account_id).expect("switch");
        }));
    }

    let run = cadre(config.path(), &["ps"]);
    assert_eq!(run.code, 0, "{}", run.stderr);
    // The premise: the switch happened, and the command went on to sign again afterwards.
    assert_eq!(
        cadred::paths::read_active_account_id(config.path()).as_deref(),
        Some(bob.account_id.as_str())
    );
    let signers = relay.signers();
    assert!(
        signers.len() >= 2,
        "ps should have signed in for the REST call and again for the dial: {signers:?}"
    );
    assert!(
        signers.iter().all(|key| *key == alice.public_key),
        "every sign-in after the switch was still alice's: {signers:?}"
    );
    assert!(
        relay.callers().iter().all(|key| *key == alice.public_key),
        "every protected request carried alice's token"
    );
}

// ---- a signed-out account never enrols (raised by an independent review) ----

/// Sign-out revokes the refresh token and keeps the signing key on disk (#203 SF). `login --key`
/// used to pick any account on the relay, signed out or not, and would have authenticated with
/// that kept key and enrolled the machine as somebody who had signed out.
#[test]
fn a_key_login_never_enrols_as_a_signed_out_account() {
    let relay = FakeRelay::start();
    let config = ConfigDir::new("key-signed-out");
    let alice = config.add(&relay.url, "alice");
    let mut gone = alice.clone();
    gone.signed_out = true;
    cadred::paths::append_account(config.path(), &gone).expect("sign out");

    let run = cadre(config.path(), &["login", &relay.url, "--key", "K1"]);
    assert_eq!(run.code, 1, "{}", run.stderr);
    assert!(
        run.stderr.contains("no human is signed in on this machine"),
        "{}",
        run.stderr
    );
    assert!(relay.signers().is_empty(), "the kept key signed nothing");
}
