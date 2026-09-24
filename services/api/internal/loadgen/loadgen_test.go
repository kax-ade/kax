package loadgen

import (
	"context"
	"io"
	"log/slog"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/relay"
)

// inProcessRelay starts the real relay server over the scenario's own fixture, trusting the
// harness identity -- the same wiring cmd/cadre-loadgen gives a spawned cadre-relay, minus the
// process boundary.
func inProcessRelay(t *testing.T, identity *Identity, scenario Scenario) Target {
	t.Helper()
	keys, err := auth.NewKeySet(identity.JWKS())
	if err != nil {
		t.Fatalf("key set: %v", err)
	}
	verifier, err := auth.NewVerifier(auth.VerifierConfig{
		Keys: keys, Issuer: Issuer, UserAudience: UserAudience, MachineAudience: MachineAudience,
	})
	if err != nil {
		t.Fatalf("verifier: %v", err)
	}
	store := relay.NewFixtureStore(scenario.Fixture())
	server, err := relay.NewServer(relay.Config{
		Store: store, Registry: store.Registry(), Verifier: verifier,
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatalf("server: %v", err)
	}
	httpServer := httptest.NewServer(server.Handler(relay.NewHealthReporter(relay.HealthConfig{}), nil, nil))
	t.Cleanup(httpServer.Close)
	return Target{URL: "ws" + strings.TrimPrefix(httpServer.URL, "http") + relay.Path, InProcess: true}
}

func smallScenario() Scenario {
	return Scenario{
		Machines: 3, SessionsPerMachine: 2, ViewersPerSession: 3, Outsiders: 4,
		FrameRate: 20, Sizes: []SizeWeight{{Bytes: 256, Weight: 3}, {Bytes: 8192, Weight: 1}},
		UpstreamRate: 5, UpstreamBytes: 128,
		Warmup: 200 * time.Millisecond, Duration: 800 * time.Millisecond, Drain: 300 * time.Millisecond,
		DialConcurrency: 8, Seed: 1,
	}
}

// The harness's own oracle: against a correct relay, a small run delivers every frame to every
// viewer of its session, every upstream frame to its machine, and nothing to anyone else. If this
// fails, no number the harness prints means anything.
func TestASmallRunDeliversEverythingToExactlyTheRightPeers(t *testing.T) {
	identity, err := NewIdentity()
	if err != nil {
		t.Fatal(err)
	}
	scenario := smallScenario()
	target := inProcessRelay(t, identity, scenario)

	result, err := Run(context.Background(), target, identity, scenario, DefaultThresholds, t.Logf)
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	var report strings.Builder
	result.WriteText(&report)
	t.Log("\n" + report.String())

	if result.Connect.Succeeded != scenario.Connections() || result.Connect.Failed != 0 {
		t.Fatalf("connected %d of %d (%v)", result.Connect.Succeeded, scenario.Connections(), result.Connect.ErrorSamples)
	}
	if result.Misrouted != 0 || result.OutsiderFrames != 0 || result.Surplus != 0 {
		t.Fatalf("misrouted %d, outsider frames %d, surplus %d", result.Misrouted, result.OutsiderFrames, result.Surplus)
	}
	d := result.Downstream
	if d.FramesSent == 0 {
		t.Fatal("no downstream frames were sent in the window")
	}
	if want := d.FramesSent * uint64(scenario.ViewersPerSession); d.Expected != want {
		t.Fatalf("expected deliveries %d, want frames x viewers = %d", d.Expected, want)
	}
	if d.Delivered != d.Expected || d.Shortfall != 0 {
		t.Fatalf("downstream delivered %d of %d (shortfall %d)", d.Delivered, d.Expected, d.Shortfall)
	}
	if d.Latency.Count != d.Delivered || d.Latency.P50 <= 0 {
		t.Fatalf("latency histogram holds %d samples (p50 %s) for %d deliveries", d.Latency.Count, d.Latency.P50, d.Delivered)
	}
	// Measured from the moment each frame was due, so it can only be the later of the two.
	if d.ScheduledLatency.Count != d.Delivered || d.ScheduledLatency.P50 < d.Latency.P50 {
		t.Fatalf("scheduled latency %+v against send latency %+v", d.ScheduledLatency, d.Latency)
	}
	u := result.Upstream
	if u.FramesSent == 0 || u.Delivered != u.Expected {
		t.Fatalf("upstream delivered %d of %d (sent %d)", u.Delivered, u.Expected, u.FramesSent)
	}
	if result.Disconnects != 0 || result.SendErrors != 0 {
		t.Fatalf("disconnects %d, send errors %d: %v", result.Disconnects, result.SendErrors, result.DisconnectSamples)
	}
	if !result.Passed {
		t.Fatalf("a clean run was judged a failure: %v", result.Failures)
	}
}

// The oracle has to be able to say no. A relay whose lattice admits nobody -- every viewer's join
// denied -- must come back as a failed run with nothing delivered, not as a vacuous pass.
func TestARunAgainstARelayThatDeniesTheJoinsFails(t *testing.T) {
	identity, err := NewIdentity()
	if err != nil {
		t.Fatal(err)
	}
	scenario := smallScenario()
	// A relay built from a fixture with no shares: every session.join is refused.
	unshared := scenario
	unshared.ViewersPerSession = 0
	target := inProcessRelay(t, identity, unshared)

	result, err := Run(context.Background(), target, identity, scenario, DefaultThresholds, nil)
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	if result.Passed {
		t.Fatal("a run in which every join was denied passed")
	}
	if result.Connect.Failed != scenario.Viewers() {
		t.Fatalf("failed connections %d, want every viewer (%d): %v", result.Connect.Failed, scenario.Viewers(), result.Connect.ErrorSamples)
	}
	if result.Downstream.Delivered != 0 {
		t.Fatalf("delivered %d frames to viewers the relay refused", result.Downstream.Delivered)
	}
}

func TestHistogramQuantilesAreWithinTheirBucket(t *testing.T) {
	var h Histogram
	for i := 1; i <= 10000; i++ {
		h.Record(time.Duration(i) * time.Microsecond)
	}
	for _, c := range []struct {
		q    float64
		want time.Duration
	}{{0.5, 5 * time.Millisecond}, {0.99, 9900 * time.Microsecond}, {0.999, 9990 * time.Microsecond}} {
		got := h.Quantile(c.q)
		if diff := float64(got-c.want) / float64(c.want); diff > 0.035 || diff < -0.035 {
			t.Errorf("q%.3f = %s, want %s within 3.5%%", c.q, got, c.want)
		}
	}
	if h.Max() != 10*time.Millisecond || h.Quantile(1) != 10*time.Millisecond {
		t.Errorf("max %s, q1 %s, want exactly 10ms", h.Max(), h.Quantile(1))
	}
	var merged Histogram
	merged.Merge(&h)
	merged.Merge(&h)
	if merged.Count() != 20000 || merged.Quantile(0.5) != h.Quantile(0.5) {
		t.Errorf("merge: count %d p50 %s", merged.Count(), merged.Quantile(0.5))
	}
	for v := uint64(0); v < 1<<20; v += 7 {
		lower, width := histBounds(histBucket(v))
		if v < lower || v >= lower+width {
			t.Fatalf("value %d outside its bucket [%d, %d)", v, lower, lower+width)
		}
	}
}

func TestParseCPUTime(t *testing.T) {
	for in, want := range map[string]float64{
		"0:01.50": 1.5, "12:03.25": 723.25, "1:02:03.00": 3723, "2-00:00:01": 172801, "00:00:07": 7,
	} {
		got, err := parseCPUTime(in)
		if err != nil || got != want {
			t.Errorf("parseCPUTime(%q) = %v, %v; want %v", in, got, err, want)
		}
	}
}

func TestParseSizes(t *testing.T) {
	sizes, err := ParseSizes("512:70, 4096:25,65536")
	if err != nil {
		t.Fatal(err)
	}
	if FormatSizes(sizes) != "512:70,4096:25,65536:1" {
		t.Fatalf("got %s", FormatSizes(sizes))
	}
	for _, bad := range []string{"", "x", "0:1", "10:0", "10:-1"} {
		if _, err := ParseSizes(bad); err == nil {
			t.Errorf("ParseSizes(%q) accepted", bad)
		}
	}
}
