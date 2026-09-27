// Package loadgen is the Go relay's fan-out load harness (issue #160): it enrols N machines with S
// sessions each and M viewers per session, drives machine->session frames and viewer->machine
// frames at configured sizes and rates, and reports delivery latency percentiles, throughput,
// loss, misrouting and -- when it can see the relay's process -- CPU and resident memory.
//
// # Why it exists
//
// Every fan-out figure for the relay used to be arithmetic from reading code. The TypeScript
// relay once had a harness with measured numbers; it was deleted with `packages/relay` (#112), and
// the Go relay that replaced it had no benchmark of any kind. This package is the evidence half:
// the authorization half (room intersection == canRead) stays fenced by the relay's own tests.
//
// # What it measures, and what it deliberately does not
//
//   - **The connection plane only.** A relay started by cmd/cadre-loadgen runs against a generated
//     authorization fixture (relay.FixtureStore), not Postgres. Steady-state fan-out never reads
//     the store -- a frame is routed by room membership held in memory (relay.Hub) -- so the
//     fan-out numbers are the production numbers for the same process. What differs is the
//     *connect/join storm*: in production every handshake and every `session.join` reads Postgres,
//     so the connect-phase figures here are a lower bound.
//   - **One node.** Cross-node fan-out rides Redis pub/sub (relay cluster.go); nothing here drives
//     it. A single-node figure is still the per-node ceiling a cluster is sized from.
//   - **Loopback.** The load generator and the relay share one host, so latency excludes the
//     network and the two compete for CPU. The report states the generator's own CPU beside the
//     relay's, and a sender that falls behind its schedule is reported as the *harness* saturating
//     rather than as a relay failure.
//
// # Correctness is measured alongside cost
//
// Every frame carries its session index and send time in the (relay-opaque) `nonce`, so each
// receiver can check that a frame is for the session it joined. `outsider` connections join
// nothing and must receive no frame at all. Either count being non-zero fails the run regardless
// of how fast it was: a relay that is fast because it delivers to the wrong people is not fast.
package loadgen
