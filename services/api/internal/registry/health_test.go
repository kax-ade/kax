package registry

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/relay"
)

func okProbe(context.Context) error   { return nil }
func downProbe(context.Context) error { return errors.New("boom") }

func TestHealthIsOKWhenBothDependenciesAnswer(t *testing.T) {
	t.Parallel()
	reporter := NewHealthReporter(HealthConfig{Postgres: okProbe, ObjectStore: okProbe})
	report := reporter.Report(context.Background())
	if report.Status != "ok" {
		t.Errorf("status = %q, want ok", report.Status)
	}
	if report.Checks.Postgres != relay.DependencyUp || report.Checks.ObjectStore != relay.DependencyUp {
		t.Errorf("checks = %+v, want both up", report.Checks)
	}
}

// Degraded, never a 503: the status code answers "should this process be restarted?" and the body
// answers "is it serving correctly right now?". internal/relay/health.go argues it at length; this
// service inherits the argument along with the vocabulary.
func TestHealthDegradesWhenADependencyIsDown(t *testing.T) {
	t.Parallel()
	for _, probe := range []struct {
		name               string
		postgres, storage  func(context.Context) error
		wantPG, wantBucket relay.DependencyStatus
	}{
		{"postgres", downProbe, okProbe, relay.DependencyDown, relay.DependencyUp},
		{"object store", okProbe, downProbe, relay.DependencyUp, relay.DependencyDown},
	} {
		reporter := NewHealthReporter(HealthConfig{Postgres: probe.postgres, ObjectStore: probe.storage})
		report := reporter.Report(context.Background())
		if report.Status != "degraded" {
			t.Errorf("%s down: status = %q, want degraded", probe.name, report.Status)
		}
		if report.Checks.Postgres != probe.wantPG || report.Checks.ObjectStore != probe.wantBucket {
			t.Errorf("%s down: checks = %+v, want %v/%v", probe.name, report.Checks, probe.wantPG, probe.wantBucket)
		}
	}
}

// Neither dependency is optional here, so an unwired probe is a wiring bug and must not read as
// healthy. `disabled` degrades, as `orgbus: disabled` does on the relay and unlike `redis`.
func TestHealthDegradesOnAnUnwiredProbe(t *testing.T) {
	t.Parallel()
	report := NewHealthReporter(HealthConfig{}).Report(context.Background())
	if report.Status != "degraded" {
		t.Errorf("status = %q, want degraded", report.Status)
	}
	if report.Checks.Postgres != relay.DependencyDisabled || report.Checks.ObjectStore != relay.DependencyDisabled {
		t.Errorf("checks = %+v, want both disabled", report.Checks)
	}
}

// The route is unauthenticated and exempt from the rate limiter, so without a cache any anonymous
// caller could turn one request into one database round trip and one LIST against the bucket.
func TestHealthCachesOneProbeForTheTTL(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	calls := 0
	counting := func(context.Context) error {
		mu.Lock()
		defer mu.Unlock()
		calls++
		return nil
	}
	now := time.Unix(0, 0)
	reporter := NewHealthReporter(HealthConfig{
		Postgres:    counting,
		ObjectStore: okProbe,
		CacheTTL:    time.Second,
		Now:         func() time.Time { return now },
	})
	for i := 0; i < 5; i++ {
		reporter.Report(context.Background())
	}
	if calls != 1 {
		t.Errorf("probe ran %d times behind a live cache, want 1", calls)
	}
	now = now.Add(2 * time.Second)
	reporter.Report(context.Background())
	if calls != 2 {
		t.Errorf("probe ran %d times after the TTL expired, want 2", calls)
	}
}

// A hung dependency must not hang the answer: an unbounded probe stalls the reply past the
// container healthcheck's timeout, which reads as "this process is dead" and produces exactly the
// restart the liveness posture exists to avoid.
func TestHealthBoundsOneProbe(t *testing.T) {
	t.Parallel()
	hang := func(ctx context.Context) error {
		<-ctx.Done()
		return ctx.Err()
	}
	reporter := NewHealthReporter(HealthConfig{
		Postgres: hang, ObjectStore: okProbe, ProbeTimeout: 10 * time.Millisecond,
	})
	done := make(chan relay.DependencyStatus, 1)
	go func() { done <- reporter.Report(context.Background()).Checks.Postgres }()
	select {
	case status := <-done:
		if status != relay.DependencyDown {
			t.Errorf("postgres = %q, want down", status)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Report did not return; the probe timeout is not bounding it")
	}
}

// The object store gets its own, longer budget. Judged against the database's, a bucket that is
// merely an AWS region away would report `down` -- and since the reply is still 200, the only
// visible effect would be a health body flapping `degraded` for a service that works.
func TestHealthGivesTheObjectStoreItsOwnBudget(t *testing.T) {
	t.Parallel()
	slow := func(ctx context.Context) error {
		select {
		case <-time.After(150 * time.Millisecond):
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	reporter := NewHealthReporter(HealthConfig{
		// A budget that would fail the same probe on the database's side of the report.
		ProbeTimeout:       10 * time.Millisecond,
		ObjectStoreTimeout: 5 * time.Second,
		Postgres:           slow,
		ObjectStore:        slow,
	})
	report := reporter.Report(context.Background())
	if report.Checks.ObjectStore != relay.DependencyUp {
		t.Errorf("objectstore = %q, want up on its own budget", report.Checks.ObjectStore)
	}
	if report.Checks.Postgres != relay.DependencyDown {
		t.Errorf("postgres = %q, want down -- otherwise this test proves nothing about which "+
			"budget was applied", report.Checks.Postgres)
	}
}

func TestHealthServesJSONAndNeverCaches(t *testing.T) {
	t.Parallel()
	reporter := NewHealthReporter(HealthConfig{Postgres: okProbe, ObjectStore: okProbe})
	recorder := httptest.NewRecorder()
	reporter.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, HealthPath, nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("code = %d, want 200", recorder.Code)
	}
	if got := recorder.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store -- a proxy holding a health answer is a "+
			"monitor reading a state the process may have left", got)
	}
	var report HealthReport
	if err := json.Unmarshal(recorder.Body.Bytes(), &report); err != nil {
		t.Fatalf("body %q is not the report: %v", recorder.Body.String(), err)
	}
	if report.Status != "ok" {
		t.Errorf("status = %q, want ok", report.Status)
	}
	// The keys the container healthcheck and any monitor read, spelled exactly.
	for _, key := range []string{`"postgres"`, `"objectstore"`} {
		if !strings.Contains(recorder.Body.String(), key) {
			t.Errorf("body = %s, want the key %s", recorder.Body.String(), key)
		}
	}
}

func TestHealthRefusesAMethodThatIsNotAHealthQuestion(t *testing.T) {
	t.Parallel()
	reporter := NewHealthReporter(HealthConfig{Postgres: okProbe, ObjectStore: okProbe})
	recorder := httptest.NewRecorder()
	reporter.ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, HealthPath, nil))
	if recorder.Code != http.StatusMethodNotAllowed {
		t.Errorf("code = %d, want 405", recorder.Code)
	}
}

// fakeLister records what the probe asked the object store for.
type fakeLister struct {
	prefix, cursor string
	err            error
	calls          int
}

func (f *fakeLister) ListObjects(_ context.Context, prefix, cursor string) (relay.ArchiveObjectPage, error) {
	f.calls++
	f.prefix, f.cursor = prefix, cursor
	return relay.ArchiveObjectPage{}, f.err
}

// The object store probe is a signed LIST, which is what makes it worth anything: it proves the
// endpoint is reachable, the credentials are accepted, the bucket exists **and** the signature this
// binary produces verifies there. A presign with no round trip proves none of those.
func TestObjectStoreProbeListsUnderAPrefixNoKeyCanMatch(t *testing.T) {
	t.Parallel()
	lister := &fakeLister{}
	if err := ObjectStoreProbe(lister)(context.Background()); err != nil {
		t.Fatalf("probe: %v", err)
	}
	if lister.calls != 1 {
		t.Errorf("calls = %d, want exactly one round trip per probe", lister.calls)
	}
	if lister.cursor != "" {
		t.Errorf("cursor = %q, want the first page only", lister.cursor)
	}
	// Every object this service writes is `plugins/<id>/<version>/…` (§4.1), so a prefix outside
	// that namespace keeps the answer empty however large the bucket grows -- the probe must cost
	// one round trip, not one page of a million keys.
	//
	// Both directions are checked, and the first version checked only one. A key K matches a
	// prefix P exactly when K starts with P, so P is safe only when it is neither a prefix of
	// `plugins/` (`plug` would match every object) nor an extension of it
	// (`plugins/.probe/` would match objects under that id). The missing half was found by an
	// independent review.
	const namespace = "plugins/"
	if lister.prefix == "" ||
		strings.HasPrefix(namespace, lister.prefix) ||
		strings.HasPrefix(lister.prefix, namespace) {
		t.Errorf("prefix = %q, want one no plugin object key can start with", lister.prefix)
	}
}

// The cache test above is sequential, so it would pass an implementation with no single-flight
// coordination at all. This is the one that would not: many callers, one blocked probe, and the
// promise that they share it rather than each opening their own round trip against a dependency
// that is already slow. Found missing by an independent review.
func TestHealthSharesOneProbeAmongConcurrentCallers(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	var mu sync.Mutex
	calls := 0
	blocking := func(context.Context) error {
		mu.Lock()
		calls++
		mu.Unlock()
		<-release
		return nil
	}
	reporter := NewHealthReporter(HealthConfig{
		Postgres: blocking, ObjectStore: okProbe, ProbeTimeout: 5 * time.Second,
	})

	const callers = 8
	reports := make(chan HealthReport, callers)
	var started sync.WaitGroup
	started.Add(callers)
	for i := 0; i < callers; i++ {
		go func() {
			started.Done()
			reports <- reporter.Report(context.Background())
		}()
	}
	started.Wait()
	// Let the losers reach the inFlight wait before the winner finishes, so the test is about the
	// shared probe rather than about eight sequential cache hits.
	time.Sleep(50 * time.Millisecond)
	close(release)

	for i := 0; i < callers; i++ {
		select {
		case report := <-reports:
			if report.Status != "ok" {
				t.Errorf("status = %q, want ok -- a waiter got something other than the shared answer", report.Status)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("a caller never returned; the single-flight wait is not being released")
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if calls != 1 {
		t.Errorf("the probe ran %d times for %d concurrent callers, want 1", calls, callers)
	}
}

// A caller that hangs up during the very first probe must still be answered from the allowlist.
// The zero HealthReport is not: it is an empty `status` and two empty check strings, served as a
// 200. Found by an independent review.
func TestHealthAnswersAnAbandonedFirstProbeFromTheVocabulary(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	defer close(release)
	blocking := func(context.Context) error {
		<-release
		return nil
	}
	reporter := NewHealthReporter(HealthConfig{
		Postgres: blocking, ObjectStore: okProbe, ProbeTimeout: 5 * time.Second,
	})
	// The winner, which will block until the deferred close.
	go reporter.Report(context.Background())
	time.Sleep(50 * time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	report := reporter.Report(ctx)
	if report.Status != "degraded" {
		t.Errorf("status = %q, want degraded -- nothing has been measured, and an empty string is "+
			"outside the vocabulary this body promises", report.Status)
	}
	if report.Checks.Postgres != relay.DependencyDisabled || report.Checks.ObjectStore != relay.DependencyDisabled {
		t.Errorf("checks = %+v, want both inside the allowlist", report.Checks)
	}
}

func TestObjectStoreProbeReportsAFailure(t *testing.T) {
	t.Parallel()
	lister := &fakeLister{err: errors.New("the object store answered 403")}
	if err := ObjectStoreProbe(lister)(context.Background()); err == nil {
		t.Fatal("probe reported success against a refusing object store")
	}
}
