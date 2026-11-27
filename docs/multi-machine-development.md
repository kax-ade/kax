# Multi-machine development

The machine that runs a session owns its transcript, permissions, and live event sequence.
The CLI and desktop use the same daemon commands over loopback or via the relay; neither keeps
a second writable copy of the conversation. The protocol in `packages/protocol` is the shared
contract. Changes to CLI output belong in `crates/cadre-cli/src/verbs/session_verb.rs`;
desktop command wiring belongs in `packages/client/src/daemon/sessionApi.ts`. React UI and
state updates do not belong in the protocol or in the CLI.

| Operation | Daemon contract | CLI |
| --- | --- | --- |
| List sessions | `session.list` / `session.list.result` on each daemon | `cadre ps --json` (`answered: false` means unknown, not empty) |
| Send a message | `session.input` / `session.inputAccepted` | `cadre session send <sessionId> --machine <id> --text <message>` |
| Read stored history | `session.history` / `session.history.result` | `cadre session history <sessionId> --machine <id>` |
| Replay and follow | `session.attach` / `session.event` plus session state frames | `cadre session watch <sessionId> --machine <id>` |

Use the history response's opaque `cursor` as `--before` until `hasMore` is false. A history
page reads the vendor's transcript and may be unavailable for a session that has not written
one. A watch reads the daemon's bounded replay buffer and follows live updates. A dropped
connection ends the command. Resume with `--from-seq` set to the first sequence you have not
persisted; replay and live updates may interleave, so do not advance past an unseen sequence.
If the replay ring no longer has an event, use history to recover the stored transcript. Live
sequences are not transcript offsets and are not durable across daemon restarts. A send timeout
does not prove the message failed; check the conversation before retrying. `--client-msg-id`
correlates one send with its receipt; it is not an idempotency key.

## Automated checks

`packages/client/src/cliCollaboration.e2e.test.ts` uses the shipping CLI and desktop controller
against a disposable daemon. It compares history and checks that the desktop sees a CLI message
that the Codex test adapter received exactly once. `one_client_drives_two_machines_through_the_real_relay`
in `crates/cadre-forwarder/tests/live_relay.rs` exercises two machine uplinks, roster aggregation,
and machine-specific routing through a Go relay on loopback.

Run the real-relay case in PowerShell:

```powershell
Push-Location services/api
go build -o "$env:TEMP/cadre-test-relay.exe" ./cmd/cadre-relay
Pop-Location
$env:CADRE_GO_RELAY_BIN = "$env:TEMP/cadre-test-relay.exe"
Push-Location crates
cargo test --locked -p cadre-forwarder --test live_relay one_client_drives_two_machines_through_the_real_relay
Pop-Location
```

## Smoke test on two machines

Start a daemon on each enrolled machine as its usual user. Use the same test account on both
or share the machines with a test account that has write access. Check `cadre ps --json --url
<relay>` until both machines report `online: true` and `answered: true`. Pick one disposable idle
SDK session on each machine with a transcript already on disk. Run this from a client signed in
to that relay:

```sh
node scripts/smoke-multi-machine.mjs --url https://relay.example \
  --cadre path/to/cadre --machine machine-a --session session-a \
  --machine machine-b --session session-b
```

This is read-only until you add `--write`, which sends one test message to each session and
checks both live delivery to a separate watcher and replay on reconnect. To exercise another
person's view, pass `--watch-account <id>` for an account with read access to both sessions.
The script does not install anything on either machine, change shares, or restart daemons.

The runner prints wall-clock times for roster, history, attach, send receipt, live observation,
and replay. These include CLI startup and a fresh relay connection, not model response time.
Compare runs under the same delay and account configuration, and space out repeats so relay
rate limiting does not skew the results.

In a Windows and macOS test through an isolated Go relay on a third host, `ps` returned both
rosters in a median 209 ms, down from 1,737 ms (three runs per build). With 100 ms of proxy
delay on each REST request and in each direction of the client's WebSocket, the median fell
from 3,968 ms to 1,678 ms. At that delay, the smoke checks took about 1.5-1.7 s each for
history, attach, send receipt, live observation, and replay. A Codex-only fixture rerun also
passed, including rejecting observer writes on both machines. The macOS daemon was an older
compatible build; these checks did not require live model credentials or measure a native build
of this branch on that host.
