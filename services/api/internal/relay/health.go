package relay

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"time"
)

// `GET /health`, with the posture of `packages/relay/src/health.ts` rather than a fresh opinion.
//
// # Liveness, not readiness
//
// This route answers **200 whenever the process can still serve HTTP**, and puts the state of its
// dependencies in the body rather than in the status code. That choice is the whole design, so it
// is worth writing down why the obvious alternative is worse.
//
// Readiness semantics -- 503 while a dependency is unreachable -- hands a supervisor the authority
// to kill the relay for a fault the relay did not cause and a restart cannot fix. `database/sql`
// reconnects on its own, so a Postgres failover is a blip this process rides out; recycling it
// instead drops every live uplink, every attached viewer and every WebRTC signalling exchange in
// flight, turning a dependency blip into a full session outage. Plain Compose does not restart on
// health, but Swarm, Kubernetes and Nomad all would.
//
// A route that always returns 200 with no detail is the other failure: it proves only that a socket
// accepted a connection, which is what the port check already told you.
//
// So: the status code answers "should this process be restarted?" (no, unless it cannot reply at
// all), and the body answers "is it serving correctly right now?".
//
// # What the body may contain
//
// The route is unauthenticated -- a container healthcheck cannot hold a token -- so the body is an
// allowlist of fixed tokens and nothing else. **No versions, no hostnames, no latencies, no error
// text.** A driver error quotes the connection string it failed to dial, which is how a
// `DATABASE_URL` password ends up published to anyone who can reach the port; internal/db has a
// whole redaction layer for exactly that, and the safest way not to depend on it here is not to put
// an error in the body at all.
//
// # The keys are the TypeScript relay's keys
//
// `postgres`, `redis` and `outbox`, with the same three-valued vocabularies, so a monitor written
// against one relay reads the other. In particular:
//
//   - `redis` is `disabled` on a single-node relay -- a true statement about that deployment rather
//     than a placeholder, since with no cluster configured there is no Redis to be down. On a
//     multi-node relay it is the PING, and `down` degrades the report: this node still serves its
//     own clients, and what it has stopped doing is reaching the other nodes' clients, which is
//     otherwise invisible from every angle. See cluster.go.
//   - `outbox` is **omitted entirely** when no revocation watcher is running, which is the one key
//     `health.ts` treats that way, and for the same reason: `postgres` and `redis` are
//     always-present facts, while the consumer ships dormant.
//
// # What this adds over the TypeScript route
//
// The Go relay has a RevocationStatus that nothing has ever served. A stalled revocation stream is
// currently a log line and nothing else -- and a stalled stream looks exactly like an idle one from
// every other angle, because both produce no events. Surfacing it as `outbox` is what lets a
// monitor page on "revocations are not reaching live sockets" instead of an operator noticing.
//
// Authorization deliberately does **not** fail closed on `stale`: the floors already learned stay
// in force, so nothing is being accepted that was not accepted a moment ago, and failing closed
// would turn a Postgres blip into a total authorization outage.

// DependencyStatus is the three-valued allowlist. `disabled` means this deployment does not run the
// dependency at all -- not that it is down.
type DependencyStatus string

const (
	DependencyUp       DependencyStatus = "up"
	DependencyDown     DependencyStatus = "down"
	DependencyDisabled DependencyStatus = "disabled"
)

// OutboxHealth is the revocation watcher's own view of itself.
//
//   - `ok` -- a poll has completed inside the staleness budget.
//   - `stale` -- it has not. Revocations committed by `cadre-api` are not reaching this relay.
//
// `overtaken` exists in the TypeScript vocabulary and is never produced here: it reports a cursor
// write coming back higher than it was written, and this relay's watcher reads the outbox without
// writing a shared cursor, so the condition has no detector. Absent rather than hard-coded to
// something else, because a token this implementation cannot produce should not appear in its
// allowlist.
type OutboxHealth string

const (
	OutboxOK    OutboxHealth = "ok"
	OutboxStale OutboxHealth = "stale"
)

// VisibilityHealth is the visibility watcher's own view of itself, and it is a key the TypeScript
// relay does not have.
//
// Added anyway, on the same grounds `outbox` was: the watcher fails **open**, so a sweep that
// cannot read the lattice leaves every socket in the rooms it already holds -- including rooms a
// membership change has revoked. Nothing else can see that. Every client keeps receiving registry
// events, every token check still passes, and the only other trace is a log line. A monitor has to
// be able to page on "registry visibility is no longer being enforced on live sockets", which is
// what `stale` says.
//
//   - `ok` -- a sweep re-derived every connected user inside the staleness budget.
//   - `stale` -- it did not, so at least one user's rooms are older than the budget allows.
type VisibilityHealth string

const (
	VisibilityOK    VisibilityHealth = "ok"
	VisibilityStale VisibilityHealth = "stale"
)

// DefaultProbeTimeout bounds one dependency probe.
//
// A hung dependency must not hang the answer: an unbounded probe would stall the reply past the
// container healthcheck's timeout, which reads as "this process is dead" and produces exactly the
// restart this route exists to avoid. One second is far above a healthy `SELECT 1` and far below
// any sane healthcheck timeout.
const DefaultProbeTimeout = time.Second

// DefaultHealthCacheTTL is how long one set of probe results is reused.
//
// The route is unauthenticated and is not rate limited, so without this any anonymous caller could
// turn one HTTP request into one database round trip -- and, worse, into one queued round trip per
// request while the dependency is *down*, since a timeout stops this code waiting but cannot cancel
// work already handed to a driver. Reusing one result for a second caps the endpoint at one probe
// per dependency per second however hard it is hammered, and incidentally flattens the
// response-time signal that would otherwise leak dependency latency to an anonymous caller.
const DefaultHealthCacheTTL = time.Second

// DefaultOutboxStaleAfter is how long without a successful poll counts as stale.
//
// Comfortably more than the watcher's poll interval, so an ordinary tick that lands a moment late
// does not flap the status, and short enough that a stopped consumer is visible within a minute.
const DefaultOutboxStaleAfter = 30 * time.Second

// DefaultVisibilitySweepStaleAfter is how long without a fully successful sweep counts as stale
// when nothing says otherwise.
//
// Three times DefaultVisibilityInterval, rather than the tighter multiple `outbox` gets, because a
// sweep is not a fixed-cost poll: it grows with the number of connected users, so one that lands
// late under load is ordinary and must not flap the status. Three intervals is still inside two
// minutes, which is the scale at which "visibility is not being enforced" needs an operator.
//
// A deployment that moves the interval must move this with it -- see VisibilitySweepBudget. This
// constant is the value for a deployment that moved neither.
const DefaultVisibilitySweepStaleAfter = VisibilitySweepBudgetFactor * DefaultVisibilityInterval

// DefaultShareSweepStaleAfter is the same multiple of the share sweep's own interval, for the
// reason archiveGCHealth gives: a budget that is a constant rather than a multiple of the interval
// reports `stale` forever for a slow sweep and misses many passes of a fast one.
const DefaultShareSweepStaleAfter = VisibilitySweepBudgetFactor * DefaultShareInterval

// VisibilitySweepBudgetFactor is how many intervals a sweep may miss before `/health` says so.
const VisibilitySweepBudgetFactor = 3

// VisibilitySweepBudget is the staleness budget for a given sweep interval.
//
// Exported because the only place that knows the configured interval is the binary, and a health
// route judging a 2-minute sweep against a 90-second budget would report `stale` forever while a
// 5-second one could miss eighteen sweeps and look fine. One function, so the two cannot drift.
func VisibilitySweepBudget(interval time.Duration) time.Duration {
	if interval <= 0 {
		return DefaultVisibilitySweepStaleAfter
	}
	return VisibilitySweepBudgetFactor * interval
}

// HealthReport is the body. `status` is `ok` when every configured dependency answered.
type HealthReport struct {
	Status string       `json:"status"`
	Checks HealthChecks `json:"checks"`
}

// unmeasured is returned when a caller abandons the first in-flight probe before any cached
// result exists. Postgres is required for readiness, while Redis may be disabled in single-node
// deployments.
var unmeasured = HealthReport{
	Status: "degraded",
	Checks: HealthChecks{Postgres: DependencyDown, Redis: DependencyDisabled},
}

type HealthChecks struct {
	Postgres DependencyStatus `json:"postgres"`
	Redis    DependencyStatus `json:"redis"`
	// Outbox is present only when a revocation watcher is running.
	Outbox OutboxHealth `json:"outbox,omitempty"`
	// Visibility is present only when a visibility watcher is running.
	Visibility VisibilityHealth `json:"visibility,omitempty"`
	// OrgBus is present only when the carrier is wired into the reporter -- see HealthConfig.OrgBus.
	OrgBus DependencyStatus `json:"orgbus,omitempty"`
	// ArchiveGC is present only when the sweeper is wired in -- see HealthConfig.ArchiveGC.
	ArchiveGC DependencyStatus `json:"archivegc,omitempty"`
	// ArchiveStorage is present when the relay has an archive store and reports object-store
	// reachability (`up` | `down` | `disabled`, #169 §D Q6).
	ArchiveStorage DependencyStatus `json:"archivestorage,omitempty"`
	// ArchiveWarnings surfaces archive configuration contradictions (#169 §D Q6), such as
	// workspaces with `archiveEnabled=true` when no S3 bucket is configured or
	// `archiveRetentionDays > 0` while archive GC is disabled.
	ArchiveWarnings []string `json:"archiveWarnings,omitempty"`
	// Shares is present only when a share watcher is running -- see HealthConfig.Shares.
	//
	// It reports the *daemon* half of the org plane, where `visibility` reports the socket half.
	// The two are separate keys because they fail separately and one cannot be inferred from the
	// other: the visibility sweep re-derives a user's rooms from Postgres, and the share sweep
	// re-derives a machine's roster and announces the difference to its uplink. A relay whose
	// share sweep has stopped still routes frames correctly and still evicts removed members from
	// rooms, while every connected daemon quietly keeps whatever role it was last told.
	Shares VisibilityHealth `json:"shares,omitempty"`
}

// HealthConfig is what the reporter probes.
type HealthConfig struct {
	// Postgres is the cheapest round trip that proves the connection works. Nil means this
	// deployment has no database -- a fixture relay -- and is reported `disabled`, not `down`.
	Postgres func(ctx context.Context) error
	// Redis is a PING. Nil means this deployment is single-node and runs no Redis, which is
	// reported `disabled` -- the same true statement it has always been, now with the other two
	// answers reachable.
	//
	// `down` here is degraded rather than fatal, and the body says so alongside `postgres`: with
	// Redis unreachable this node still serves its own clients completely, and what it loses is
	// cross-node fan-out and other nodes' presence. That is precisely the condition an operator
	// cannot otherwise see -- every socket is fine, every token check passes, and clients on the
	// other node simply stop hearing about anything.
	Redis func(ctx context.Context) error
	// Revocation reports the watcher's status. Nil when no watcher runs, and then the `outbox` key
	// is omitted from the body entirely.
	Revocation func() (RevocationStatus, bool)
	// Shares reports the share watcher's status, on the same terms as Visibility: nil, or a false
	// second return, omits the key. Wired from ShareWatcher.Status.
	Shares func() (ShareStatus, bool)

	// Visibility reports the visibility watcher's status, on the same terms: nil, or a false
	// second return, omits the `visibility` key entirely.
	Visibility func() (VisibilityStatus, bool)
	// OrgBus reports the org-event carrier. Nil, or a false second return, omits the `orgbus` key
	// entirely -- which is what a fixture relay in a test gets. `cmd/cadre-relay` always wires it,
	// so on a real deployment the key is always present and always says something.
	//
	// **`disabled` degrades the report here, where `redis: disabled` does not**, and the asymmetry
	// is the point rather than an inconsistency. A single-node relay genuinely does not need Redis
	// for fan-out, so `redis: disabled` is a true statement about a supported deployment. There is
	// no supported deployment in which org decisions do not cross: `cadre-api` always serves the
	// routes that raise them, so a relay with no carrier is one where removing a workspace member
	// leaves the daemon serving them at the old role until it reconnects -- the pre-#103 behaviour,
	// and invisible from every other angle, since every socket, every token check and every route
	// still looks perfect.
	OrgBus func() (OrgBusStatus, bool)
	// ArchiveGC reports §6's garbage collector. Nil, or a false second return, omits the
	// `archivegc` key entirely -- which is what a fixture relay in a test gets.
	// `cmd/cadre-relay` always wires it on a deployment that has an archive store, so the key is
	// always present there and always says something.
	//
	// **`disabled` degrades the report here, as it does for `orgbus` and unlike `redis`**, and the
	// asymmetry is again the point. A single-node relay genuinely needs no Redis. There is no
	// deployment in which archives are meant to be kept forever *by accident*: a workspace that set
	// `archiveRetentionDays = 30` has made a promise, and a relay that is not sweeping is a relay
	// breaking it silently -- there is no route to call, no error to log and no counter that moves,
	// which is exactly the shape of failure this key exists for.
	//
	// The trade that comes with that: a deployment running both relays side by side, where the
	// TypeScript one is still sweeping, reports `degraded` throughout the cutover. That is
	// intentional pressure rather than an oversight -- the sweep ships off precisely so somebody
	// has to turn it on, and a health report that stayed green would leave "somebody forgot"
	// indistinguishable from "everything is fine" forever after.
	ArchiveGC func() (ArchiveGCStatus, bool)
	// ArchiveStorage probes the archive object store and reports any configuration warnings
	// (#169 §D Q6). Nil omits `archivestorage` and `archiveWarnings` (e.g. fixture relays).
	ArchiveStorage func(ctx context.Context) (DependencyStatus, []string)
	// Now is the clock, injectable so the staleness rule can be tested without sleeping.
	Now func() time.Time

	ProbeTimeout     time.Duration
	CacheTTL         time.Duration
	OutboxStaleAfter time.Duration
	// VisibilitySweepStaleAfter defaults to DefaultVisibilitySweepStaleAfter.
	VisibilitySweepStaleAfter time.Duration

	// ShareSweepStaleAfter defaults to DefaultShareSweepStaleAfter.
	ShareSweepStaleAfter time.Duration
}

// HealthReporter produces the body, behind a short TTL and a single-flight guard so concurrent
// requests share one round trip rather than each opening their own.
type HealthReporter struct {
	config HealthConfig

	mu       sync.Mutex
	cachedAt time.Time
	cached   HealthReport
	// inFlight is non-nil while a probe is running; a second caller waits on it rather than
	// starting another.
	inFlight chan struct{}
}

func NewHealthReporter(config HealthConfig) *HealthReporter {
	if config.Now == nil {
		config.Now = time.Now
	}
	if config.ProbeTimeout <= 0 {
		config.ProbeTimeout = DefaultProbeTimeout
	}
	if config.CacheTTL <= 0 {
		config.CacheTTL = DefaultHealthCacheTTL
	}
	if config.OutboxStaleAfter <= 0 {
		config.OutboxStaleAfter = DefaultOutboxStaleAfter
	}
	if config.ShareSweepStaleAfter <= 0 {
		config.ShareSweepStaleAfter = DefaultShareSweepStaleAfter
	}
	if config.VisibilitySweepStaleAfter <= 0 {
		config.VisibilitySweepStaleAfter = DefaultVisibilitySweepStaleAfter
	}
	return &HealthReporter{config: config}
}

// Report is the current health, from cache when it is fresh enough.
func (h *HealthReporter) Report(ctx context.Context) HealthReport {
	for {
		h.mu.Lock()
		if !h.cachedAt.IsZero() && h.config.Now().Sub(h.cachedAt) < h.config.CacheTTL {
			report := h.cached
			h.mu.Unlock()
			return report
		}
		if h.inFlight != nil {
			waiting := h.inFlight
			h.mu.Unlock()
			select {
			case <-waiting:
				// Loop, and take the freshly cached answer.
			case <-ctx.Done():
				// The caller gave up. Do not start a second probe on the way out.
				h.mu.Lock()
				report := h.cached
				if h.cachedAt.IsZero() {
					report = unmeasured
				}
				h.mu.Unlock()
				return report
			}
			continue
		}
		done := make(chan struct{})
		h.inFlight = done
		h.mu.Unlock()

		report := h.check(ctx)

		h.mu.Lock()
		// Recorded on completion, not on entry: a probe that took the full timeout should buy a
		// full TTL of quiet afterwards rather than be immediately re-run.
		h.cached = report
		h.cachedAt = h.config.Now()
		h.inFlight = nil
		h.mu.Unlock()
		close(done)
		return report
	}
}

func (h *HealthReporter) check(ctx context.Context) HealthReport {
	checks := HealthChecks{
		Postgres: h.probePostgres(ctx),
		// `disabled` for a single-node relay, which is the deployment shape that needs no Redis at
		// all. See HealthConfig.Redis.
		Redis: h.probe(ctx, h.config.Redis),
	}
	degraded := checks.Postgres == DependencyDown || checks.Redis == DependencyDown

	if h.config.Revocation != nil {
		if status, running := h.config.Revocation(); running {
			checks.Outbox = h.outboxHealth(status)
			degraded = degraded || checks.Outbox != OutboxOK
		}
	}

	if h.config.Visibility != nil {
		if status, running := h.config.Visibility(); running {
			checks.Visibility = h.visibilityHealth(status)
			degraded = degraded || checks.Visibility != VisibilityOK
		}
	}

	if h.config.Shares != nil {
		if status, running := h.config.Shares(); running {
			checks.Shares = h.shareHealth(status)
			degraded = degraded || checks.Shares != VisibilityOK
		}
	}

	if h.config.OrgBus != nil {
		if status, wired := h.config.OrgBus(); wired {
			// The PING is folded in rather than probed again -- it has already been taken above, and
			// `orgbus` and `redis` are two questions about one connection.
			//
			// Without it this key lies during an outage, which was measured rather than reasoned:
			// go-redis reconnects *underneath* a confirmed subscription, so SubscribeOrg never
			// returns and `Subscribed` stays true while every message published into the gap is
			// gone. Stopping Redis under a running relay produced `redis: "down", orgbus: "up"`.
			// An independent review predicted it; the measurement is what settled it.
			checks.OrgBus = orgBusHealth(status, checks.Redis)
			degraded = degraded || checks.OrgBus != DependencyUp
		}
	}

	if h.config.ArchiveGC != nil {
		if status, wired := h.config.ArchiveGC(); wired {
			checks.ArchiveGC = h.archiveGCHealth(status)
			degraded = degraded || checks.ArchiveGC != DependencyUp
		}
	}

	if h.config.ArchiveStorage != nil {
		probeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), h.config.ProbeTimeout)
		status, warnings := h.config.ArchiveStorage(probeCtx)
		cancel()
		checks.ArchiveStorage = status
		if len(warnings) > 0 {
			checks.ArchiveWarnings = warnings
			degraded = true
		}
		if status == DependencyDown {
			degraded = true
		}
	}

	report := HealthReport{Status: "ok", Checks: checks}
	if degraded {
		report.Status = "degraded"
	}
	return report
}

func (h *HealthReporter) probePostgres(ctx context.Context) DependencyStatus {
	return h.probe(ctx, h.config.Postgres)
}

// probe runs one dependency check under the probe timeout. A nil check is `disabled`.
func (h *HealthReporter) probe(ctx context.Context, check func(ctx context.Context) error) DependencyStatus {
	if check == nil {
		return DependencyDisabled
	}
	// context.WithoutCancel so a caller that hangs up mid-probe does not make the *cached* answer
	// depend on one client's patience: the result is shared by every subsequent request for a TTL,
	// and a probe cancelled by an impatient monitor would publish `down` for a healthy database.
	probeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), h.config.ProbeTimeout)
	defer cancel()
	if err := check(probeCtx); err != nil {
		// Deliberately swallowed. The reason is a diagnostic for the operator's own logs and never
		// for this body -- see the file header.
		return DependencyDown
	}
	return DependencyUp
}

// outboxHealth turns the watcher's diagnostics into one of two words.
//
// Three conditions are stale and each is a different failure: never primed (the watcher has never
// read the stream), a poll that failed and has not since succeeded, and a last success older than
// the budget. The third is the one nothing else can see, because Read withholds every event at or
// above the commit watermark -- so a stalled stream and an idle one both return no rows.
func (h *HealthReporter) outboxHealth(status RevocationStatus) OutboxHealth {
	if !status.Primed || status.LastError != nil {
		return OutboxStale
	}
	if status.LastPollAt.IsZero() {
		// Primed but never polled. Priming reads the head of the stream, so this is the window
		// between boot and the first tick -- inside the budget, that is healthy.
		return OutboxOK
	}
	if h.config.Now().Sub(status.LastPollAt) > h.config.OutboxStaleAfter {
		return OutboxStale
	}
	return OutboxOK
}

// visibilityHealth turns the sweep's diagnostics into one of two words.
//
// The baseline is the watcher's start, not the zero instant: a relay reports `ok` for the first
// interval of its life, because there has been nothing to sweep and no exposure to enforce. After
// that, the budget is measured from the last sweep in which *every* connected user was
// re-derived -- a partially failed sweep does not advance it, since the users it could not read are
// exactly the ones whose rooms may now be wrong.
func (h *HealthReporter) visibilityHealth(status VisibilityStatus) VisibilityHealth {
	since := status.LastSweepAt
	if since.IsZero() {
		since = status.StartedAt
	}
	if since.IsZero() || h.config.Now().Sub(since) > h.config.VisibilitySweepStaleAfter {
		return VisibilityStale
	}
	return VisibilityOK
}

// shareHealth turns the share sweep's diagnostics into the same two words visibilityHealth uses.
//
// Deliberately the same rule and the same type, because it answers the same question about the
// other half of the plane: has a *complete* pass happened recently enough. `record` advances
// `LastSweepAt` only when every machine was re-derived, so a partial sweep leaves this stale --
// which is right, since the machines it could not read are exactly the ones whose daemons may now
// hold a role that was taken away.
//
// Stale here is more serious than stale visibility, and that is worth knowing when reading the
// two side by side. A stale visibility sweep means a user may still be in a room; the next
// message on the bus corrects it, and every HTTP request is authorized fresh regardless. A stale
// share sweep means a daemon may still be *enforcing* a revoked role against the filesystem, and
// this sweep is the only thing that corrects a bus message that was dropped.
func (h *HealthReporter) shareHealth(status ShareStatus) VisibilityHealth {
	since := status.LastSweepAt
	if since.IsZero() {
		since = status.StartedAt
	}
	if since.IsZero() || h.config.Now().Sub(since) > h.config.ShareSweepStaleAfter {
		return VisibilityStale
	}
	return VisibilityOK
}

// archiveGCHealth turns the sweeper's state into one of the three dependency words.
//
//   - `disabled` -- this relay is not sweeping. Retention is unenforced and unconfirmed chunk slots
//     accumulate. Degrading; see HealthConfig.ArchiveGC.
//   - `down` -- it is sweeping and the last pass did not complete, or no pass has completed inside
//     the staleness budget. Both mean the same thing to an operator: reclamation has stopped, and
//     the only other trace is a log line.
//   - `up` -- a pass completed with nothing failed inside the budget.
//
// The budget is derived from the *configured* interval (ArchiveGCBudget), not from a constant, for
// the reason VisibilitySweepBudget exists: an hourly sweep judged against a fixed 90 seconds would
// report down forever, and a one-minute sweep judged against three hours could miss 180 passes and
// look healthy.
//
// The baseline before the first sweep is the sweeper's start, not the zero instant, so a relay does
// not report `down` for the first interval of its life -- the same rule visibilityHealth follows,
// and the reason both take a StartedAt.
func (h *HealthReporter) archiveGCHealth(status ArchiveGCStatus) DependencyStatus {
	if !status.Enabled {
		return DependencyDisabled
	}
	if status.LastError != nil {
		return DependencyDown
	}
	since := status.LastSweepAt
	if since.IsZero() {
		since = status.StartedAt
	}
	if since.IsZero() || h.config.Now().Sub(since) > ArchiveGCBudget(status.Interval) {
		return DependencyDown
	}
	return DependencyUp
}

// orgBusHealth turns the carrier's state into one of the three dependency words.
//
// No staleness clock, unlike `outbox` and `visibility`, because there is nothing periodic to be late
// for: an idle deployment publishes no org decisions for days and that is healthy. What is
// observable is whether a carrier is configured and whether the subscriber is currently running,
// which is exactly the difference between "the api's decisions can reach this node" and "they
// cannot".
func orgBusHealth(status OrgBusStatus, redis DependencyStatus) DependencyStatus {
	switch {
	case !status.Configured:
		return DependencyDisabled
	case !status.Subscribed:
		return DependencyDown
	case redis == DependencyDown:
		// The subscription has not ended -- go-redis is reconnecting under it -- but nothing
		// published in the meantime will arrive. See check() for the measurement.
		return DependencyDown
	default:
		return DependencyUp
	}
}

// ServeHTTP answers `GET /health`.
//
// Always 200 on a request this process can answer at all; 405 for a method other than GET or HEAD,
// which is the one thing that is not a health verdict.
func (h *HealthReporter) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	body, err := json.Marshal(h.Report(r.Context()))
	if err != nil {
		// Unreachable: the report is three strings from a closed vocabulary. A 200 with an empty
		// body would be a lie, so this is the one path that is not 200.
		http.Error(w, "", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	// No caching by anything in front of this: a proxy holding a health answer is a monitor reading
	// a state the process may have left.
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
}

// HealthPath is where the reporter is mounted.
const HealthPath = "/health"

// ReadyPath is the readiness route (#749): 503 while Postgres or Redis is down, 200 otherwise, with
// /health's body either way.
//
// `/health` stays 200 through an outage on purpose (see ServeHTTP's liveness argument), which
// leaves nothing a load balancer or an uptime monitor can act on. Readiness is that signal, for
// callers that route or page rather than restart. Only the two dependencies every connection needs
// decide it: a stale sweep or a disabled archive GC degrades /health but does not stop this relay
// admitting and forwarding, so paging on it would page for the wrong thing. There is no migration
// check because the relay applies none; cadre-api owns the schema and migrates before it listens.
const ReadyPath = "/ready"

// Ready is the readiness verdict over a report.
func Ready(report HealthReport) bool {
	return (report.Checks.Postgres == DependencyUp || report.Checks.Postgres == DependencyDisabled) &&
		(report.Checks.Redis == DependencyUp || report.Checks.Redis == DependencyDisabled)
}

// Readiness serves ReadyPath from this reporter's cache.
func (h *HealthReporter) Readiness() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		report := h.Report(r.Context())
		body, err := json.Marshal(report)
		if err != nil {
			http.Error(w, "", http.StatusInternalServerError)
			return
		}
		status := http.StatusOK
		if !Ready(report) {
			status = http.StatusServiceUnavailable
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(status)
		_, _ = w.Write(body)
	})
}
