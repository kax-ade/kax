# Workspace transport and latency validation

This is the **target design and acceptance guide**, not a report of measured latency. Local
workspaces use the daemon's loopback WebSocket. Online workspaces should use workspace-scoped
loopback on the same PC, direct WebRTC on another PC, and TURN or the encrypted relay socket
as fallback. The relay owns workspace metadata, discovery, admission, revocation and signaling.
The machine owns execution, folders and live transcripts. A project is not a Git repository.

## Operation by operation

These are planning estimates with a running daemon, an established connection, an SSD, and a
healthy remote path at 20-80 ms RTT and 50-150 Mbps effective throughput. They exclude model
inference and tool execution.

| Operation | Local workspace | Online workspace, same PC | Online workspace, another PC |
| --- | --- | --- | --- |
| Open workspace / refresh sidebar | Desktop → loopback daemon: `project.list` and `session.list` in parallel. **20-100 ms**. | Render cached catalog, or fetch it from relay. In parallel, fetch the authorized session/folder roster over scoped loopback. **30-120 ms cached; 100-350 ms uncached**. | Same catalog lookup; fetch rosters over existing peers in parallel. Render as each answers. **60-200 ms cached; 120-400 ms uncached**. |
| Click a project already in the sidebar | Filter in-memory roster. **<20 ms**, no request. | Same. Catalog defines the project; daemon supplies its folders and sessions. **<20 ms**. | Same. Only fetch a missing roster from its machine. **<20 ms** with roster loaded. |
| Open conversation / first answer | Proposed `session.open` → loopback daemon → newest turns plus cursor; start live subscription. **30-120 ms**. | Same request over scoped loopback with daemon-side access checks. **30-120 ms**, zero relay calls. | Same request and response on existing peer. **60-220 ms**, zero application-relay calls on direct P2P. |
| Load the entire conversation | `session.open(full)` → newest turns → older turns and detail chunks → completion marker. **0.4-1.0 s** for the fixture below. | Same stream over scoped loopback. **0.4-1.0 s**. | Same stream over the peer. **0.6-2.0 s**. No request per page. |
| Expand one turn | One `session.rounds` detail read, or none if loaded. **10-80 ms** for a small turn. | Same over scoped loopback. **10-80 ms**. | Same over the peer. **40-180 ms**. Stream large outputs. |
| Browse folder / open small file | One `fs.listDir` or `fs.readFile` to the daemon. **10-60 ms**. | Same over scoped loopback, limited to authorized folders. **10-60 ms**. | Same over the peer. **40-150 ms**, plus transfer time for large files. |
| Start a chat | `session.spawn` → acknowledge with session ID → stream events. **20-100 ms** to acknowledge. | Same over scoped loopback; daemon checks project/folder access. **20-100 ms**. | Same over the peer. **50-200 ms**. Provider startup is extra on all paths. |
| Send message / approve action | One command over loopback; acknowledgment and events on the existing connection. **10-60 ms** to acknowledge. | Same over scoped loopback. **10-60 ms**. | Same over the peer. **40-150 ms**. |
| Edit project metadata, members or permissions | Local project mutations go to the daemon. **20-100 ms**; no shared member roster. | One relay mutation with the existing credential, followed by pushed metadata/access updates. **100-350 ms** to acknowledge. | Same. **100-350 ms**. |
| Open cloud-only archive | No cloud request for a local transcript. | `GET /archives/{id}` for metadata/key info → `GET /archives/{id}/contents` for chunk locations → download encrypted chunks → decrypt and render locally. **0.5-3 s** for a small archive. | Same cloud path. **0.5-3 s**. |

## The cost paid once

| Starting state | Requests before the machine is ready |
| --- | --- |
| Local workspace, no socket | Open loopback WebSocket → daemon identity challenge → authenticated hello. **10-80 ms**. |
| Online workspace on the same PC, no scoped socket | Match the daemon binding → reuse or fetch workspace admission → prove admission to local daemon. **20-100 ms** with valid admission; **80-300 ms** if a relay call is needed. No ICE or TURN. |
| Online workspace on another PC, no peer | Reuse account credential → get machine admission and key grants → broker offer/answer and ICE candidates, fetching ICE credentials when needed → open peer. **0.3-1.5 s** direct; **0.7-3 s or more** through TURN. Start on workspace entry, not on chat click. |
| No valid relay credential | Refresh once if possible; otherwise `/auth/challenge` → `/auth/verify`. **0.1-0.4 s** extra, shared across dials. A long-lived, revocable connection does not require a long-lived bearer. |

## How to validate

- Use the same transcript, machine and build in local workspace and online/scoped-loopback mode.
  Repeat from a second machine on direct WebRTC, TURN and relay-socket fallback. Log the chosen
  route for both request and response, including unsolicited live events.
- Test a cold connection with a warm transcript index, then a warm connection with a cold index,
  then both cold. Measure at least 20 runs per case and report median and p95. Record machine
  ready, first visible answer, history complete and live caught up as separate timestamps.
- Start with 60 turns and **6 MB sent on the wire**, including tool output. Remote transfer alone
  costs **0.3-1.0 s** at the assumed throughput. Repeat with an active turn, a large Claude DAG
  with rewinds, and a large Codex rollout. Verify ordering and no omissions/duplicates at the
  history-to-live boundary.
- Count auth, room, grants, signaling and payload requests separately. On an established direct
  peer, changing projects or opening another chat must not mint a token, renegotiate ICE or
  perform a relay room round trip. Full load should be one client request with a streamed reply.
- Exercise different signed-in accounts on the same PC, multiple bindings, explicit project
  denials and permission revocation mid-stream. A scoped route must never inherit the privileged
  local-workspace identity. Verify revocation also when the control connection drops.

## Implementation checkpoints

1. Keep the relay fallback usable without waiting on optional ICE setup; reuse valid account
   credentials across machine dials. Neither change grants machine or project access.
2. Make the first daemon reply cheap on a cold transcript index as well as on the wire. Keep
   canonical Claude branch selection and stable Codex round IDs.
3. Same-PC desktop connections can upgrade to scoped loopback after the relay admits the machine.
   The desktop only attempts the upgrade for a locally reported binding. The socket uses a
   one-use proof and dispatches under the relay identity, never the local-owner identity.
4. A session attach still joins the relay room once to establish session admission. Afterward,
   opted-in session events can use WebRTC or scoped loopback. A standalone upgraded relay reports
   its exact audience, so the daemon can omit the room copy if every recipient has an open direct
   channel. Older and clustered relays, mixed audiences, and multiple sockets for one account
   retain the room copy. Failed direct writes can fall back to relay.
5. The proposed single-request `session.open` stream remains a target. The current client
   still reads `session.rounds` pages.

## Measured checkpoint

Windows debug build, December 2, 2026. These are transport tests, not UI first-paint timings.
The fixture used real TCP/WebSocket connections and an in-process relay stub on the same PC.
Run from `crates/` with
`cargo test --locked -p cadre-forwarder --test channel -- --nocapture`.

| Measurement | Relay stub | Scoped loopback |
| --- | ---: | ---: |
| 30 small request/reply cycles, median | 0.520 ms | 0.310 ms |
| 30 small request/reply cycles, p95 | 0.654 ms | 0.533 ms |
| Relay payload replies in those cycles | 30 | 0 |
| Scoped upgrade after relay admission (one sample, includes rejected proof) | Not applicable | 2.573 ms |

Three synthetic history replies totaling 6 MiB of event payload reassembled through the relay
fallback in 2,995 ms in the debug test harness (51 encrypted frames). The direct delivery test
observed zero room frames for an exclusively direct audience and a room frame after a second
socket joined. This is a routing assertion, not a remote WebRTC latency sample.

The real-session check on the same PC measured a warm 51-turn, 568 kB Codex index over the
local workspace: first page 3.5 ms median (3.9 ms p95) and full index 15.3 ms median
(16.3 ms p95), 23 samples. One full-detail read took 2.35 s for 32.8 MB. The production-relay
comparison did not complete: session reads returned inconsistent admission results even
though the session appeared in the bound roster. Do not use these measurements as a
production online/loopback comparison or a cold-index benchmark.
