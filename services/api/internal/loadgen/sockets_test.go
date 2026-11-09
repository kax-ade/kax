package loadgen

import (
	"context"
	"io"
	"log/slog"
	"math"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
	"github.com/AlayaGear/gear-cadre/services/api/internal/relay"
)

// capRelay starts the real relay over the socket-cap fixture with the given caps, trust posture
// and handshake deadline -- what cmd/cadre-loadgen's `sockets` command gives a spawned cadre-relay,
// minus the process boundary.
func capRelay(t *testing.T, identity *Identity, scenario SocketCapScenario, trust ratelimit.Trust) Target {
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
		Logger:           slog.New(slog.NewTextHandler(io.Discard, nil)),
		HandshakeTimeout: scenario.HandshakeTimeout,
		Sockets:          relay.SocketLimits{PendingPerClient: scenario.PendingPerClient, PerClient: scenario.PerClient, Total: scenario.Total},
		RateLimit:        relay.RateLimit{Trust: trust},
	})
	if err != nil {
		t.Fatalf("server: %v", err)
	}
	httpServer := httptest.NewServer(server.Handler(relay.NewHealthReporter(relay.HealthConfig{}), nil, nil))
	t.Cleanup(httpServer.Close)
	return Target{URL: "ws" + strings.TrimPrefix(httpServer.URL, "http") + relay.Path, InProcess: true}
}

// Small caps and a short handshake deadline, so the whole run -- three bounds, the hold, the
// relay reclaiming the anonymous sockets -- takes a few seconds.
func smallCapScenario() SocketCapScenario {
	return SocketCapScenario{
		PendingPerClient: 8, PerClient: 24, Total: 64,
		HandshakeTimeout: 1500 * time.Millisecond, Hold: 500 * time.Millisecond,
		Extra: 5, DialConcurrency: 16, WitnessRate: 50,
	}
}

// The #747 acceptance item, against the real relay: one address's anonymous sockets stop at the
// unauthenticated cap, an address's sockets stop at the per-address cap, the node stops at its
// total -- each admitting exactly its cap, refusing the rest with a well-formed 429/503, holding
// what it admitted -- and the witness's authenticated traffic is delivered throughout.
func TestSocketCapRunHoldsEveryBoundAgainstTheRealRelay(t *testing.T) {
	identity, err := NewIdentity()
	if err != nil {
		t.Fatal(err)
	}
	scenario := smallCapScenario()
	target := capRelay(t, identity, scenario, 1)

	result, err := SocketCapRun(context.Background(), target, identity, scenario, t.Logf)
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	var report strings.Builder
	result.WriteText(&report)
	t.Log("\n" + report.String())
	if !result.Passed {
		t.Fatalf("the run failed against a correct relay: %v", result.Failures)
	}
	if len(result.Phases) != 3 {
		t.Fatalf("%d phases, want 3", len(result.Phases))
	}
	for i, want := range []struct {
		bound    string
		accepted int
	}{{BoundPending, 8}, {BoundPerClient, 24}, {BoundNode, 64 - 3 - 24}} {
		p := result.Phases[i]
		if p.Bound != want.bound || p.Accepted != want.accepted || p.Refused != scenario.Extra {
			t.Errorf("phase %q: bound %s admitted %d refused %d; want %s, %d, %d", p.Name, p.Bound, p.Accepted, p.Refused, want.bound, want.accepted, scenario.Extra)
		}
	}
	if result.Witness.Sent == 0 || result.Witness.Delivered != result.Witness.Sent {
		t.Fatalf("witness delivered %d of %d", result.Witness.Delivered, result.Witness.Sent)
	}
	if result.PeakSockets < scenario.Total-1 {
		t.Fatalf("the harness never held the node full: peak %d of %d", result.PeakSockets, scenario.Total)
	}
}

// The oracle has to be able to say no. Pointed at a relay with caps looser than the ones it was
// told to expect, the run must fail its counts rather than pass -- here, a relay admitting twice
// the unauthenticated sockets it should.
func TestSocketCapRunFailsAgainstARelayWithLooserCaps(t *testing.T) {
	identity, err := NewIdentity()
	if err != nil {
		t.Fatal(err)
	}
	scenario := smallCapScenario()
	loose := scenario
	loose.PendingPerClient = 2 * scenario.PendingPerClient
	target := capRelay(t, identity, loose, 1)

	result, err := SocketCapRun(context.Background(), target, identity, scenario, nil)
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	if result.Passed {
		t.Fatal("a relay admitting twice the unauthenticated cap passed")
	}
	if p := result.Phases[0]; p.Accepted <= scenario.PendingPerClient {
		t.Fatalf("admitted %d unauthenticated sockets, want more than the expected cap %d", p.Accepted, scenario.PendingPerClient)
	}
}

// A relay that trusts no proxy attributes every dial to the loopback peer, so the harness's
// addresses collapse into one. That must fail the run, not pass it on one address's counts.
func TestSocketCapRunFailsWhenTheRelayIgnoresTheForwardedAddress(t *testing.T) {
	identity, err := NewIdentity()
	if err != nil {
		t.Fatal(err)
	}
	scenario := smallCapScenario()
	target := capRelay(t, identity, scenario, ratelimit.TrustNoProxy)

	result, err := SocketCapRun(context.Background(), target, identity, scenario, nil)
	if err != nil {
		// The witness itself may be refused once everything shares one address; either is a no.
		return
	}
	if result.Passed {
		t.Fatal("a run in which every address was one address passed")
	}
}

func TestSocketCapScenarioValidation(t *testing.T) {
	if err := smallCapScenario().Validate(); err != nil {
		t.Fatalf("the test scenario is invalid: %v", err)
	}
	for name, mutate := range map[string]func(*SocketCapScenario){
		"no extra":                   func(s *SocketCapScenario) { s.Extra = 0 },
		"hold past the deadline":     func(s *SocketCapScenario) { s.Hold = s.HandshakeTimeout },
		"no room for the node fill":  func(s *SocketCapScenario) { s.Total = s.PerClient + 3 },
		"no witness traffic":         func(s *SocketCapScenario) { s.WitnessRate = 0 },
		"a witness rate past 1000/s": func(s *SocketCapScenario) { s.WitnessRate = 2e9 },
		"a NaN witness rate":         func(s *SocketCapScenario) { s.WitnessRate = math.NaN() },
		"indistinguishable bounds":   func(s *SocketCapScenario) { s.PendingPerClient = s.PerClient },
		"a defaulted pending bound clamped onto the per-address one": func(s *SocketCapScenario) {
			s.PendingPerClient, s.PerClient = 0, 24
		},
		"negative cap": func(s *SocketCapScenario) { s.PerClient = -1 },
	} {
		s := smallCapScenario()
		mutate(&s)
		if err := s.Validate(); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	// The defaults are the relay's own, and they validate.
	defaults := SocketCapScenario{Extra: 1, Hold: time.Second, DialConcurrency: 1, WitnessRate: 1}
	if err := defaults.Validate(); err != nil {
		t.Fatalf("the relay's defaults: %v", err)
	}
	if l := defaults.Limits(); l.PendingPerClient != relay.DefaultMaxPendingSocketsPerClient ||
		l.PerClient != relay.DefaultMaxSocketsPerClient || l.Total != relay.DefaultMaxSockets {
		t.Fatalf("defaults %+v", l)
	}
}
