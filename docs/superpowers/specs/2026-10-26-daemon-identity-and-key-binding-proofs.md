# Daemon identity challenge and key-binding proofs (#995 §1, §2)

Date: 2026-10-26. Status: approved for implementation (owner, 2026-10-26).

Issue #995 gives the design for both items. This note writes down only what the issue leaves
open, and the compatibility behaviour for each kind of older peer.

## §1 Daemon identity challenge before the loopback token

### Wire

Two new frames, both additive:

- `daemon.challenge` (client → daemon): `{ type, nonce }`. `nonce` is 32 random bytes in base64,
  minted fresh by the client for each connection.
- `daemon.challenge.result` (daemon → client): `{ type, nonce, proof }`. `nonce` echoes the
  client's nonce. `proof` is base64 `HMAC-SHA256(key = UTF-8 token, message = transcript)`.

The transcript is `cadre-daemon-identity:v1:<port>:<nonce>`. `<port>` is the decimal port the
daemon is bound to, and the port the client dialled. Binding the port means a listener on port P
cannot relay a client's nonce to a real daemon on port Q and pass Q's answer back. A daemon only
ever binds one port, and the lock records it.

Like `daemon.info`, the transport server answers the challenge itself, before authentication and
at most once per connection. It does not reach the session host. Answering it does not
authenticate the connection.

The key is the daemon's loopback token, so only a process that holds the token can answer. The
token is in `daemon.lock`, which is mode 0600. The daemon answers with its own token even when it
runs with `CADRE_REQUIRE_TOKEN=0`, so a client can still tell it is the real daemon.

### Client flow (same in the CLI, the webview and the Godot bridge)

On open, before anything else, the client sends `daemon.challenge`, then a pre-auth
`daemon.info`. It then waits for the **first** of those two answers:

1. **`daemon.challenge.result` arrives first.** A current daemon answers frames in order, so this
   is the normal path. The client checks the HMAC in constant time against the token and the
   dialled port. If it matches, the client sends `client.hello` with the token. If it does not,
   the client closes the connection, never sends the token, and the dial fails with
   "the process on <url> could not prove it is the CADRE daemon".
2. **`daemon.info.result` arrives first.** The listener ignored the challenge: either an older
   daemon, which drops frames it cannot decode, or an impostor. This is the **legacy path**. The
   token is sent only if the client also holds the lock's boot nonce (CLI, Godot bridge, and the
   webview through the host) and `info.nonce` equals it. Otherwise the client refuses, as in
   case 1.
3. **Neither answer arrives** within the handshake deadline. The client refuses and sends no
   token.

The legacy path keeps today's level of protection for an older daemon, and no more. That daemon
already shows its nonce to anyone before authentication. A current daemon never does (below),
so an impostor can only take the legacy path by knowing a nonce that a pre-#995 daemon published.
The path is removed with the floor raise in `docs/releasing.md` ("Pending floor raises").

### Pre-auth `daemon.info` loses the nonce and the paths

Before authentication, the daemon sends `nonce`, `stateDir`, `logFile` (and `url`, which is
harmless) as the sentinel `DAEMON_INFO_REDACTED` (`"(redacted before authentication)"`) instead
of the real values. The fields stay required in the schema. Making them optional would make
every older client's strict decode of a pre-auth answer fail, and the Rust probe classifies an
undecodable answer as a port conflict. An authenticated `daemon.info` is unchanged.

Callers that read the nonce before authentication:

- **The lock's live-holder probe** (`cadred::lock::probe_daemon_info`). It now proves liveness
  with the challenge, keyed by the holder's token from the lock it is judging. It no longer
  compares a nonce.
- **`cadre daemon status` without a token** (a URL that is not this machine's lock): it prints
  the sentinel, which is accurate.
- **The token-holding probe** (`request_daemon_info` with a token) runs the challenge first and
  then authenticates, so it still gets the real nonce.

### Protocol version

`PROTOCOL_VERSION` goes from 0.1.0 to **0.1.1**. The change is additive. Under the 0.x rule a
patch difference is compatible, so a versioned hello still passes both ways (the Godot bridge
sends one). A minor bump would lock every current client out of every older daemon, which is the
reverse of the compatibility window. Nothing gates on 0.1.1. It tells a reader which side has the
challenge.

`client.hello.protocolVersion` from the webview (#1122) is not changed here.

### Older peers

| Peer | Behaviour |
| --- | --- |
| Current client, **older daemon** | Legacy path: the token is sent when the pre-auth nonce matches `daemon.lock`. `cadre daemon stop/restart` therefore still shuts an older daemon down gracefully. |
| **Older client**, current daemon | The older client sends its token without a challenge, and the daemon accepts it (no protection for that client, as before). Its pre-auth `daemon.info` decodes, with the sentinel in place of the nonce and the paths. An older CLI only reads pre-auth info when it has no token, and then it prints the sentinel. |
| **Older daemon binary** starting while a current daemon holds the lock | Its live-holder probe compares the pre-auth nonce, sees the sentinel, and calls the holder alive-but-silent. Within the 10 s grace it refuses to start, as it should. After the grace it calls the lock stale and reaps it, and then fails to bind the held port. This is a known limitation. It needs two different builds on one state directory, and it is listed in `docs/known-limitations.md`. |
| Desktop app before this release | Bundles its own `cadre`, so it falls under the "older client" row. |

## §2 Key-binding proofs

### Transcripts (one literal per language, pinned against Go)

- Binding: `cadre-key-binding:v1:<route>:<publicKey>:<nonce>`, signed as UTF-8 bytes.
  `<publicKey>` is the canonical base64 key being bound. `<nonce>` is the base64 nonce string
  exactly as `POST /auth/challenge` returned it.
- `<route>` is one of three purposes: `device-register` (`POST /auth/devices`), `device-start`
  (`POST /auth/device/start`) and `enroll-machine` (`POST /enroll/machine`).
- Sign-in stays a signature over the bare nonce bytes. No `cadre-signin:` prefix: the issue
  makes it optional, and adding it would open a second compatibility window on the hottest route
  for no gain. A bare 32-byte nonce can never equal a binding transcript, which is always longer
  than 32 bytes, so neither signature verifies as the other.

`challenge.Store.ConsumeFor(id, signature, purpose, acceptLegacy)` verifies the binding transcript
and, only when `acceptLegacy` is true, the bare nonce as a fallback. It reports which form passed.
`Consume` (sign-in) is unchanged.

### Compatibility window

- The binding routes accept the bare form while `AccountRoutes.RefuseLegacyKeyProof` is false,
  and log each one (`legacy key proof accepted route=…`). `cadre-api` sets the field from
  `MinClientVersion >= KeyBindingProofSince`, where `KeyBindingProofSince` is the first release
  that sends the prefix. Raising the floor is therefore the one edit that ends the window, as the
  issue asks. The pending raise is recorded in `docs/releasing.md`.
- **New clients against an older relay.** An older relay verifies only the bare form, so it
  refuses a prefixed proof with `key proof invalid`. On that exact answer, a client retries once
  with a fresh challenge and the bare form. Clients drop this fallback at the same floor raise.
  It weakens nothing on the client side: signing a bare nonce for this relay is what sign-in
  already does, and the domain separation is enforced by the relay.

### Enrolment proof

- `POST /enroll/machine` takes an optional `proof` (`KeyProof`), verified under purpose
  `enroll-machine`, prefixed form only. No client ever sent a bare enrolment proof, so there is
  no legacy form to accept.
- A proof that is sent is always checked. A missing proof is refused only when
  `CADRE_API_REQUIRE_ENROLL_PROOF=true`. That is a sibling of `CADRE_API_REQUIRE_KEY_PROOF`,
  deliberately not the same switch: the key-proof switch is documented as safe for every client
  at or above 0.2.18, and those clients send no enrolment proof.
- The CLI's `run_enroll_machine`, which is the path the desktop app and the daemon enrolment take
  too, requests a challenge for the new machine key and sends the proof. An older relay ignores
  the unknown member (unknown members are stripped), so a new CLI still enrols there.
