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

// HealthProbes configures the reporter. A nil Postgres probe reports `disabled`, which is what
// a deployment running without a database would say -- not `down`.
type HealthProbes struct {
	Postgres Probe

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
	return r.buildReport(StatusDown)
}

// runProbes runs every configured probe under its own timeout.
//
// The probe's context is derived from context.Background, not from the request: a caller that
// disconnects mid-probe should not cancel a round trip whose result is about to be cached for
// every other caller. The timeout is what bounds it.
func (r *healthReporter) runProbes(_ context.Context) HealthReport {
	return r.buildReport(r.probe(r.probes.Postgres))
}

func (r *healthReporter) buildReport(postgres DependencyStatus) HealthReport {
	status := "ok"
	if postgres == StatusDown {
		status = "degraded"
	}
	return HealthReport{
		Status: status,
		Checks: map[string]DependencyStatus{"postgres": postgres},
	}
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
