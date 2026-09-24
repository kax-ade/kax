package server

import (
	"context"
	"sync"
	"time"
)

// The /health posture is copied from packages/relay/src/health.ts, deliberately and in full.
// Its reasoning is not restated here at length -- read that file -- but the four rules it
// arrives at are load-bearing and each is implemented below:
//
//  1. **Liveness, not readiness.** 200 whenever this process can still serve HTTP; the state
//     of Postgres goes in the *body*, never in the status code. A 503 while a dependency is
//     unreachable hands a supervisor the authority to restart the service for a fault a
//     restart cannot fix -- and `database/sql` reconnects on its own, so a Postgres failover
//     is a blip this process rides out. Recycling it instead would turn a dependency blip
//     into an outage.
//  2. **A three-valued allowlist, and nothing else.** `up` / `down` / `disabled`. No version,
//     no hostname, no latency, no error text. The route is unauthenticated (a container
//     healthcheck cannot hold a token), and a driver error quotes the connection string it
//     failed to dial -- which is how a database password gets published to anyone who can
//     reach the port. `disabled` means this deployment does not run the dependency, *not*
//     that it is down.
//  3. **A bounded probe.** A hung dependency must not hang the answer past the container
//     healthcheck's own timeout, which would read as "this process is dead" and produce
//     exactly the restart rule 1 exists to avoid.
//  4. **A brief cache with single-flight.** The route is unauthenticated and unrated, so
//     without this any anonymous caller turns one HTTP request into one database round trip.
//     Reusing one result caps the endpoint at one probe per second however hard it is
//     hammered, and incidentally flattens the response-time signal that would otherwise leak
//     dependency latency to an anonymous caller.

// Probe is one dependency check: the cheapest round trip that proves the connection works.
// Returns nil when the dependency answered.
type Probe func(context.Context) error

// DefaultProbeTimeout matches the relay's DEFAULT_PROBE_TIMEOUT_MS. Far above a healthy
// `SELECT 1`, far below any sane healthcheck timeout.
const DefaultProbeTimeout = time.Second

// DefaultHealthCacheTTL matches the relay's DEFAULT_CACHE_TTL_MS. A second is well under any
// healthcheck interval, so a real probe never reads a cached answer: freshness costs nothing.
const DefaultHealthCacheTTL = time.Second

// OrgBusHealth is the org-event carrier's own view of itself, as `/health` needs it.
//
// Two booleans rather than the publisher's counters, because a cumulative count cannot answer the
// only question a monitor has: can this process's authorization decisions reach the relay *now*.
// `relay.OrgPublisherStatus` carries both and the binary maps one to the other.
type OrgBusHealth struct {
	// Configured is false when no carrier is wired at all -- the development deployment with no
	// Redis.
	Configured bool
	// Failing is true when the most recent attempt to hand a decision to the carrier did not land,
	// whether it failed outright or was dropped against a full queue.
	Failing bool
}

// HealthProbes configures the reporter. A nil Postgres probe reports `disabled`, which is what
// a deployment running without a database would say -- not `down`.
type HealthProbes struct {
	Postgres Probe

	// OrgBus reports the cross-process carrier for `share`, `share.revoked` and `org` (see
	// OrgEventSink). Nil omits the `orgbus` key entirely, which is what a test that only cares
	// about JWKS gets; cmd/cadre-api always wires it, so on a real deployment the key is always
	// present.
	//
	// **`disabled` degrades the report**, which is deliberately not how `disabled` reads for
	// Postgres. A deployment with no database is a deployment that mounts no database-backed
	// routes, and says so by 404ing them. A deployment with no carrier still mounts and answers
	// every org route -- and silently drops the decisions they make, so a daemon keeps a revoked
	// role until it reconnects. There is no configuration in which that is the intended behaviour,
	// so it is reported as what it is.
	OrgBus func() OrgBusHealth

	// OrgBusReachable is the carrier's own round trip -- a Redis PING. Nil skips it.
	//
	// It exists because OrgBus alone cannot see an outage on an **idle** deployment, which an
	// independent review found: `Failing` is set by a publish that did not land, so a service that
	// has published nothing since Redis died reports `up` indefinitely, and the first membership
	// change in that window is dropped by a process whose health said it was fine. The probe is
	// bounded and shares the reporter's cache, so it costs at most one PING per cache interval
	// however hard the route is hammered.
	//
	// Reported through the same `orgbus` key rather than a `redis` one of its own: what an operator
	// needs to know is whether decisions can cross, and splitting reachability from delivery into
	// two keys would let a body say `redis: up, orgbus: up` while meaning neither on its own.
	OrgBusReachable Probe

	// ProbeTimeout bounds each probe. Zero takes DefaultProbeTimeout.
	ProbeTimeout time.Duration
	// CacheTTL is how long one set of results is reused. Zero takes DefaultHealthCacheTTL.
	CacheTTL time.Duration

	// now is a test seam for the cache clock. Nil uses time.Now.
	now func() time.Time
}

// healthReporter caches one report briefly and collapses concurrent callers onto one probe.
type healthReporter struct {
	probes HealthProbes

	mu       sync.Mutex
	cachedAt time.Time
	cached   *HealthReport
	// inFlight is non-nil while a probe run is underway. Concurrent callers wait on it rather
	// than starting their own, which is the single-flight guard.
	inFlight chan struct{}
}

func newHealthReporter(probes HealthProbes) *healthReporter {
	if probes.ProbeTimeout <= 0 {
		probes.ProbeTimeout = DefaultProbeTimeout
	}
	if probes.CacheTTL <= 0 {
		probes.CacheTTL = DefaultHealthCacheTTL
	}
	if probes.now == nil {
		probes.now = time.Now
	}
	return &healthReporter{probes: probes}
}

// Report returns the current health, from cache when it is fresh.
func (r *healthReporter) Report(ctx context.Context) HealthReport {
	for {
		r.mu.Lock()
		if r.cached != nil && r.probes.now().Sub(r.cachedAt) < r.probes.CacheTTL {
			report := *r.cached
			r.mu.Unlock()
			return report
		}
		if wait := r.inFlight; wait != nil {
			// Someone else is probing. Wait for them and then re-read the cache, rather than
			// issuing a second round trip against a dependency that may already be struggling.
			r.mu.Unlock()
			select {
			case <-wait:
				continue
			case <-ctx.Done():
				// The caller gave up. Report what is known rather than blocking: a health
				// route that hangs is the failure mode this whole file is written around.
				return r.lastKnown()
			}
		}
		done := make(chan struct{})
		r.inFlight = done
		r.mu.Unlock()

		report := r.runProbes(ctx)

		r.mu.Lock()
		// Recorded on completion, not on entry: a probe that took the full timeout should buy
		// a full TTL of quiet afterwards rather than being re-run immediately.
		r.cached, r.cachedAt = &report, r.probes.now()
		r.inFlight = nil
		r.mu.Unlock()
		close(done)
		return report
	}
}

// lastKnown returns the cached report however stale, or an all-`down` report if nothing has
// been probed yet. Used only when a caller's context expires while waiting.
func (r *healthReporter) lastKnown() HealthReport {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.cached != nil {
		return *r.cached
	}
	// No fresh PING here: this runs under r.mu, only when a caller's deadline has already passed,
	// and the fallback is an all-down report anyway. Found by an independent review.
	return r.buildReport(StatusDown, r.orgBusGiven(""))
}

// runProbes runs every configured probe under its own timeout.
//
// The probe's context is derived from context.Background, not from the request: a caller that
// disconnects mid-probe should not cancel a round trip whose result is about to be cached for
// every other caller. The timeout is what bounds it.
func (r *healthReporter) runProbes(_ context.Context) HealthReport {
	reachable := r.redisReachable()
	report := r.buildReport(r.probe(r.probes.Postgres), r.orgBusGiven(reachable))
	report.redis = reachable
	return report
}

// redisReachable is the carrier's PING alone, or "" when there is no carrier to ping. Kept apart
// from orgBus because readiness must not inherit orgBus's sticky half: `Failing` clears only when a
// later publish lands, so one lost publish during a Redis blip would otherwise hold /ready at 503
// on an idle deployment for as long as nobody changes an org -- paging for a cause that is gone.
func (r *healthReporter) redisReachable() DependencyStatus {
	if r.probes.OrgBus == nil || r.probes.OrgBusReachable == nil || !r.probes.OrgBus().Configured {
		return ""
	}
	return r.probe(r.probes.OrgBusReachable)
}

// orgBus reduces the carrier's state to one of the three dependency words, or to "" when nothing
// reports it -- which omits the key.
//
// No staleness clock, unlike the relay's `outbox` and `visibility`: there is nothing periodic to be
// late for, since an idle deployment publishes no org decisions for days and that is healthy. What
// is observable is whether a carrier exists and whether the last thing handed to it landed.
func (r *healthReporter) orgBus() DependencyStatus {
	return r.orgBusGiven(r.redisReachable())
}

// orgBusGiven is orgBus with the PING's answer supplied, so one report probes Redis once.
func (r *healthReporter) orgBusGiven(reachable DependencyStatus) DependencyStatus {
	if r.probes.OrgBus == nil {
		return ""
	}
	health := r.probes.OrgBus()
	switch {
	case !health.Configured:
		return StatusDisabled
	case health.Failing:
		return StatusDown
	case reachable != "" && reachable != StatusUp:
		// Configured, nothing has failed to publish because nothing has been published, and the
		// carrier is unreachable. Without this the answer would be `up`. See OrgBusReachable.
		return StatusDown
	default:
		return StatusUp
	}
}

func (r *healthReporter) buildReport(postgres, orgBus DependencyStatus) HealthReport {
	checks := map[string]DependencyStatus{"postgres": postgres}
	status := "ok"
	if postgres == StatusDown {
		status = "degraded"
	}
	if orgBus != "" {
		checks["orgbus"] = orgBus
		// `disabled` degrades here where it would not for Postgres. See HealthProbes.OrgBus.
		if orgBus != StatusUp {
			status = "degraded"
		}
	}
	return HealthReport{Status: status, Checks: checks}
}

// probe runs one check, bounded, and reduces it to one of three words.
func (r *healthReporter) probe(check Probe) DependencyStatus {
	if check == nil {
		return StatusDisabled
	}
	ctx, cancel := context.WithTimeout(context.Background(), r.probes.ProbeTimeout)
	defer cancel()

	// Buffered, so a probe that finishes *after* losing the race still sends and returns
	// instead of blocking forever on an unread channel.
	//
	// Precisely what that does and does not bound, since the distinction was raised in review:
	// a probe that eventually returns cannot leak its goroutine. A probe that *never* returns
	// and ignores its context still leaks one, and another is started once the cache expires.
	// Nothing here can preempt a goroutine, so that is unavoidable at this layer; it is
	// tolerable because the only probe wired in production is DB.Ping, whose QueryRowContext
	// honours cancellation.
	result := make(chan error, 1)
	go func() { result <- check(ctx) }()

	select {
	case err := <-result:
		if err != nil {
			// Deliberately swallowed. The reason belongs in the operator's own logs, never in
			// this body: a driver error quotes the DSN. See the file header, rule 2.
			return StatusDown
		}
		return StatusUp
	case <-ctx.Done():
		return StatusDown
	}
}
