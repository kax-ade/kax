# Go relay fan-out: measured, not derived

Issue #160. Every fan-out figure for the relay had been arithmetic from reading code since the
TypeScript harness was deleted with `packages/relay` (#112). This page records what the Go relay
did under load on one machine, how that was measured, what the numbers do **not** cover, and the
sizing it suggests for the alpha.

**Everything below is a local number.** It was taken on a developer Mac shared with other
agents' builds, not on the production box type. Treat the sizing as a floor pending a run on the
production box type (see [what is still missing](#what-is-still-missing)).

## Headline

With the relay capped at the stated cores, 3 viewers per session, 10 frames/s per session and the
default size mix:

| | measured |
|---|---|
| Relay CPU per delivery | **~22–30 µs** with the relay capped at 1–2 cores (Go spreads out and spends ~45 µs when left uncapped on 15 cores) |
| One core | **22.5k deliveries/s** at p99 30 ms (pass); **30k/s** at p99 763 ms (fail) |
| Two cores | **45k deliveries/s** (219 MB/s delivered) at p99 233 ms (pass, at the limit) |
| Memory per connected socket | **~44–48 KiB** idle (≈50–55 KiB in 100-viewer rooms) |
| 10,400 sockets | connected in 0.8 s, **460 MiB** RSS connected, 655 MiB peak with traffic |
| Correctness | **0 misrouted, 0 outsider, 0 surplus** frames in every run, including every failing one |
| Where it breaks | **~45–55k deliveries/s, or ~100-viewer rooms at 10k sockets**, whichever comes first: a cliff of queue-full evictions, not a slope (see [the failure point](#the-failure-point)) |

**Alpha sizing, from the above:** a relay with **2 vCPU and 2 GiB of RAM** (container limit
1 GiB, `GOMEMLIMIT` ≈ 768 MiB) has roughly 10× headroom on CPU and 6× on sockets over the load
the alpha cohorts can generate. See [sizing](#sizing-the-alpha-relay).

## How to run it

```sh
cd services/api
go build -o /tmp/cadre-relay ./cmd/cadre-relay
go build -o /tmp/cadre-loadgen ./cmd/cadre-loadgen

# one run; spawns a fresh relay on loopback with a clean environment and a generated fixture
/tmp/cadre-loadgen run -relay-bin /tmp/cadre-relay -machines 500 -viewers 3 -rate 10

# step one dimension until a run fails
/tmp/cadre-loadgen run -relay-bin /tmp/cadre-relay -sweep machines=250,500,1000,1500 -json out.json

# stand in for an N-vCPU box
/tmp/cadre-loadgen run -relay-bin /tmp/cadre-relay -relay-gomaxprocs 2 -machines 1000
```

On the build fleet: **Actions → Relay fan-out load → Run workflow**
(`.github/workflows/relay-loadgen.yml`). It is dispatch-only and uploads `results.json`.

`cadre-loadgen prepare -dir D` writes the fixture, key set and environment for a relay you start
yourself; `run -url` then targets it (loopback only unless `-allow-remote`), and
`-machine-offset` lets several harness processes drive disjoint halves of one relay. **Never point
it at the hosted relay**: that relay would refuse every harness token, because the issuer and
audiences are harness-only, so the run would measure nothing and still be a connection storm.

### What one run does

- **Scenario.** N machine uplinks with S sessions each and M viewers per session. Each viewer is
  its own user holding an `observer` share on a shared machine: the lattice path the `share:`
  rooms were decomposed for. K *outsiders* connect and join nothing.
- **Handshake.** Machines do the full handshake (token, `challenge`, Ed25519 `proof`); viewers
  send `hello` and then `session.join`.
- **Traffic.** Each session receives machine→session frames at a fixed rate. The ciphertext
  size mix defaults to 70% 512 B, 25% 4 KiB and 5% 64 KiB. **That mix is an assumption, not
  telemetry**: it is the shape of the daemon's traffic from reading it, and there is no production
  traffic to sample yet. Viewers send 256 B frames upstream at 0.5/s.
- **Latency.** Each frame's `nonce` (which the relay cannot read) carries its direction, its
  session or viewer index, and both its send time and its *scheduled* send time. Latency is
  reported from both. The p99 threshold (250 ms) applies to the scheduled one, so a sender held
  back by the relay cannot hide in the percentiles (coordinated omission).
- **Checks.** Every receiver checks that each frame belongs to it. Upstream frames must also
  carry the `senderUserId` the relay stamped. Expected and delivered counts are compared **per
  receiver**, so one viewer's duplicates cannot cancel another's loss. A misrouted frame, a frame
  reaching an outsider, or a surplus delivery fails the run, however fast the run was.
- **Test oracle.** The harness is tested against the real server in process and against a
  deliberately wrong relay. The wrong relay has four modes: broadcast, duplicate, a swap that
  balances in aggregate, and an echo of upstream frames. Removing any one check turns its case
  red.
- **Cost.** Relay CPU and RSS are sampled from the process (`ps` on macOS, `/proc` on Linux).
  Host CPU idle is measured across exactly the measured window, and a run with less than 10% of
  the host idle is flagged as contended.

## Where the numbers were taken

| | |
|---|---|
| Host | Apple M5 Pro Mac mini: 15 logical CPUs (5 "super" + 10 "performance" cores), 24 GiB, macOS 27.0 |
| Toolchain | go1.27.1, darwin/arm64 |
| Relay | `cmd/cadre-relay` at `7f36cdaf`; this change does not touch `internal/relay` |
| Store | `relay.FixtureStore`: generated in-memory authorization, no Postgres |
| Network | loopback, 127.0.0.1; harness and relay on the same host |
| Cluster | single node (`CADRE_RELAY_REDIS_URL` unset) |
| Harness | `cadre-loadgen` at `40125abc`/`ef0fb03b`; raw results in [`relay-fanout-2026-09-25.json`](./relay-fanout-2026-09-25.json) |
| Date | 2026-09-25 |

**The host was not quiet.** Other agents were compiling Rust and running Playwright throughout.
The 1-minute load average sat between 5 and 46. On macOS that figure counts threads blocked in
the kernel, so it overstates contention: at load 20–40 the CPU was often still 50–80% idle.

The harness therefore measures host idle across each run's window, and every row below carries
it. A run was retried when the host was busy and the verdict was in doubt. **Rows where under
~30% of the host was idle are not evidence about the relay.** The clearest case: a relay capped
at one core "failed" while using only 0.47 of that core, because the host had nothing to give it.

## Results

All rows use 1 session per machine and 10 frames/s per session with the default size mix, unless
stated. `p50*`/`p99*` are downstream delivery latency measured from each frame's *scheduled* send.
`host idle` is across the measured window.

### Relay capped at N cores (standing in for an N-vCPU box)

`GOMAXPROCS=N`. Threads blocked in syscalls do not count against it, so this is a close stand-in
for an N-vCPU box, not an exact one. 3 viewers per session, 10 outsiders.

| cores | machines | sockets | deliveries/s | MB/s | p50* | p99* | loss | relay CPU | µs/delivery | relay RSS connected → peak | host idle | verdict |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|---|
| 1 | 500 | 2,010 | 15,000 | 72 | 0.08 ms | 9.6 ms | 0 | 0.43 | 27.2 | 108 → 151 MiB | 68% | pass |
| 1 | 750 | 3,010 | 22,490 | 109 | 0.21 ms | 29.6 ms | 0 | 0.58 | 24.4 | 156 → 216 MiB | 59% | pass |
| 1 | 1,000 | 4,010 | 30,000 | 145 | 16 ms | **763 ms** | 0 | 0.71 | 22.6 | 200 → 331 MiB | 52% | **fail**: latency |
| 1 | 1,250 | 5,010 | 36,887 | 179 | 524 ms | 7.3 s | 1.6% | 0.60 | 15.6 | 244 → 511 MiB | 32% | **fail** |
| 2 | 1,000 | 4,010 | 29,982 | 145 | 0.15 ms | 40 ms | 0 | 0.93 | 29.6 | 192 → 277 MiB | 50% | pass |
| 2 | 1,500 | 6,010 | 45,000 | 219 | 18 ms | 233 ms | 0 | 1.20 | 25.5 | 289 → 439 MiB | 43% | pass (at the limit) |
| 2 | 2,000 | 8,010 | 37,608 | 181 | 2.5 s | 9.3 s | 18.5% | 1.05 | 25.9 | 386 → 1,183 MiB | 24% | fail, **unresolved**: both attempts contended (24%, then 1% idle) |

The relay never reaches its full core budget before latency climbs. At 1 core it was at 0.71,
which is what one Go scheduler slot also running the garbage collector looks like near saturation.
**Read the capacity of a core as ~22k deliveries/s at this frame mix, not 1/22 µs.**

### Uncapped, scaling machines

| machines | sockets | deliveries/s | MB/s | p50* | p99* | relay CPU | µs/delivery | relay RSS peak | host idle | verdict |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 500 | 2,010 | 15,000 | 72 | 0.13 ms | 16 ms | 0.72 | 45.6 | 159 MiB | 49% | pass |
| 1,000 | 4,010 | 30,000 | 145 | 0.19 ms | 44 ms | 1.34 | 42.6 | 294 MiB | 18% | pass |
| 1,500 | 6,010 | 44,968 | 219 | 0.26 ms | 106 ms | 2.26 | 47.9 | 444 MiB | 27% | pass |

With 15 cores to spread across, the same work costs nearly twice the CPU of a capped relay. The
likely cause is Go's scheduler spinning on idle procs and its GC running in parallel. That is
inferred from the Go runtime's known behaviour, not profiled here. Either way, this is capacity the
relay *uses* when it is there, not capacity it *needs*. Size from the capped table.

### Fan-out width: viewers per session (100 machines)

| viewers/session | sockets | deliveries/s | MB/s | p50* | p99* | relay CPU | µs/delivery | KiB/socket | host idle | verdict |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 25 | 2,610 | 25,000 | 125 | <0.01 ms | 7 ms | 0.53 | 20.0 | 48.4 | 33% | pass |
| 50 | 5,110 | 49,990 | 250 | 0.33 ms | 48 ms | 1.05 | 20.0 | 49.8 | 23% | pass |
| 100 | 10,110 | 32,818–54,593 | 149–274 | 560 ms | 4.9–6.9 s | 1.13–1.81 | 31–32 | 52–55 | 39–42% | **fail**: eviction cliff (reproduced 3×) |

The marginal cost of one more viewer on a frame is ~20 µs. The per-frame cost (the relay decodes
the envelope and re-encodes it) is shared by every viewer, which is why wide rooms are cheaper per
delivery.

### What a frame costs, by size (500 machines × 3 viewers, uncapped)

| ciphertext | frames/s | deliveries/s | MB/s | relay CPU | µs/delivery | ≈ µs/frame |
|---:|---:|---:|---:|---:|---:|---:|
| 512 B only | 5,000 | 15,000 | 11 | 0.44 | 28 | ~85 |
| 64 KiB only | 500 | 1,500 | 99 | 0.57 | 251 | ~750 |

Small frames are per-message cost: the envelope, the syscall per recipient and the scheduler.
Large frames are per-byte cost, at roughly 90 MB/s per core, because `DecodeFrame` and `event()`
JSON-parse and re-serialise the base64 ciphertext even though the relay cannot read it. A stack
sample of a loaded relay shows `jsontext.consumeValue`, `jsonwire.AppendQuote` and GC above
everything else that is not a syscall. That is the obvious optimisation (see
[follow-ups](#found-along-the-way)).

### Idle capacity: the 10k-socket claim

100 machines × 3 viewers plus **10,000 connected outsiders**: 10,400 sockets.

| connect time | handshake p99 | relay RSS connected | peak with traffic | per socket | relay CPU | frames to outsiders |
|---:|---:|---:|---:|---:|---:|---:|
| 0.79 s (128 dials in flight) | 15 ms | 460 MiB | 655 MiB | 43.3 KiB | 0.17 | **0** |

10k connected sockets are ~0.5 GiB and almost no CPU when they are quiet. That is the half of the
old 10k-user claim this harness can speak to. The Redis keepalive half is not measured; see
[what is still missing](#what-is-still-missing).

## The failure point

Two failures showed up, and they look different.

**1. Throughput.** Above ~22k deliveries/s per core, latency climbs steeply: p99 went from 30 ms
to 763 ms between 22.5k/s and 30k/s on one core. Nothing is lost until much further, because the
queues absorb the backlog. This is ordinary saturation, and it scales with cores: two cores
carried 45k/s.

**2. A cliff in large rooms.** 100 sessions × 100 viewers (10,110 sockets) failed three times out
of three, with the host 36–42% idle and the relay at 1.1–1.8 cores:

```text
disconnects by second from traffic start: +6s:2305 +7s:965 +8s:252 +9s:2 ... +18s:1
```

That is 3,500 connections evicted in three seconds, machine uplinks first. The evicted peers were
reset by the relay (`connection reset by peer`), which is `Conn.abort`. That path fires when a
peer's 64-message outbound queue (`OutboundQueueDepth`) is full. Two things were ruled out:

- **The harness.** Two harness processes each driving half of it (`-machine-offset`) failed the
  same way, each using less CPU than the single harness had.
- **The presence storm on its own.** 20 rooms × 100 viewers joining, with little traffic, passed
  with no evictions, despite 111k presence messages. Presence on `session.join` is O(V²)
  messages and O(V³) bytes per room.

**What starts it is not established.** The working hypothesis:

- A 100-viewer room's uplink carries 50 upstream frames/s, so its 64-slot queue holds about
  **1.3 s** of any stall.
- A stall of that length evicts the uplink.
- Every eviction then publishes a whole-room `presence` (O(V) bytes) to the room and its uplink,
  which fills the next queues.

The relay does not count or log queue-full evictions, so this cannot be confirmed from the outside.
That is the first follow-up below.

**Also seen, and not the relay:**

- **Listen backlog.** With two harnesses dialling at 64 each, a handful of connections were reset
  at the HTTP upgrade. That is macOS's default listen backlog of 128
  (`kern.ipc.somaxconn`); Linux defaults to 4096.
- **Host starvation.** Every failure on a host under ~30% idle looked like this cliff too. That is
  why those rows are marked.

## Sizing the alpha relay

The alpha plan (#757, #756) is cohorts of ~5, then 25–50, then a waitlist: call it **≤ 300
active users**. That load looks like this:

- **Sockets.** Each desktop client holds one relay socket per machine it drives (Phase 5's
  `MultiMachineTransport`), and each daemon holds one uplink. With 2 machines per user and 2
  viewers on the average machine, that is **≈ 1,500 sockets**.
- **Traffic.** Assume a generous 20% of 600 sessions streaming at once, at 10 frames/s, to 2
  viewers each: **≈ 2,400 deliveries/s**.

Against that:

| resource | alpha estimate | measured on 2 cores | headroom |
|---|---:|---:|---:|
| deliveries/s | ~2,400 | 45,000 (p99 233 ms); 30,000 at p99 40 ms | **≥ 12×** |
| sockets | ~1,500 | 10,400 connected in 0.8 s | **~7×** |
| relay RSS | ~70 MiB (1,500 × 46 KiB) + ~20 MiB base | 460 MiB at 10k sockets, 655 MiB peak | fits in 1 GiB |

**Recommendation (local numbers, pending a run on the production box type):**

1. **2 vCPU, 2 GiB RAM** for the relay host. One vCPU would carry the load (≈ 9× headroom), but
   it would share that core with GC, TLS termination in Caddy and coturn. A second core is the
   cheapest insurance against the cliff above, which is the thing that hurts.
2. **Give the `cadre-relay` container a memory limit of 1 GiB with `GOMEMLIMIT=768MiB`** (this is
   #748's "resource limits"). The worst case is not the measured peak. It is
   `sockets × 64 queued messages × up to 1 MiB`, which is unbounded in practice, so the limit is
   what turns a pathological client into an OOM of one container instead of the host.
3. **Watch sockets and rooms, not CPU.** The failure seen here was a cliff in 100-viewer rooms, not
   a CPU ceiling. Alert at **> 5,000 sockets on one node** or **any room > 50 viewers**. The
   per-IP socket cap in #747 is what keeps one client from building such a room by itself.
4. **Re-measure on the production box** before trusting any of the multipliers above: run the
   workflow, or `cadre-loadgen` on a box of the chosen type, with `-relay-gomaxprocs` equal to its
   vCPUs.

## Found along the way

These are not fixed here. Each wants its own issue.

1. **Queue-full evictions are silent.** `Conn.send`'s `default` branch calls `abort()` with no
   counter and no log. That is the only way to tell a relay shedding slow peers from a relay that
   is broken, and it is the one fact the cliff above could not be confirmed without. Add a
   counter, a sampled log line and a health field.
2. **Presence is per membership change and whole-room.** One `presence` listing every viewer goes
   to the room and its uplink on every join and every departure: O(V²) messages and O(V³) bytes to
   fill a room, and the same again as a room empties. Coalescing it (at most one per room per
   interval) would turn a 100-viewer join storm from ~5,000 messages into a handful, and would
   stop an eviction from feeding the next one.
3. **The relay re-encodes ciphertext it cannot read.** Parsing and re-serialising the `frame`
   envelope costs ~750 µs per 64 KiB frame and dominates CPU for bulk traffic. Validating the
   routing members and splicing the relay-stamped fields into the original bytes would make the
   per-byte cost close to a copy.
4. **The fixture store is O(n) per share lookup** (`sharesForUser`, `listShares`). This is test-only
   (Postgres answers from an index), but it is visible in large harness runs at handshake and in
   the 30 s visibility sweep. It is not in any production path.

## What is still missing

- **The production box type.** Everything here is one Apple-silicon Mac on loopback. Linux x86,
  a real NIC, TLS through Caddy and cloud vCPUs will differ. The workflow runs on the self-hosted
  Linux build fleet, which is closer but is shared by other CI jobs.
- **Postgres.** A fixture store answers the handshake and `session.join` from memory. In
  production each is several reads. The connect-phase figures here are a lower bound, and a
  reconnect storm against Postgres is unmeasured. The steady-state fan-out does not touch the
  store, so the delivery figures carry over.
- **Redis and more than one node.** Cross-node fan-out (`cluster.go`) and the Redis presence and
  keepalive traffic behind the old "~1,000 Redis ops/s at 10k sockets" figure are not driven.
  There was no Redis on this host. A single-node figure is still the per-node ceiling a cluster is
  sized from.
- **The 2-core, 2,000-machine point** stayed unresolved. Both attempts landed on a busy host.
- **Real traffic shape.** The frame-size mix and rates are assumptions. The first alpha cohort's
  aggregate metrics (#756) should replace them.
