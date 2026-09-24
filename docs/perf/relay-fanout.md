# Go relay fan-out: measured, not derived

Issue #160. Every fan-out figure for the relay had been arithmetic from reading code since the
TypeScript harness was deleted with `packages/relay` (#112). This page records:

- what the Go relay did under load on one machine;
- how that was measured;
- what the numbers do **not** cover;
- the sizing they suggest for the alpha.

**Everything below is a local number.** It was taken on a developer Mac shared with other agents'
builds, not on the production box type. Treat the sizing as a floor pending a run on the production
box type ([what is still missing](#what-is-still-missing)).

## Headline

All figures use 3 viewers per session, 10 frames/s per session and the default size mix, unless
stated. Raw data is in [`relay-fanout-2026-09-25.json`](./relay-fanout-2026-09-25.json).

| | measured |
|---|---|
| Relay cost | **~78–86 µs of CPU per inbound frame** with the relay capped at 1–2 cores (passing rows). Uncapped, **~19–28 µs per extra viewer** a frame goes to |
| One core | **7,500 frames/s** (22,500 deliveries/s): passes, but p99 is up to 216 ms. **10,000 frames/s** fails, with p99 2.3–3.5 s |
| Two cores | **10,000 frames/s** at p99 36 ms (one of two attempts; the other was 331 ms at 31% idle). **15,000 frames/s** (45,000 deliveries/s, 218 MB/s) at p99 76–233 ms. Offered **20,000 frames/s**, it fails |
| Wide rooms | 100 rooms × 100 viewers: **100,000 deliveries/s (498 MB/s) at p99 85 ms**, with the relay at 2.7 cores. Fan-out width is cheap; inbound frames are what cost |
| Memory | **~43–47 KiB per connected socket**; 50–55 KiB in 25–100-viewer rooms, where presence lists are longer |
| 10,400 sockets | connected in 1.3 s on a 2-core relay: **454 MiB** RSS connected, 648 MiB peak with traffic |
| Correctness | **0 misrouted, 0 outsider, 0 surplus** frames in every run, failing runs included |
| Ceiling on this host | **~15,000 inbound frames/s on two cores, and 10,000–15,000 uncapped.** More cores did not raise it. Past it, the relay stopped using more CPU even with half the host idle ([the failure point](#the-failure-point)) |

**Alpha sizing:** a relay with **2 vCPU and 2 GiB**, with a 1 GiB container limit and
`GOMEMLIMIT=768MiB`, has about **8× headroom on inbound frames and 5.8× on sockets** over what the
alpha cohorts can generate. See [sizing](#sizing-the-alpha-relay).

## How to run it

```sh
cd services/api
go build -o /tmp/cadre-relay ./cmd/cadre-relay
go build -o /tmp/cadre-loadgen ./cmd/cadre-loadgen

# One run. This spawns a fresh relay on loopback, with a clean environment and a generated fixture.
/tmp/cadre-loadgen run -relay-bin /tmp/cadre-relay -machines 500 -viewers 3 -rate 10

# Step one dimension until a run fails.
/tmp/cadre-loadgen run -relay-bin /tmp/cadre-relay -sweep machines=250,500,1000,1500 -json out.json

# Stand in for an N-vCPU box.
/tmp/cadre-loadgen run -relay-bin /tmp/cadre-relay -relay-gomaxprocs 2 -machines 1000
```

On the build fleet, use **Actions → Relay fan-out load → Run workflow**
(`.github/workflows/relay-loadgen.yml`). It is dispatch-only, caps the relay at 2 cores by default,
and uploads `results.json`.

Other modes:

- **`prepare -dir D`** writes the fixture, key set and environment for a relay you start yourself.
- **`run -url`** then targets that relay. It is loopback-only unless you pass `-allow-remote`.
- **`-machine-offset`** lets several harness processes drive disjoint halves of one relay. That is
  how a harness ceiling is told apart from a relay ceiling.

**Never point `-url` at the hosted relay.** It would refuse every harness token, because the issuer
and audiences are harness-only. The run would measure nothing and would still be a connection storm.

### What one run does

- **Scenario.** N machine uplinks with S sessions each, and M viewers per session. Each viewer is
  its own user with an `observer` share on a shared machine, which is the lattice path the `share:`
  rooms were built for. K *outsiders* connect and join nothing.
- **Handshake.** Machines do the full handshake: token, `challenge`, then an Ed25519 `proof`.
  Viewers send `hello`, then `session.join`.
- **Traffic.** The default ciphertext mix is 70% 512 B, 25% 4 KiB and 5% 64 KiB. **The mix is an
  assumption, not telemetry**: it is the shape of the daemon's traffic from reading the code, and
  there is no production traffic to sample yet. Viewers also send 256 B frames upstream at 0.5/s.
- **Schedule.** Senders run open-loop, so a relay that pushes back shows up as lag, not as a lower
  rate. A frame counts toward the measured window by when it was *due*. A sender that falls behind
  clears its backlog until the drain ends. Anything still unsent then, or whenever a socket dies,
  fails the run.
- **Latency.** Each frame's `nonce` carries its direction, a global session or viewer index, and
  two times: when it was sent and when it was due. Both are measured on one monotonic clock.
  Latency is reported from both times. The 250 ms p99 threshold applies to the scheduled one, so a
  held-back sender cannot hide in the percentiles.
- **Correctness.** Every receiver checks each frame:
  - it must be for the receiver's own session, or its own machine;
  - it must travel in the right direction;
  - upstream frames must carry the `senderUserId` the relay stamped.

  Expected and delivered counts are compared **per receiver**, so one viewer's duplicates cannot
  cancel another's loss. A misroute, a frame reaching an outsider, or a surplus fails the run
  however fast it was.
- **The harness's own tests.** It is tested against the real server in process, and against a
  deliberately wrong relay with seven modes: broadcast, duplicate, a swap that balances in
  aggregate, upstream echo, a mis-stamped sender, upstream to every machine, and downstream to the
  machines. Removing each check turns its case red, with one exception: the machine-side direction
  check is backed by the sender-stamp check, so removing it alone leaves the tests green.
- **Cost.** Relay CPU and RSS are sampled from the process (`ps` on macOS, `/proc` on Linux).
  Host CPU idle is measured across the measured window: `/proc/stat` deltas on Linux, `iostat` to
  the whole second on macOS. A run is flagged as contended when the host was under 30% idle **and**
  other processes used at least 30% of it.

## Where the numbers were taken

| | |
|---|---|
| Host | Apple M5 Pro Mac mini: 15 logical CPUs (`hw.perflevel0` "Super" ×5, `hw.perflevel1` "Performance" ×10), 24 GiB, macOS 27.0 |
| Toolchain | go1.27.1, darwin/arm64 |
| Relay | `cmd/cadre-relay` at `7f36cdaf`. This change does not touch `internal/relay` |
| Store | `relay.FixtureStore`: generated in-memory authorization, no Postgres |
| Network | loopback (127.0.0.1); harness and relay on the same host |
| Cluster | single node (`CADRE_RELAY_REDIS_URL` unset) |
| Harness | `cadre-loadgen` at `b954161a` for every row below. The JSON's `history` holds runs from an earlier build, cited where named |
| Date | 2026-09-25 |

**The host was not quiet.** Other agents were compiling Rust and running Playwright the whole time.
The 1-minute load average ranged from 4 to 47 over the session, and was often 15–40 even when half
the CPU was idle across a run's window. On macOS, the load average counts threads blocked in the
kernel, so it is not the contention signal here; measured idle is.

Each run was gated on the host being at least 45% idle when it started. It was retried up to twice
when its own window came out under 30% idle. A few rows were then re-run by hand once the host went
quiet; where that happened, the table shows every attempt, not just the best. Every row carries its
window's idle figure.

**How to read contended rows:**

- **A failure on a busy host is not evidence against the relay.** An earlier run capped at one
  core failed while using 0.47 of that core, with 17% of the host idle and other processes on 11
  cores.
- **A pass on a busy host is still evidence for the relay**, and a conservative one.
- **CPU per frame from a busy run** may be inflated by time spent descheduled.

## Results

`p50`/`p99` are downstream delivery latency measured from each frame's *scheduled* send.
`host idle` is across the measured window, followed by the cores other processes used.

### Relay capped at N cores

These rows stand in for an N-vCPU box using `GOMAXPROCS=N`. Threads blocked in syscalls do not
count against it, so it is a close stand-in, not an exact one. 3 viewers/session, 10 outsiders.

| cores | machines | sockets | frames/s in | deliveries/s | MB/s | p50 | p99 | relay CPU | µs CPU / frame | RSS connected → peak | host idle / others | verdict |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|---|
| 1 | 500 | 2,010 | 5,000 | 15,000 | 72 | 0.22 ms | 216 ms | 0.42 | 84 | 107 → 165 MiB | 59% / 4.9 | pass |
| 1 | 750 | 3,010 | 7,500 | 22,500 | 108 | 1.5 ms | 216 ms | 0.59 | 79 | 155 → 234 MiB | 49% / 5.7 | pass (three earlier attempts at ~20% idle were flagged contended and failed; earlier build: p99 30 ms at 59%) |
| 1 | 1,000 | 4,010 | 10,000 | 30,000 | 145 | 31 ms | **3.5 s** | 0.62 | 62 | 199 → 381 MiB | 42% / 6.7 | **fail**: latency (also failed at 27% idle: p99 2.3 s) |
| 2 | 1,000 | 4,010 | 10,000 | 30,000 | 145 | 0.16 ms | 36 ms | 0.86 | 86 | 202 → 281 MiB | 65% / 2.5 | pass |
| 2 | 1,000 | 4,010 | 10,000 | 30,000 | 145 | 1.0 ms | **331 ms** | 0.96 | 96 | 191 → 311 MiB | 31% / 7.7 | **fail**: latency. Not flagged contended |
| 2 | 1,500 | 6,010 | 15,000 | 45,000 | 218 | 4.7 ms | 76 ms | 1.16 | 78 | 279 → 410 MiB | 59% / 2.2 | pass (earlier build: p99 233 ms at 43% idle) |
| 2 | 2,000 | 8,010 | offered 20,000 (18,495 sent) | 54,650 | 264 | 596 ms | 7.6 s | 1.00 | 54† | 378 → **1,029 MiB** | 33% / 6.5 | **fail**: 22,584 frames never sent, 185 viewers dropped |

† On failing rows, CPU per frame is **understated**: CPU is sampled over the window, but a
backlogged sender can still send frames due in the window during the drain after it. The same goes
for the "frames/s" columns of failing rows, which count what was due, not what the relay managed in
the window.

**The capped relay never used its full budget before latency climbed.** At one core it plateaued
at 0.6 of that core. The rows cannot say why. The candidates are these, and nothing here tells them
apart:

- time spent in syscalls, which `GOMAXPROCS` does not count;
- the scheduler placing the relay's threads on the slower cores while the host was busy;
- a single scheduler slot that is also running the GC.

Read a core's capacity as **5,000–7,500 inbound frames/s at this mix**, not as 1 / (µs per frame).

### Uncapped (up to 15 cores available)

| machines | frames/s in | deliveries/s | p50 | p99 | relay CPU | µs CPU / frame | host idle / others | verdict |
|---:|---:|---:|---:|---:|---:|---:|---|---|
| 500 | 5,000 | 15,000 | 0.14 ms | 6.4 ms | 0.68 | 135 | 69% / 3.1 | pass |
| 1,000 | 10,000 | 30,000 | 0.14 ms | 38 ms | 1.35 | 135 | 60% / 2.7 | pass |
| 1,500 | 15,000 | 45,000 | 0.9–23 ms | 440–533 ms | 2.13 | 142 | 32% / 5.4; 10% / 8.9 | **fail** twice; an earlier build passed at 27% idle with p99 106 ms (`history`). This is the edge |
| 2,000 at 15/s | 21,297 of 30,000 | 44,911 | 3.1 s | 14 s | 1.84 | 86 | 55% / 2.2 | **fail**: 135,643 frames never sent, 1,685 dropped |

With more cores to spread across, the same work costs ~1.6× the CPU per frame of a capped relay.
One hypothesis is Go's scheduler spinning and its parallel GC; another is thread placement on the
two kinds of core. Neither was profiled. More CPU did **not** buy more throughput: uncapped, the edge is
between 10,000 and 15,000 frames/s, no higher than on two cores.

### Fan-out width (100 machines, 1,000 frames/s in)

| viewers/session | sockets | deliveries/s | MB/s | p50 | p99 | relay CPU | KiB/socket | host idle / others | verdict |
|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| 25 | 2,610 | 25,000 | 124 | 0.33 ms | 6.1 ms | 0.59 | 50.7 | 76% / 1.5 | pass |
| 50 | 5,110 | 50,000 | 249 | 0.41 ms | 27.5 ms | 1.07 | 52.6 | 55% / 3.4 | pass |
| 100 | 10,110 | **100,000** | **498** | 1.7 ms | 85 ms | 2.72 | 52.5 | 38% / 2.6 | pass |

The per-viewer costs below come from these uncapped runs.

**Two controls for room size at a fixed load.** Both use 100-viewer rooms offered 50,000
deliveries/s:

- **5,060 sockets** (50 machines at 10/s): p99 35 ms, pass.
- **10,110 sockets** (100 machines at 5/s): p99 65 ms, pass.

So room size alone is not a limit at this scale. The marginal cost of one more viewer on a frame
is **~19–28 µs** (uncapped), from (1.07 − 0.59) / 25k and (2.72 − 0.59) / 75k.

**The same 100 × 100 shape failed three times out of three under an earlier build.** None of those
runs was flagged contended: the host was 36–42% idle, and other processes used 4.2–5.6 cores
against 2.6 in the passing run. The earlier build's changes did not touch delivery. They lost
3,722–6,115 connections each. The one run with a timeline lost 3,522 of them within three seconds,
a cliff, not a slope. The relay drops a peer silently when that peer's outbound
queue fills or a write times out, so what started the drops cannot be confirmed from outside the
relay. The instrumentation that would confirm it is the first follow-up.

### What a frame costs, by size (500 machines × 3 viewers, uncapped)

| ciphertext | frames/s in | deliveries/s | MB/s | relay CPU | CPU per frame (upper bound) |
|---:|---:|---:|---:|---:|---:|
| 512 B only | 5,000 | 15,000 | 10 | 0.45 | ~91 µs |
| 64 KiB only | 500 | 1,500 | 99 | 0.45 | ~910 µs (~73 MB/s ingested per core) |

These are upper bounds, because relay CPU also includes 750 small upstream frames/s.

- **Small frames** are dominated by per-message cost: the envelope, the syscalls and the scheduler.
- **Large frames** are dominated by per-byte cost. `DecodeFrame` and `event()` JSON-parse and
  re-serialise the base64 ciphertext even though the relay cannot read it.

### The 10k-socket claim

100 machines × 3 viewers plus **10,000 connected outsiders** gives 10,400 sockets. The relay was
capped at 2 cores.

| connect time | handshake p99 | RSS connected | peak with traffic | per socket | relay CPU | frames to outsiders |
|---:|---:|---:|---:|---:|---:|---:|
| 1.31 s (128 dials in flight) | 35 ms | 454 MiB | 648 MiB | 42.8 KiB | 0.13 | **0** |

Ten thousand quiet sockets cost about half a GiB and almost no CPU. That is the half of the old
10k-user claim this harness can test. The Redis keepalive half is not measured
([what is still missing](#what-is-still-missing)).

## The failure point

On this host the relay topped out at about **15,000 inbound frames/s on two cores, and between
10,000 and 15,000 uncapped**. More cores did not raise it. Two shapes past that point failed (see
the table after the list):

- **1 core at 10,000 frames/s:** latency went first, then loss.
- **Past ~15,000 frames/s:** both failing shapes — 2 cores offered 20,000 frames/s, and uncapped
  offered 30,000 — ended the same way:
  - senders fell ever further behind;
  - frames due in the window were never sent;
  - peers were dropped.

| what was ruled out | how |
|---|---|
| The harness | Splitting the 30,000-frame/s run across two harness processes (`-machine-offset`) failed the same way. Each harness used ~1.4 cores and the relay 1.72, with the host 46% idle |
| Host contention | The uncapped 30,000-frame/s run failed with the host 55% idle and other processes on 2.2 cores |
| Room size | See the controls above |

**What it looks like from inside.** A macOS `sample` of the relay during an exploratory
30,000-frame/s run is not in the JSON. `sample` records where every thread is, running or not, so
it shows where threads *were*, not what was using CPU. Most threads were parked. About 8,100 samples
were inside `write` and 4,700 inside `read`, against about 1,500 in the relay's own Go code, which
was mainly JSON (`jsontext.consumeValue`, `jsonwire.AppendQuote`) and GC. The relay makes one `write`
syscall per message per recipient.

Whether the ceiling belongs to macOS's loopback TCP path, to that design, or to something else is
**not established here**. A Linux run with a CPU profile will separate them.

**Also seen, probably not the relay:** two harnesses each dialling 64 at a time lost 232 of 10,110
connections (2.3%), reset at the HTTP upgrade. 128 in flight against macOS's default listen backlog
of 128 (`kern.ipc.somaxconn`) is the likely cause; Linux defaults to 4,096. This was not confirmed.

## Sizing the alpha relay

The alpha plan (#757, #756) is cohorts of ~5, then 25–50, then a waitlist: call it **≤ 300 active
users**.

- **Sockets:**
  - each user's daemon holds one uplink, and each desktop client holds one relay socket per
    machine it drives (Phase 5's `MultiMachineTransport`);
  - at 2 machines per user that is 600 uplinks;
  - at 2 viewers on the average machine, 1,200 client sockets;
  - **≈ 1,800 sockets** in all.
- **Traffic:** a generous 20% of 600 sessions streaming at once, at 10 frames/s each, is
  **≈ 1,200 inbound frames/s**. Going to 2 viewers each, that is **≈ 2,400 deliveries/s**.

| resource | alpha estimate | measured, relay capped at 2 cores | headroom |
|---|---:|---:|---:|
| inbound frames/s | ~1,200 | 10,000 at p99 36 ms (and once 331 ms on a busy host); 15,000 at p99 76–233 ms | **~8×** (12× to the edge) |
| sockets | ~1,800 | 10,400 connected in 1.3 s | **~5.8×** |
| relay RSS | ~85 MiB (1,800 × 47 KiB) + ~20 MiB base | 454 MiB at 10,400 quiet sockets, 648 MiB peak; **1,029 MiB** at 8,010 sockets when overloaded | well under 768 MiB at alpha load |

**Recommendation (local numbers, pending a run on the production box type):**

1. **2 vCPU and 2 GiB of RAM** for the relay host. One core carried 7,500 frames/s (6× the
   estimate), but with a p99 of up to 216 ms. It also failed outright at 10,000, and it would share
   the box with Caddy and coturn. The second core is inexpensive, and it is what keeps tail
   latency in tens of milliseconds.
2. **Give the `cadre-relay` container a 1 GiB memory limit with `GOMEMLIMIT=768MiB`** (#748's
   "resource limits").
   - At a sustainable load, 10,000 quiet sockets peaked at 648 MiB, which is inside it.
   - Overloaded, a 2-core relay passed 1 GiB at 8,010 sockets, because backlogs sit in memory.
   - The worst case is unbounded in practice: `sockets × 64 queued messages × up to 1 MiB`. The limit
     is meant to turn overload into one container's OOM and a restart, not the host's. It is a
     backstop, not a capacity figure.
3. **Watch inbound frames/s and sockets per node.** Scale out, or look again, well before
   **~7,500 frames/s per node** (half the ceiling seen here) or **~5,000 sockets**. The per-IP
   socket cap in #747 is what stops a single client from consuming either.
4. **Re-measure on the production box before trusting the multipliers**. Either run the workflow or
   run `cadre-loadgen` on a box of the chosen type, with `-relay-gomaxprocs` set to its vCPUs.

## Found along the way

None of these is fixed here, and each needs its own issue.

1. **Dropping a peer is silent.** `Conn.abort` has two callers: the queue-full branch of
   `Conn.send`, and a failed or timed-out write. Neither counts nor logs anything. That is the only
   way to tell a relay shedding slow peers from a broken one. It is also why the earlier-build
   failures could not be explained. Add a counter, a sampled log line and a health field.
2. **Presence is whole-room and sent on every membership change.** Each join or departure sends a
   `presence` listing every viewer to the room and to its uplink. That is O(V²) messages to fill a
   room of V, and the same again to empty it. Coalescing it to at most one per room per interval
   would make it roughly constant.
3. **The relay re-encodes ciphertext it cannot read.** Parsing and re-serialising the `frame`
   envelope dominates CPU for bulk traffic, at up to ~0.9 ms per 64 KiB frame. Validating the
   routing members and splicing the relay-stamped fields into the original bytes would bring the
   per-byte cost close to a copy.
4. **One syscall per message per recipient.** On this host that is where most of the relay's threads
   were found under load (see [the failure point](#the-failure-point) for what that sample can and
   cannot show). Coalescing a peer's queued messages into one write might matter more than any CPU
   optimisation. A Linux run with a profile is needed to know.
5. **The fixture store is O(n) per share lookup** (`sharesForUser`, `listShares`). This is
   test-only: Postgres answers from an index, and no production path touches it. It is visible in
   large harness runs, at handshake and in the 30 s visibility sweep.

## What is still missing

- **The production box type.** All of this is one Apple-silicon Mac on loopback. Linux, x86, a real
  NIC, TLS through Caddy and cloud vCPUs will all change the numbers, and the syscall-bound ceiling
  above is exactly the kind of figure that moves. The workflow runs on the self-hosted Linux build
  fleet. That is closer, but the fleet is shared with other CI jobs.
- **Postgres.** A fixture store answers the handshake and `session.join` from memory; in
  production each takes several reads.
  - So the connect-phase figures are a lower bound, and a reconnect storm against Postgres is
    unmeasured.
  - Steady-state fan-out never touches the store, so the delivery figures carry over.
- **Redis and multiple nodes.** Nothing here drives cross-node fan-out (`cluster.go`), or the
  presence and keepalive traffic behind the old "~1,000 Redis ops/s at 10k sockets" figure. There
  was no Redis on this host. A single-node figure is still the per-node ceiling a cluster is sized
  from.
- **The cause of the 10,000–15,000 frames/s ceiling** (see [the failure point](#the-failure-point)),
  and of the earlier-build failures in 100-viewer rooms. Both need follow-up 1's instrumentation, a
  Linux run with a profile, or both.
- **Real traffic shape.** The size mix and the rates are assumptions. The first alpha cohort's
  aggregate metrics (#756) should replace them.
