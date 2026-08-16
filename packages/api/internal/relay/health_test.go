package relay

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// `/health`'s posture, which is mostly about what it does *not* do.

func report(t *testing.T, reporter *HealthReporter) HealthReport {
	t.Helper()
	recorder := httptest.NewRecorder()
	reporter.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, HealthPath, nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("GET /health answered %d, want 200", recorder.Code)
	}
	var body HealthReport
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatalf("cannot read the health body %s: %v", recorder.Body.String(), err)
	}
	return body
}

// The whole point of the route: a dependency being down is `degraded` in the body and **200** in
// the status line, because a 503 hands a supervisor the authority to kill this process for a fault
// it did not cause and a restart cannot fix.
func TestHealthStays200WhileADependencyIsDown(t *testing.T) {
	t.Parallel()
	reporter := NewHealthReporter(HealthConfig{
		Postgres: func(context.Context) error { return errors.New("connection refused") },
		CacheTTL: time.Nanosecond,
	})
	body := report(t, reporter)
	if body.Status != "degraded" || body.Checks.Postgres != DependencyDown {
		t.Fatalf("a down database reported %+v", body)
	}
}

func TestHealthReportsAHealthyDeployment(t *testing.T) {
	t.Parallel()
	reporter := NewHealthReporter(HealthConfig{
		Postgres: func(context.Context) error { return nil },
		CacheTTL: time.Nanosecond,
	})
	body := report(t, reporter)
	if body.Status != "ok" || body.Checks.Postgres != DependencyUp {
		t.Fatalf("a healthy deployment reported %+v", body)
	}
	// `disabled` is a fact about this deployment, not a placeholder: the Go relay runs in-process
	// presence and no Redis.
	if body.Checks.Redis != DependencyDisabled {
		t.Errorf("redis = %q, want disabled", body.Checks.Redis)
	}
	// No watcher configured, so the key is omitted entirely rather than reported.
	if body.Checks.Outbox != "" {
		t.Errorf("outbox = %q with no watcher running, want the key omitted", body.Checks.Outbox)
	}
}

// A relay with no database at all -- a fixture relay -- reports `disabled`, not `down`.
func TestHealthDistinguishesDisabledFromDown(t *testing.T) {
	t.Parallel()
	body := report(t, NewHealthReporter(HealthConfig{CacheTTL: time.Nanosecond}))
	if body.Status != "ok" || body.Checks.Postgres != DependencyDisabled {
		t.Fatalf("a relay with no database reported %+v", body)
	}
}

// The body is an allowlist and nothing else. The route is unauthenticated, and a driver error
// quotes the connection string it failed to dial -- which is how a `DATABASE_URL` password gets
// published to anyone who can reach the port.
func TestHealthLeaksNothingFromAFailedProbe(t *testing.T) {
	t.Parallel()
	secret := "postgresql://cadre:hunter2@db.internal:5432/cadre"
	reporter := NewHealthReporter(HealthConfig{
		Postgres: func(context.Context) error { return errors.New(`failed to connect to "` + secret + `"`) },
		CacheTTL: time.Nanosecond,
	})
	recorder := httptest.NewRecorder()
	reporter.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, HealthPath, nil))
	body := recorder.Body.String()
	for _, forbidden := range []string{secret, "hunter2", "db.internal", "failed to connect"} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("the health body carried %q: %s", forbidden, body)
		}
	}
	// And the whole body is three known keys, so a future field cannot slip in unnoticed.
	var raw map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &raw); err != nil {
		t.Fatalf("cannot read the body: %v", err)
	}
	if len(raw) != 2 || raw["status"] == nil || raw["checks"] == nil {
		t.Fatalf("the health body has members beyond status and checks: %v", raw)
	}
}

// A stalled revocation stream is currently only a log line. This is what makes it monitorable.
func TestHealthSurfacesAStalledRevocationStream(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 8, 15, 12, 0, 0, 0, time.UTC)
	cases := []struct {
		name   string
		status RevocationStatus
		want   OutboxHealth
	}{
		{
			name:   "a fresh poll is ok",
			status: RevocationStatus{Primed: true, LastPollAt: now.Add(-time.Second)},
			want:   OutboxOK,
		},
		{
			name:   "primed but not yet polled is ok",
			status: RevocationStatus{Primed: true},
			want:   OutboxOK,
		},
		{
			name:   "never primed is stale: this watcher has never read the stream",
			status: RevocationStatus{},
			want:   OutboxStale,
		},
		{
			name:   "a poll that failed and has not since succeeded is stale",
			status: RevocationStatus{Primed: true, LastPollAt: now, LastError: errors.New("connection refused")},
			want:   OutboxStale,
		},
		{
			name: "a last success older than the budget is stale -- the case nothing else can see, " +
				"because a stalled stream and an idle one both return no rows",
			status: RevocationStatus{Primed: true, LastPollAt: now.Add(-time.Hour)},
			want:   OutboxStale,
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			t.Parallel()
			reporter := NewHealthReporter(HealthConfig{
				Postgres:   func(context.Context) error { return nil },
				Revocation: func() (RevocationStatus, bool) { return testCase.status, true },
				Now:        func() time.Time { return now },
				CacheTTL:   time.Nanosecond,
			})
			body := report(t, reporter)
			if body.Checks.Outbox != testCase.want {
				t.Fatalf("outbox = %q, want %q", body.Checks.Outbox, testCase.want)
			}
			wantStatus := "ok"
			if testCase.want != OutboxOK {
				wantStatus = "degraded"
			}
			if body.Status != wantStatus {
				t.Errorf("status = %q, want %q", body.Status, wantStatus)
			}
		})
	}
}

// The cache is not a nicety: the route is unauthenticated and unrated, so without it an anonymous
// caller turns one request into one database round trip.
func TestHealthProbesAtMostOncePerTTL(t *testing.T) {
	t.Parallel()
	var probes atomic.Int64
	now := time.Date(2026, 8, 15, 12, 0, 0, 0, time.UTC)
	reporter := NewHealthReporter(HealthConfig{
		Postgres: func(context.Context) error { probes.Add(1); return nil },
		Now:      func() time.Time { return now },
		CacheTTL: time.Second,
	})
	for range 5 {
		report(t, reporter)
	}
	if probes.Load() != 1 {
		t.Fatalf("five requests inside one TTL made %d probes, want 1", probes.Load())
	}
}

// A hung dependency must not hang the answer: an unbounded probe stalls the reply past the
// container healthcheck's timeout, which reads as "this process is dead" and produces exactly the
// restart this route exists to avoid.
func TestHealthAnswersWhileAProbeHangs(t *testing.T) {
	t.Parallel()
	reporter := NewHealthReporter(HealthConfig{
		Postgres: func(ctx context.Context) error {
			<-ctx.Done()
			return ctx.Err()
		},
		ProbeTimeout: 20 * time.Millisecond,
		CacheTTL:     time.Nanosecond,
	})
	answered := make(chan HealthReport, 1)
	go func() { answered <- report(t, reporter) }()
	select {
	case body := <-answered:
		if body.Checks.Postgres != DependencyDown {
			t.Fatalf("a hung probe reported %q", body.Checks.Postgres)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("a hung probe hung the health route")
	}
}

// The route is mounted beside the ingress, and nothing else is.
func TestTheHandlerServesHealthAndNothingElseNew(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	base := strings.TrimSuffix(h.server.URL, "/")

	for path, want := range map[string]int{
		HealthPath: http.StatusOK,
		"/":        http.StatusNotFound,
		"/metrics": http.StatusNotFound,
	} {
		response, err := http.Get(base + path)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
		_ = response.Body.Close()
		if response.StatusCode != want {
			t.Errorf("GET %s = %d, want %d", path, response.StatusCode, want)
		}
	}
}

// `visibility` is omitted entirely when no visibility watcher is wired, like `outbox`: an absent
// key means "this deployment does not run it", which is not the same claim as `ok`.
func TestHealthOmitsVisibilityWhenNoWatcherRuns(t *testing.T) {
	t.Parallel()
	recorder := httptest.NewRecorder()
	NewHealthReporter(HealthConfig{CacheTTL: time.Nanosecond}).
		ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, HealthPath, nil))
	if strings.Contains(recorder.Body.String(), "visibility") {
		t.Errorf("body names visibility with no watcher: %s", recorder.Body.String())
	}
}

// A sweep that has not completed inside the budget is `stale`, and `stale` is `degraded`.
//
// This is the only signal an operator has that the relay has stopped enforcing registry visibility
// on live sockets: the watcher fails open, so every client keeps receiving events and every token
// check still passes. See VisibilityHealth.
func TestHealthReportsAStalledVisibilitySweep(t *testing.T) {
	t.Parallel()
	now := time.Now()
	reporter := NewHealthReporter(HealthConfig{
		Visibility: func() (VisibilityStatus, bool) {
			return VisibilityStatus{StartedAt: now.Add(-time.Hour), LastSweepAt: now.Add(-10 * time.Minute)}, true
		},
		Now:      func() time.Time { return now },
		CacheTTL: time.Nanosecond,
	})
	body := report(t, reporter)
	if body.Checks.Visibility != VisibilityStale || body.Status != "degraded" {
		t.Fatalf("a stalled sweep reported %+v", body)
	}
}

// A relay that has only just started reports `ok`, not `stale`.
//
// There has been nothing to sweep and no exposure to enforce, and a monitor that alarmed on every
// deploy would be an alarm nobody reads. The baseline is the watcher's start until the first sweep
// completes.
func TestHealthTreatsAFreshWatcherAsHealthy(t *testing.T) {
	t.Parallel()
	now := time.Now()
	reporter := NewHealthReporter(HealthConfig{
		Visibility: func() (VisibilityStatus, bool) {
			return VisibilityStatus{StartedAt: now.Add(-time.Second)}, true
		},
		Now:      func() time.Time { return now },
		CacheTTL: time.Nanosecond,
	})
	body := report(t, reporter)
	if body.Checks.Visibility != VisibilityOK || body.Status != "ok" {
		t.Fatalf("a freshly started watcher reported %+v", body)
	}
}

// The staleness budget follows the configured interval, not the default.
//
// A fixed 90 seconds is a lie in both directions the moment an operator moves
// `CADRE_RELAY_VISIBILITY_INTERVAL`: at `2m` the route reports `stale` before the first sweep could
// have run, and at `5s` a stopped watcher looks healthy for eighteen missed sweeps. Found by an
// independent review.
func TestVisibilitySweepBudgetTracksTheInterval(t *testing.T) {
	t.Parallel()
	if got := VisibilitySweepBudget(2 * time.Minute); got != 6*time.Minute {
		t.Errorf("budget for a 2m interval = %s, want 6m", got)
	}
	if got := VisibilitySweepBudget(5 * time.Second); got != 15*time.Second {
		t.Errorf("budget for a 5s interval = %s, want 15s", got)
	}
	// A zero interval is "nothing said": the default, not an instantly stale relay.
	if got := VisibilitySweepBudget(0); got != DefaultVisibilitySweepStaleAfter {
		t.Errorf("budget for an unset interval = %s, want the default %s", got, DefaultVisibilitySweepStaleAfter)
	}

	// And the reporter honours it: a sweep 4 minutes ago is healthy on a 2-minute interval and
	// stale on the default one.
	now := time.Now()
	status := func() (VisibilityStatus, bool) {
		return VisibilityStatus{StartedAt: now.Add(-time.Hour), LastSweepAt: now.Add(-4 * time.Minute)}, true
	}
	lenient := NewHealthReporter(HealthConfig{
		Visibility: status, Now: func() time.Time { return now },
		VisibilitySweepStaleAfter: VisibilitySweepBudget(2 * time.Minute), CacheTTL: time.Nanosecond,
	})
	if body := report(t, lenient); body.Checks.Visibility != VisibilityOK {
		t.Errorf("a 4-minute-old sweep on a 2m interval reported %+v", body)
	}
	strict := NewHealthReporter(HealthConfig{
		Visibility: status, Now: func() time.Time { return now }, CacheTTL: time.Nanosecond,
	})
	if body := report(t, strict); body.Checks.Visibility != VisibilityStale {
		t.Errorf("a 4-minute-old sweep on the default interval reported %+v", body)
	}
}

// ---- the archive sweep (archive_gc.go) ----

// A relay with no sweeper wired omits the key, the way `outbox` and `orgbus` are omitted.
func TestHealthOmitsTheArchiveSweepWhenNoneIsWired(t *testing.T) {
	t.Parallel()
	body := report(t, NewHealthReporter(HealthConfig{
		Postgres: func(context.Context) error { return nil }, CacheTTL: time.Nanosecond,
	}))
	if body.Checks.ArchiveGC != "" {
		t.Errorf("archivegc = %q with no sweeper wired, want the key omitted", body.Checks.ArchiveGC)
	}
}

// A disabled sweep is reported, and **degrades**.
//
// This is the whole reason the key exists. The sweep ships off so that two relays cannot both
// delete from one bucket during the cutover, and the cost of that default is that a deployment
// which never turns it on keeps every transcript forever -- with no route to call, no error to log
// and no counter that moves. `disabled` degrading is what makes "somebody forgot" distinguishable
// from "everything is fine", exactly as it is for `orgbus`.
func TestHealthDegradesWhileTheArchiveSweepIsDisabled(t *testing.T) {
	t.Parallel()
	body := report(t, NewHealthReporter(HealthConfig{
		Postgres:  func(context.Context) error { return nil },
		ArchiveGC: func() (ArchiveGCStatus, bool) { return ArchiveGCStatus{Enabled: false}, true },
		CacheTTL:  time.Nanosecond,
	}))
	if body.Checks.ArchiveGC != DependencyDisabled {
		t.Errorf("archivegc = %q, want disabled", body.Checks.ArchiveGC)
	}
	if body.Status != "degraded" {
		t.Errorf("status = %q with the sweep disabled, want degraded: retention is not being "+
			"enforced and nothing else says so", body.Status)
	}
}

func TestHealthReportsARunningArchiveSweep(t *testing.T) {
	t.Parallel()
	now := time.Now()
	body := report(t, NewHealthReporter(HealthConfig{
		Postgres: func(context.Context) error { return nil },
		Now:      func() time.Time { return now },
		ArchiveGC: func() (ArchiveGCStatus, bool) {
			return ArchiveGCStatus{
				Enabled: true, Interval: time.Hour, StartedAt: now.Add(-3 * time.Hour),
				LastSweepAt: now.Add(-time.Minute),
			}, true
		},
		CacheTTL: time.Nanosecond,
	}))
	if body.Checks.ArchiveGC != DependencyUp || body.Status != "ok" {
		t.Errorf("a sweeping relay reported %+v", body)
	}
}

// A sweep whose last pass failed, and one that has stopped passing at all, are both `down`.
//
// They mean the same thing to an operator -- reclamation has stopped -- and neither is visible
// from anywhere else: an object store refusing one key in ten looks, by row counts alone, exactly
// like a deployment where nothing has expired.
func TestHealthReportsAStalledArchiveSweep(t *testing.T) {
	t.Parallel()
	now := time.Now()
	cases := map[string]ArchiveGCStatus{
		"the last pass could not complete every item": {
			Enabled: true, Interval: time.Hour, StartedAt: now.Add(-2 * time.Hour),
			LastSweepAt: now.Add(-time.Minute), LastError: errors.New("the object store said 500"),
		},
		"no pass has completed inside the budget": {
			Enabled: true, Interval: time.Minute, StartedAt: now.Add(-time.Hour),
			LastSweepAt: now.Add(-30 * time.Minute),
		},
		"it has never swept and its first budget has elapsed": {
			Enabled: true, Interval: time.Minute, StartedAt: now.Add(-time.Hour),
		},
	}
	for name, status := range cases {
		body := report(t, NewHealthReporter(HealthConfig{
			Postgres:  func(context.Context) error { return nil },
			Now:       func() time.Time { return now },
			ArchiveGC: func() (ArchiveGCStatus, bool) { return status, true },
			CacheTTL:  time.Nanosecond,
		}))
		if body.Checks.ArchiveGC != DependencyDown || body.Status != "degraded" {
			t.Errorf("%s: reported %+v, want archivegc down and a degraded status", name, body)
		}
	}
}

// A sweeper that has just started is healthy: it has not missed anything yet, and reporting `down`
// for the first interval of every relay's life is how a key gets ignored.
func TestHealthTreatsAFreshArchiveSweeperAsHealthy(t *testing.T) {
	t.Parallel()
	now := time.Now()
	body := report(t, NewHealthReporter(HealthConfig{
		Postgres: func(context.Context) error { return nil },
		Now:      func() time.Time { return now },
		ArchiveGC: func() (ArchiveGCStatus, bool) {
			return ArchiveGCStatus{Enabled: true, Interval: time.Hour, StartedAt: now.Add(-time.Second)}, true
		},
		CacheTTL: time.Nanosecond,
	}))
	if body.Checks.ArchiveGC != DependencyUp {
		t.Errorf("archivegc = %q on a sweeper one second old, want up", body.Checks.ArchiveGC)
	}
}

// The staleness budget tracks the configured interval rather than a constant.
func TestTheArchiveSweepBudgetTracksTheInterval(t *testing.T) {
	t.Parallel()
	if got, want := ArchiveGCBudget(10*time.Minute), 30*time.Minute; got != want {
		t.Errorf("ArchiveGCBudget(10m) = %v, want %v", got, want)
	}
	if got, want := ArchiveGCBudget(0), ArchiveGCStaleFactor*DefaultArchiveGCInterval; got != want {
		t.Errorf("ArchiveGCBudget(0) = %v, want %v", got, want)
	}
}

// The daemon half of the org plane has to be visible separately from the socket half.
//
// `visibility` going stale means a user may still be in a room, which the next bus message
// corrects and which no HTTP request trusts anyway. `shares` going stale means a daemon may still
// be enforcing a role that was taken away, and the sweep is the only thing that corrects a bus
// message that was dropped. One key cannot say both.
func TestAStalledShareSweepIsReportedSeparatelyFromVisibility(t *testing.T) {
	t.Parallel()
	now := time.Now()
	reporter := NewHealthReporter(HealthConfig{
		// The socket half is healthy, so a single fused key would read `ok` here.
		Visibility: func() (VisibilityStatus, bool) {
			return VisibilityStatus{StartedAt: now.Add(-time.Hour), LastSweepAt: now.Add(-time.Second)}, true
		},
		Shares: func() (ShareStatus, bool) {
			return ShareStatus{StartedAt: now.Add(-time.Hour), LastSweepAt: now.Add(-time.Hour)}, true
		},
		Now:      func() time.Time { return now },
		CacheTTL: time.Nanosecond,
	})

	body := report(t, reporter)
	if body.Checks.Visibility != VisibilityOK {
		t.Errorf("visibility is %q, want ok: the socket half is sweeping normally", body.Checks.Visibility)
	}
	if body.Checks.Shares != VisibilityStale {
		t.Errorf("shares is %q, want stale: no complete sweep for an hour", body.Checks.Shares)
	}
	if body.Status != "degraded" {
		t.Errorf("status is %q, want degraded: a daemon may be enforcing a revoked role", body.Status)
	}
}

// A relay with no share watcher omits the key rather than reporting a healthy one, matching how
// every other optional check behaves. A `shares: ok` from a relay that runs no sweep would be the
// worst of the three possible answers.
func TestAnAbsentShareWatcherOmitsTheKey(t *testing.T) {
	t.Parallel()
	now := time.Now()
	reporter := NewHealthReporter(HealthConfig{
		Shares:   func() (ShareStatus, bool) { return ShareStatus{}, false },
		Now:      func() time.Time { return now },
		CacheTTL: time.Nanosecond,
	})
	body := report(t, reporter)
	if body.Checks.Shares != "" {
		t.Errorf("shares is %q, want it omitted", body.Checks.Shares)
	}
	if body.Status != "ok" {
		t.Errorf("status is %q, want ok", body.Status)
	}
}
