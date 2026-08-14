package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// healthHandler builds a handler whose only interesting configuration is its probes.
func healthHandler(t *testing.T, probes HealthProbes) http.Handler {
	t.Helper()
	_, signer := testHandler(t)
	return New(Config{Signer: signer, Health: probes})
}

func healthBody(t *testing.T, handler http.Handler) (int, HealthReport, string) {
	t.Helper()
	response := get(t, handler, "/health")
	var report HealthReport
	if err := json.Unmarshal(response.Body.Bytes(), &report); err != nil {
		t.Fatalf("parse body: %v (%s)", err, response.Body.String())
	}
	return response.Code, report, response.Body.String()
}

func TestHealthReportsPostgresUpWhenTheProbeSucceeds(t *testing.T) {
	handler := healthHandler(t, HealthProbes{Postgres: func(context.Context) error { return nil }})
	code, report, _ := healthBody(t, handler)
	if code != http.StatusOK {
		t.Errorf("status %d, want 200", code)
	}
	if report.Status != "ok" {
		t.Errorf("status %q, want ok", report.Status)
	}
	if report.Checks["postgres"] != StatusUp {
		t.Errorf("checks.postgres = %q, want %q", report.Checks["postgres"], StatusUp)
	}
}

// The rule that matters most: a down dependency must not produce a non-200, or a supervisor
// gains the authority to restart this process for a fault a restart cannot fix. The relay's
// health.ts is emphatic about this and so is this test.
func TestHealthStays200WhenPostgresIsDown(t *testing.T) {
	handler := healthHandler(t, HealthProbes{
		Postgres: func(context.Context) error { return errors.New("connection refused") },
	})
	code, report, _ := healthBody(t, handler)
	if code != http.StatusOK {
		t.Fatalf("status %d, want 200 even with Postgres down: a 503 lets a supervisor kill "+
			"the process over a dependency blip, dropping every live session with it", code)
	}
	if report.Status != "degraded" {
		t.Errorf("status %q, want degraded so a monitor can still page on it", report.Status)
	}
	if report.Checks["postgres"] != StatusDown {
		t.Errorf("checks.postgres = %q, want %q", report.Checks["postgres"], StatusDown)
	}
}

// The other half of rule 2: whatever the driver said must not reach the body. A pgx error
// quotes the DSN it failed to dial, password included, and this route has no auth in front of
// it.
func TestHealthNeverLeaksTheProbeError(t *testing.T) {
	const password = "sup3rs3cr3t-pgpassword"
	handler := healthHandler(t, HealthProbes{
		Postgres: func(context.Context) error {
			return errors.New(`failed to connect to postgres://cadre:` + password +
				`@db.internal:5432/cadre: connection refused`)
		},
	})
	_, _, body := healthBody(t, handler)
	for _, forbidden := range []string{password, "db.internal", "postgres://", "connection refused", "5432"} {
		if strings.Contains(body, forbidden) {
			t.Errorf("the health body contains %q, which came from a driver error:\n%s", forbidden, body)
		}
	}
	// And the body is still only the two allowlisted keys with three-valued statuses.
	var parsed map[string]any
	if err := json.Unmarshal([]byte(body), &parsed); err != nil {
		t.Fatalf("parse body: %v", err)
	}
	if len(parsed) != 2 {
		t.Errorf("body has %d keys, want status and checks only: %s", len(parsed), body)
	}
}

// A hung dependency must not hang the answer past a healthcheck's own timeout, which would
// read as "this process is dead" -- the restart this design exists to avoid.
func TestHealthBoundsAHangingProbe(t *testing.T) {
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })

	handler := healthHandler(t, HealthProbes{
		Postgres: func(ctx context.Context) error {
			// Hangs until the test ends, or until its own context expires.
			select {
			case <-release:
			case <-ctx.Done():
			}
			return ctx.Err()
		},
		ProbeTimeout: 100 * time.Millisecond,
	})

	started := time.Now()
	code, report, _ := healthBody(t, handler)
	elapsed := time.Since(started)

	if code != http.StatusOK {
		t.Errorf("status %d, want 200", code)
	}
	if report.Checks["postgres"] != StatusDown {
		t.Errorf("checks.postgres = %q, want %q for a probe that never answered",
			report.Checks["postgres"], StatusDown)
	}
	if elapsed > 5*time.Second {
		t.Errorf("the health route took %s to answer a hanging probe; it must be bounded by "+
			"ProbeTimeout", elapsed)
	}
}

// The route is unauthenticated and unrated, so without a cache any anonymous caller turns one
// HTTP request into one database round trip -- and one queued command per request while the
// dependency is down.
func TestHealthCachesTheProbeResult(t *testing.T) {
	var probes atomic.Int64
	handler := healthHandler(t, HealthProbes{
		Postgres: func(context.Context) error {
			probes.Add(1)
			return nil
		},
		CacheTTL: time.Minute, // long enough that no request in this test re-probes
	})

	for i := 0; i < 20; i++ {
		if code, _, _ := healthBody(t, handler); code != http.StatusOK {
			t.Fatalf("request %d: status %d", i, code)
		}
	}
	if got := probes.Load(); got != 1 {
		t.Errorf("%d probes for 20 requests, want 1: an unauthenticated route must not be a "+
			"database amplifier", got)
	}
}

// The cache must expire, or a dependency that recovers stays reported as down forever.
func TestHealthCacheExpires(t *testing.T) {
	var probes atomic.Int64
	// A controllable clock, so the test does not sleep and does not race a real TTL.
	var mu sync.Mutex
	now := time.Now()
	handler := healthHandler(t, HealthProbes{
		Postgres: func(context.Context) error {
			probes.Add(1)
			return nil
		},
		CacheTTL: time.Second,
		now: func() time.Time {
			mu.Lock()
			defer mu.Unlock()
			return now
		},
	})

	healthBody(t, handler)
	healthBody(t, handler)
	if got := probes.Load(); got != 1 {
		t.Fatalf("%d probes before the TTL expired, want 1", got)
	}

	mu.Lock()
	now = now.Add(2 * time.Second)
	mu.Unlock()

	healthBody(t, handler)
	if got := probes.Load(); got != 2 {
		t.Errorf("%d probes after the TTL expired, want 2: a recovered dependency must be "+
			"re-probed", got)
	}
}

// Single-flight: concurrent callers share one round trip rather than each opening their own.
func TestHealthCollapsesConcurrentCallersOntoOneProbe(t *testing.T) {
	var probes atomic.Int64
	gate := make(chan struct{})
	handler := healthHandler(t, HealthProbes{
		Postgres: func(context.Context) error {
			probes.Add(1)
			<-gate // hold the probe open so every caller arrives while it is in flight
			return nil
		},
		CacheTTL: time.Minute,
	})

	const callers = 15
	var wg sync.WaitGroup
	wg.Add(callers)
	for i := 0; i < callers; i++ {
		go func() {
			defer wg.Done()
			get(t, handler, "/health")
		}()
	}
	// Let them pile up on the in-flight probe, then release it.
	time.Sleep(150 * time.Millisecond)
	close(gate)
	wg.Wait()

	if got := probes.Load(); got != 1 {
		t.Errorf("%d probes for %d concurrent requests, want 1", got, callers)
	}
}

// `disabled` is not `down`: a deployment that runs no database is not degraded.
func TestHealthReportsDisabledForAnAbsentProbe(t *testing.T) {
	handler := healthHandler(t, HealthProbes{})
	_, report, _ := healthBody(t, handler)
	if report.Status != "ok" {
		t.Errorf("status %q, want ok: an unconfigured dependency is not a fault", report.Status)
	}
	if report.Checks["postgres"] != StatusDisabled {
		t.Errorf("checks.postgres = %q, want %q", report.Checks["postgres"], StatusDisabled)
	}
}

// Only the three allowlisted words may ever appear as a status.
func TestHealthStatusesAreAlwaysFromTheAllowlist(t *testing.T) {
	for _, probe := range []Probe{
		nil,
		func(context.Context) error { return nil },
		func(context.Context) error { return errors.New("nope") },
	} {
		handler := healthHandler(t, HealthProbes{Postgres: probe, ProbeTimeout: 50 * time.Millisecond})
		_, report, body := healthBody(t, handler)
		for name, status := range report.Checks {
			switch status {
			case StatusUp, StatusDown, StatusDisabled:
			default:
				t.Errorf("check %q has status %q, which is outside the allowlist: %s", name, status, body)
			}
		}
	}
}
