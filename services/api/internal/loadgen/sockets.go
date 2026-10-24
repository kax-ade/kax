package loadgen

// # The socket-cap run (#747, #992 §2)
//
// The fan-out run measures what the relay costs; this one checks what it refuses. relay's
// sockets.go bounds the WebSocket ingress three ways -- unauthenticated sockets per client address,
// all sockets per client address, and all sockets on the node -- and #747's acceptance asks for a
// load test showing that one anonymous address cannot get past them. SocketCapRun opens and holds
// sockets against a real relay until each bound refuses, and checks four things about it:
//
//  1. **Each bound admits exactly its cap.** Attempts are fired concurrently, past the cap, so a
//     limiter that counted under a race would admit more than it should and fail the count.
//  2. **What was admitted is held**, and **what was refused is refused cleanly**: an HTTP status
//     naming the bound (429 for the per-address bounds, 503 for the node's), a Retry-After, and the
//     relay's JSON error body -- never a reset, a hang, or an upgrade that is accepted and then
//     dropped.
//  3. **Authenticated traffic keeps flowing** throughout: a witness machine streams frames to a
//     witness viewer from before the first flood until after the last, and every frame must arrive.
//  4. **The counts come back down.** Unauthenticated sockets are closed by the relay at its
//     handshake deadline (4408) and their address can connect again; once the authenticated fill
//     is closed, the node admits a socket again.
//
// # One address, and the others
//
// Every dial carries an `X-Forwarded-For`, and the relay under test trusts one hop of it
// (TRUST_PROXY=1, which is what deploy/docker-compose.yml runs behind Caddy). That is how one
// loopback harness can be many client addresses, and it is the production posture rather than a
// test-only one: the relay attributes a socket to the address Caddy appended. The addresses are
// from 198.18.0.0/15, the range RFC 2544 reserves for exactly this.
//
// A relay that trusts no proxy would attribute every dial to 127.0.0.1, so every phase would be
// one address and the node phase could not be told from the per-address one. The run would fail
// its counts rather than pass vacuously.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/AlayaGear/gear-cadre/services/api/internal/relay"
)

// SocketCapScenario is one socket-cap run.
type SocketCapScenario struct {
	// Limits are the caps the relay under test enforces. Zero fields are the relay's defaults, and
	// Limits() nests them the way the relay does.
	PendingPerClient int `json:"pendingPerClient"`
	PerClient        int `json:"perClient"`
	Total            int `json:"total"`
	// HandshakeTimeout is the relay's handshake deadline: how long it lets an unauthenticated
	// socket hold its slot. Zero is the protocol's relay.HandshakeTimeout.
	HandshakeTimeout time.Duration `json:"handshakeTimeoutNs"`
	// Extra is how many attempts each phase makes past its cap. Every one must be refused.
	Extra int `json:"extra"`
	// Hold is how long the admitted unauthenticated sockets are held before they are checked to be
	// still open. It must end inside HandshakeTimeout, after which the relay closes them by design.
	Hold time.Duration `json:"holdNs"`
	// DialConcurrency bounds the dials in flight at once.
	DialConcurrency int `json:"dialConcurrency"`
	// WitnessRate is the witness machine's frames per second into its session.
	WitnessRate float64 `json:"witnessRatePerSec"`
}

// Limits is the relay-side SocketLimits this scenario expects, defaulted and nested as the relay
// nests them.
func (s SocketCapScenario) Limits() relay.SocketLimits {
	return relay.SocketLimits{PendingPerClient: s.PendingPerClient, PerClient: s.PerClient, Total: s.Total}.WithDefaults()
}

// handshakeTimeout is HandshakeTimeout, defaulted.
func (s SocketCapScenario) handshakeTimeout() time.Duration {
	if s.HandshakeTimeout > 0 {
		return s.HandshakeTimeout
	}
	return relay.HandshakeTimeout
}

// heldBeforeNodePhase is how many sockets the run holds when the node phase starts: the witness
// machine and viewer, the login from a second address during the flood, and the per-address fill.
func (s SocketCapScenario) heldBeforeNodePhase() int { return 3 + s.Limits().PerClient }

// Validate refuses a scenario that cannot be run as written.
func (s SocketCapScenario) Validate() error {
	var problems []string
	if s.PendingPerClient < 0 || s.PerClient < 0 || s.Total < 0 {
		problems = append(problems, "caps cannot be negative (zero is the relay's default)")
	}
	limits := s.Limits()
	if limits.Total <= s.heldBeforeNodePhase() {
		problems = append(problems, fmt.Sprintf(
			"the node cap (%d) must exceed the per-address cap plus the run's three other sockets (%d), or the node phase has no room to fill",
			limits.Total, s.heldBeforeNodePhase()))
	}
	if s.Extra < 1 {
		problems = append(problems, "extra must be at least 1: a phase with nothing past its cap shows no refusal")
	}
	if s.Hold <= 0 || s.Hold >= s.handshakeTimeout() {
		problems = append(problems, fmt.Sprintf("hold must be positive and shorter than the handshake deadline (%s)", s.handshakeTimeout()))
	}
	if s.DialConcurrency < 1 {
		problems = append(problems, "dial concurrency must be at least 1")
	}
	// The bounds have to be distinguishable: at a shared value the relay checks the outer bound
	// first, so the unauthenticated phase would be refused by the per-address one.
	if limits.PendingPerClient >= limits.PerClient {
		problems = append(problems, fmt.Sprintf("the unauthenticated cap (%d) must be below the per-address cap (%d), or the two bounds cannot be told apart",
			limits.PendingPerClient, limits.PerClient))
	}
	// Bounded both ways: the full-node window is five witness intervals, and the ticker needs a
	// positive interval.
	if !(s.WitnessRate >= 1 && s.WitnessRate <= 1000) {
		problems = append(problems, "witness rate must be between 1 and 1000 frames per second")
	}
	if len(problems) > 0 {
		return errors.New("loadgen: " + strings.Join(problems, "; "))
	}
	return nil
}

// The ids the socket-cap fixture spells.
const (
	capMachineID = "lg-cap-m"
	capOwnerID   = "lg-cap-owner"
	capSessionID = "lg-cap-s"
	capViewerID  = "lg-cap-viewer"
	capLoginID   = "lg-cap-login"
)

func capFillID(i int) string { return fmt.Sprintf("lg-cap-u%06d", i) }

// fillUsers is how many distinct fill users the fixture holds: one per authenticated fill socket,
// so no user's presence fans out to thousands of its own sockets (which would measure presence,
// not the cap).
func (s SocketCapScenario) fillUsers() int { return s.Limits().Total + 2*s.Extra }

// Fixture is the authorization document a relay under this run needs: one shared machine with one
// running session and one observer (the witness), a user for the second-address login, and the
// fill users, who are granted nothing.
func (s SocketCapScenario) Fixture() relay.Fixture {
	fixture := relay.Fixture{
		Machines: []relay.FixtureMachine{{ID: capMachineID, OwnerUserID: capOwnerID, Name: capMachineID, Shared: true}},
		Sessions: []relay.FixtureSession{{ID: capSessionID, MachineID: capMachineID, State: "running", Status: "working"}},
		Shares:   []relay.FixtureShare{{MachineID: capMachineID, UserID: capViewerID, Role: relay.ShareObserver}},
	}
	for _, id := range []string{capOwnerID, capViewerID, capLoginID} {
		fixture.Users = append(fixture.Users, relay.FixtureUser{ID: id, DisplayName: id})
	}
	for i := 0; i < s.fillUsers(); i++ {
		fixture.Users = append(fixture.Users, relay.FixtureUser{ID: capFillID(i), DisplayName: capFillID(i)})
	}
	return fixture
}

// capAddress is the n-th client address, from RFC 2544's benchmarking range 198.18.0.0/15.
func capAddress(n int) string { return fmt.Sprintf("198.18.%d.%d", (n+1)/256, (n+1)%256) }

// The bounds, as the relay names them in its refusal (sockets.go refuseSocket).
const (
	BoundPending   = "unauthenticated-per-address"
	BoundPerClient = "per-address"
	BoundNode      = "node"
)

// CapPhase is one bound under load.
type CapPhase struct {
	Name string `json:"name"`
	// Bound is the bound that must refuse what this phase sends past its cap.
	Bound string `json:"bound"`
	// Authenticated says the phase's sockets completed `hello`; otherwise they never sent a byte.
	Authenticated bool `json:"authenticated"`
	Addresses     int  `json:"addresses"`
	Attempted     int  `json:"attempted"`
	Expected      int  `json:"expectedAccepted"`
	Accepted      int  `json:"accepted"`
	// Refused counts refusals from the expected bound with a well-formed response.
	Refused int `json:"refused"`
	// WrongBound counts refusals that named a different bound, by the bound they named.
	WrongBound map[string]int `json:"wrongBound,omitempty"`
	// Malformed counts refusals missing a Retry-After or the JSON body.
	Malformed int `json:"malformed"`
	// Errors counts dials that ended without an HTTP answer (reset, timeout), and admitted sockets
	// whose handshake failed.
	Errors int `json:"errors"`
	// RetryAfter is the Retry-After the refusals carried, in seconds (the first seen).
	RetryAfter int           `json:"retryAfterSeconds,omitempty"`
	Duration   time.Duration `json:"durationNs"`
	Samples    []string      `json:"samples,omitempty"`
	// WitnessDelivered is how many witness frames arrived while the phase ran.
	WitnessDelivered uint64 `json:"witnessDelivered"`
}

// CapCheck is one yes/no fact the run establishes.
type CapCheck struct {
	Name   string `json:"name"`
	Passed bool   `json:"passed"`
	Detail string `json:"detail"`
}

// WitnessResult is the authenticated traffic that ran alongside every phase.
type WitnessResult struct {
	Sent      uint64 `json:"sent"`
	Delivered uint64 `json:"delivered"`
	// Delivered counts distinct frames; Duplicates and Unknown are deliveries of a frame already
	// received, or of one never sent.
	Duplicates  uint64   `json:"duplicates"`
	Unknown     uint64   `json:"unknown"`
	SendErrors  uint64   `json:"sendErrors"`
	Latency     Summary  `json:"latency"`
	Disconnects int      `json:"disconnects"`
	Samples     []string `json:"samples,omitempty"`
}

// SocketCapResult is one socket-cap run.
type SocketCapResult struct {
	Scenario  SocketCapScenario  `json:"scenario"`
	Limits    relay.SocketLimits `json:"limits"`
	StartedAt time.Time          `json:"startedAt"`
	Duration  time.Duration      `json:"durationNs"`
	HostCPUs  int                `json:"hostCpus"`
	Phases    []CapPhase         `json:"phases"`
	Checks    []CapCheck         `json:"checks"`
	Witness   WitnessResult      `json:"witness"`
	// PeakSockets is the most sockets the harness held at once.
	PeakSockets int      `json:"peakSockets"`
	Failures    []string `json:"failures"`
	Passed      bool     `json:"passed"`
}

func (r *SocketCapResult) check(name string, passed bool, format string, args ...any) {
	detail := fmt.Sprintf(format, args...)
	r.Checks = append(r.Checks, CapCheck{Name: name, Passed: passed, Detail: detail})
	if !passed {
		r.Failures = append(r.Failures, name+": "+detail)
	}
}

// heldSocket is one admitted socket and the reader that notices when the relay closes it.
type heldSocket struct {
	socket   *websocket.Conn
	opened   time.Time
	done     chan struct{}
	closedBy websocket.StatusCode
	closeErr error
	closedAt time.Time
	// closing is set before the harness closes the socket itself, so that close is not read as the
	// relay dropping it.
	closing atomic.Bool
}

func (h *heldSocket) watch(ctx context.Context) {
	go func() {
		defer close(h.done)
		for {
			_, reader, err := h.socket.Reader(ctx)
			if err != nil {
				h.closedBy, h.closeErr, h.closedAt = websocket.CloseStatus(err), err, time.Now()
				return
			}
			if _, err := io.Copy(io.Discard, reader); err != nil {
				h.closedBy, h.closeErr, h.closedAt = websocket.CloseStatus(err), err, time.Now()
				return
			}
		}
	}()
}

func (h *heldSocket) open() bool {
	select {
	case <-h.done:
		return false
	default:
		return true
	}
}

// dialOutcome is one dial: an admitted socket, or a refusal and what it said.
type dialOutcome struct {
	socket     *websocket.Conn
	status     int
	bound      string
	retryAfter int
	wellFormed bool
	err        error
}

// refusalBody is the `{statusCode, error, message}` a refused upgrade carries.
type refusalBody struct {
	StatusCode int    `json:"statusCode"`
	Error      string `json:"error"`
	Message    string `json:"message"`
}

// boundOf names the bound a refusal came from, from its status and message.
func boundOf(status int, message string) string {
	switch {
	case status == http.StatusServiceUnavailable:
		return BoundNode
	case status == http.StatusTooManyRequests && strings.Contains(message, "unauthenticated"):
		return BoundPending
	case status == http.StatusTooManyRequests:
		return BoundPerClient
	}
	return fmt.Sprintf("HTTP %d", status)
}

type capHarness struct {
	ctx      context.Context
	target   Target
	identity *Identity
	scenario SocketCapScenario
	client   *http.Client
	held     atomic.Int64
	peak     atomic.Int64
	nextFill atomic.Int64
}

// dial opens one socket from address, sending nothing on it.
func (h *capHarness) dial(address string) dialOutcome {
	ctx, cancel := context.WithTimeout(h.ctx, 30*time.Second)
	defer cancel()
	header := http.Header{}
	header.Set("X-Forwarded-For", address)
	socket, resp, err := websocket.Dial(ctx, h.target.URL, &websocket.DialOptions{HTTPClient: h.client, HTTPHeader: header})
	if err == nil {
		socket.SetReadLimit(relay.MaxMessageBytes)
		for n, peak := h.held.Add(1), h.peak.Load(); n > peak && !h.peak.CompareAndSwap(peak, n); peak = h.peak.Load() {
		}
		return dialOutcome{socket: socket}
	}
	if resp == nil {
		return dialOutcome{err: err}
	}
	out := dialOutcome{status: resp.StatusCode}
	var body refusalBody
	raw, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	bodyOK := json.Unmarshal(raw, &body) == nil && body.StatusCode == resp.StatusCode && body.Message != ""
	out.bound = boundOf(resp.StatusCode, body.Message)
	retry, retryErr := strconv.Atoi(resp.Header.Get("Retry-After"))
	out.retryAfter = retry
	out.wellFormed = bodyOK && retryErr == nil && retry > 0
	if !out.wellFormed {
		out.err = fmt.Errorf("refusal %d without a well-formed body or Retry-After (body %q, Retry-After %q)",
			resp.StatusCode, raw, resp.Header.Get("Retry-After"))
	}
	return out
}

// login runs `hello` on an admitted socket as a fill user, or as id when given.
func (h *capHarness) login(socket *websocket.Conn, id string) error {
	if id == "" {
		id = capFillID(int(h.nextFill.Add(1) - 1))
	}
	ctx, cancel := context.WithTimeout(h.ctx, 30*time.Second)
	defer cancel()
	p := &peer{kind: kindOutsider, id: id, socket: socket}
	return p.handshake(ctx, h.identity)
}

func (h *capHarness) hold(socket *websocket.Conn) *heldSocket {
	held := &heldSocket{socket: socket, opened: time.Now(), done: make(chan struct{})}
	held.watch(h.ctx)
	return held
}

// release closes held sockets from the harness side, concurrently, and waits for their readers.
func (h *capHarness) release(sockets []*heldSocket) {
	sem := make(chan struct{}, 256)
	var wg sync.WaitGroup
	for _, s := range sockets {
		s.closing.Store(true)
		sem <- struct{}{}
		wg.Add(1)
		go func(s *heldSocket) {
			defer wg.Done()
			defer func() { <-sem }()
			_ = s.socket.Close(websocket.StatusNormalClosure, "")
			<-s.done
			h.held.Add(-1)
		}(s)
	}
	wg.Wait()
}

// phase fires attempts dials across addresses (round-robin is not used: each address gets a
// contiguous share no larger than perAddress), logging in on each admitted socket when
// authenticated, and tallies the outcome against bound.
func (h *capHarness) phase(name, bound string, authenticated bool, addresses []string, perAddress []int, expected int, witness *witness) (CapPhase, []*heldSocket) {
	result := CapPhase{Name: name, Bound: bound, Authenticated: authenticated, Addresses: len(addresses), Expected: expected, WrongBound: map[string]int{}}
	samples := newSampleSet(5)
	began := time.Now()
	witnessBefore := witness.delivered.Load()

	// An authenticated socket is pending until its `hello` is admitted, so too many in flight from
	// one address would trip the unauthenticated bound instead of the one under test.
	concurrency := h.scenario.DialConcurrency
	if authenticated {
		concurrency = min(concurrency, max(1, h.scenario.Limits().PendingPerClient/2))
	}
	var (
		mu   sync.Mutex
		held []*heldSocket
		wg   sync.WaitGroup
	)
	global := make(chan struct{}, h.scenario.DialConcurrency)
	for a, address := range addresses {
		local := make(chan struct{}, concurrency)
		for i := 0; i < perAddress[a]; i++ {
			result.Attempted++
			global <- struct{}{}
			local <- struct{}{}
			wg.Add(1)
			go func(address string) {
				defer wg.Done()
				defer func() { <-local; <-global }()
				out := h.dial(address)
				if out.socket != nil && authenticated {
					if err := h.login(out.socket, ""); err != nil {
						_ = out.socket.CloseNow()
						h.held.Add(-1)
						out = dialOutcome{err: fmt.Errorf("admitted, then hello failed: %w", err)}
					}
				}
				mu.Lock()
				defer mu.Unlock()
				switch {
				case out.socket != nil:
					result.Accepted++
					held = append(held, h.hold(out.socket))
				case out.status == 0:
					result.Errors++
					samples.add(out.err.Error())
				case !out.wellFormed:
					result.Malformed++
					samples.add(out.err.Error())
				case out.bound != bound:
					result.WrongBound[out.bound]++
					samples.add(fmt.Sprintf("refused by %s, expected %s", out.bound, bound))
				default:
					result.Refused++
					if result.RetryAfter == 0 {
						result.RetryAfter = out.retryAfter
					}
				}
			}(address)
		}
	}
	wg.Wait()
	result.Duration = time.Since(began)
	result.Samples = samples.list()
	result.WitnessDelivered = witness.delivered.Load() - witnessBefore
	if len(result.WrongBound) == 0 {
		result.WrongBound = nil
	}
	return result, held
}

// judgePhase records the checks one phase must pass.
func (r *SocketCapResult) judgePhase(p CapPhase) {
	r.Phases = append(r.Phases, p)
	r.check(p.Name+": admits exactly the cap", p.Accepted == p.Expected,
		"%d of %d attempts admitted, cap %d", p.Accepted, p.Attempted, p.Expected)
	refusals := p.Attempted - p.Expected
	r.check(p.Name+": refuses the rest at the "+p.Bound+" bound, cleanly", p.Refused == refusals && p.Malformed == 0 && p.Errors == 0 && len(p.WrongBound) == 0,
		"%d of %d refused by %s with status, Retry-After %ds and body; %d by another bound %v, %d malformed, %d errors %v",
		p.Refused, refusals, p.Bound, p.RetryAfter, sum(p.WrongBound), p.WrongBound, p.Malformed, p.Errors, p.Samples)
}

func sum(m map[string]int) int {
	total := 0
	for _, v := range m {
		total += v
	}
	return total
}

// expectOne dials once from address and checks the answer: admitted (bound "") or refused by
// bound. An admitted socket is logged in when login is set, and returned held; otherwise closed.
func (h *capHarness) expectOne(r *SocketCapResult, name, address, bound string, login bool) *heldSocket {
	out := h.dial(address)
	if bound == "" {
		if out.socket == nil {
			r.check(name, false, "refused (%d, %s): %v", out.status, out.bound, out.err)
			return nil
		}
		if login {
			if err := h.login(out.socket, capLoginID); err != nil {
				_ = out.socket.CloseNow()
				h.held.Add(-1)
				r.check(name, false, "admitted, then hello failed: %v", err)
				return nil
			}
			r.check(name, true, "admitted and authenticated")
			return h.hold(out.socket)
		}
		r.check(name, true, "admitted")
		_ = out.socket.CloseNow()
		h.held.Add(-1)
		return nil
	}
	if out.socket != nil {
		_ = out.socket.CloseNow()
		h.held.Add(-1)
		r.check(name, false, "admitted, but the %s bound should have refused it", bound)
		return nil
	}
	r.check(name, out.wellFormed && out.bound == bound, "HTTP %d, bound %s, Retry-After %ds (%v)", out.status, out.bound, out.retryAfter, out.err)
	return nil
}

// eventuallyAdmitted retries an admission check until it passes or budget runs out: a slot is given back
// when the relay's handler returns, which trails the close the harness observed by a scheduling
// delay.
func (h *capHarness) eventuallyAdmitted(address string, budget time.Duration) (time.Duration, dialOutcome) {
	began := time.Now()
	for {
		out := h.dial(address)
		if out.socket != nil {
			// A full close, so that by the time it returns the relay has answered it and is giving
			// the slot back -- the phase after this one counts the node's free slots exactly.
			_ = out.socket.Close(websocket.StatusNormalClosure, "")
			h.held.Add(-1)
			return time.Since(began), out
		}
		if time.Since(began) > budget || h.ctx.Err() != nil {
			return time.Since(began), out
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// SocketCapRun drives the socket-cap scenario against one relay, which must trust one hop of
// X-Forwarded-For and enforce scenario.Limits().
func SocketCapRun(ctx context.Context, target Target, identity *Identity, scenario SocketCapScenario, logf func(string, ...any)) (*SocketCapResult, error) {
	if err := scenario.Validate(); err != nil {
		return nil, err
	}
	if logf == nil {
		logf = func(string, ...any) {}
	}
	limits := scenario.Limits()
	result := &SocketCapResult{Scenario: scenario, Limits: limits, StartedAt: time.Now(), HostCPUs: runtime.NumCPU()}
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	h := &capHarness{
		ctx: runCtx, target: target, identity: identity, scenario: scenario,
		// No proxy, whatever the environment says, for the reason Run gives.
		client: &http.Client{Transport: &http.Transport{Proxy: nil}},
	}
	address := 0
	nextAddress := func() string { address++; return capAddress(address - 1) }

	// ---- the witness: authenticated traffic from before the first flood to after the last ----
	witnessAddress := nextAddress()
	logf("witness: machine and viewer from %s, %g frames/s", witnessAddress, scenario.WitnessRate)
	w, err := startWitness(runCtx, h, witnessAddress)
	if err != nil {
		return nil, fmt.Errorf("loadgen: the witness could not connect, so nothing else would mean anything: %w", err)
	}
	var everything []*heldSocket

	// ---- 1. unauthenticated sockets from one address ----
	flood := nextAddress()
	logf("unauthenticated: %d sockets from %s, cap %d", limits.PendingPerClient+scenario.Extra, flood, limits.PendingPerClient)
	pending, floodSockets := h.phase("unauthenticated per address", BoundPending, false,
		[]string{flood}, []int{limits.PendingPerClient + scenario.Extra}, limits.PendingPerClient, w)
	result.judgePhase(pending)
	// The bound counts upgrades, not intent: a login from the flooding address is refused too
	// (sockets.go says why: an office NAT reconnecting at once is what the default leaves room for).
	h.expectOne(result, "unauthenticated per address: any new socket from the flooding address is refused, a login included", flood, BoundPending, false)
	// ...while every other address is unaffected.
	if login := h.expectOne(result, "unauthenticated per address: a login from another address succeeds during the flood", nextAddress(), "", true); login != nil {
		everything = append(everything, login)
	}

	// Measured from the oldest admission, not from now: the probes above already spent part of each
	// socket's handshake lifetime.
	oldest := time.Now()
	for _, s := range floodSockets {
		if s.opened.Before(oldest) {
			oldest = s.opened
		}
	}
	logf("holding %d unauthenticated sockets for %s", len(floodSockets), scenario.Hold)
	holdFrom := w.delivered.Load()
	if !sleepUntil(runCtx, oldest.Add(scenario.Hold)) {
		return nil, runCtx.Err()
	}
	stillOpen := 0
	for _, s := range floodSockets {
		if s.open() {
			stillOpen++
		}
	}
	checkedAt := time.Since(oldest)
	if checkedAt >= scenario.handshakeTimeout() {
		// The relay is entitled to have closed them by now; a shortfall would be the harness's.
		result.check("unauthenticated per address: admitted sockets are held", false,
			"the harness checked %s after the oldest admission, past the %s deadline; lower -hold", checkedAt.Round(time.Millisecond), scenario.handshakeTimeout())
	} else {
		result.check("unauthenticated per address: admitted sockets are held", stillOpen == len(floodSockets),
			"%d of %d still open %s after the oldest was admitted", stillOpen, len(floodSockets), checkedAt.Round(time.Millisecond))
	}
	result.check("authenticated traffic is served while the unauthenticated cap is full", w.delivered.Load() > holdFrom,
		"%d witness frames delivered during the hold", w.delivered.Load()-holdFrom)

	// The relay reclaims them at its handshake deadline, with 4408, and the address can connect
	// again.
	deadline := scenario.handshakeTimeout() + relay.CloseDrainTimeout + 5*time.Second + 5*time.Second
	logf("waiting up to %s for the relay to close them at its %s handshake deadline", deadline.Round(time.Second), scenario.handshakeTimeout())
	reclaimed, early, wrongCode := 0, 0, 0
	// Closed rather than sent on, so that once it has expired every remaining socket sees it.
	expired := make(chan struct{})
	expiry := time.AfterFunc(deadline, func() { close(expired) })
	defer expiry.Stop()
	for _, s := range floodSockets {
		select {
		case <-s.done:
		case <-expired:
		case <-runCtx.Done():
			return nil, runCtx.Err()
		}
		if s.open() {
			continue
		}
		h.held.Add(-1)
		switch {
		case s.closedBy != relay.CloseHandshakeTimeout:
			wrongCode++
		case s.closedAt.Sub(s.opened) < scenario.handshakeTimeout()-100*time.Millisecond:
			early++
		default:
			reclaimed++
		}
	}
	result.check("unauthenticated per address: the relay closes them at its handshake deadline", reclaimed == len(floodSockets),
		"%d of %d closed with %d after %s; %d early, %d with another code, %d never",
		reclaimed, len(floodSockets), relay.CloseHandshakeTimeout, scenario.handshakeTimeout(), early, wrongCode,
		len(floodSockets)-reclaimed-early-wrongCode)
	took, out := h.eventuallyAdmitted(flood, 5*time.Second)
	result.check("unauthenticated per address: the address connects again once they are closed", out.socket != nil,
		"%s", describeAdmission(took, out))

	// ---- 2. all sockets from one address, authenticated ----
	fillAddress := nextAddress()
	logf("per address: %d authenticated sockets from %s, cap %d", limits.PerClient+scenario.Extra, fillAddress, limits.PerClient)
	perClient, fill := h.phase("all sockets per address", BoundPerClient, true,
		[]string{fillAddress}, []int{limits.PerClient + scenario.Extra}, limits.PerClient, w)
	result.judgePhase(perClient)
	everything = append(everything, fill...)
	h.expectOne(result, "all sockets per address: an unauthenticated socket from the full address is refused too", fillAddress, BoundPerClient, false)

	// ---- 3. all sockets on the node, from as many addresses as it takes ----
	room := limits.Total - (3 + len(fill))
	var nodeAddresses []string
	var shares []int
	for left := room + scenario.Extra; left > 0; left -= limits.PerClient {
		nodeAddresses = append(nodeAddresses, nextAddress())
		shares = append(shares, min(left, limits.PerClient))
	}
	logf("node: %d authenticated sockets from %d addresses, %d of the node's %d slots free", room+scenario.Extra, len(nodeAddresses), room, limits.Total)
	node, nodeFill := h.phase("all sockets on the node", BoundNode, true, nodeAddresses, shares, room, w)
	result.judgePhase(node)
	everything = append(everything, nodeFill...)
	fresh := nextAddress()
	h.expectOne(result, "all sockets on the node: an unauthenticated socket from a fresh address is refused", fresh, BoundNode, false)
	// Hold the node full for several witness intervals, and require frames inside that window: a
	// relay that stalled forwarding while full and caught up afterwards would pass the totals.
	fullFor := max(time.Second, time.Duration(5*float64(time.Second)/scenario.WitnessRate))
	fullFrom := w.delivered.Load()
	if !sleepUntil(runCtx, time.Now().Add(fullFor)) {
		return nil, runCtx.Err()
	}
	result.check("authenticated traffic is served while the node is full", w.delivered.Load() > fullFrom,
		"%d witness frames delivered in %s with every node slot taken", w.delivered.Load()-fullFrom, fullFor)

	// Everything admitted is still open: the relay did not make room by dropping anyone.
	dropped := 0
	for _, s := range everything {
		if !s.open() {
			dropped++
		}
	}
	result.check("authenticated sockets stay open at the caps", dropped == 0,
		"%d of %d authenticated sockets closed by the relay", dropped, len(everything))

	// ---- the gauge comes back down ----
	logf("releasing %d authenticated sockets", len(everything))
	h.release(everything)
	took, out = h.eventuallyAdmitted(fresh, 10*time.Second)
	result.check("the node admits sockets again once they are released", out.socket != nil,
		"%s", describeAdmission(took, out))

	result.Witness = w.stop()
	result.check("authenticated traffic is served throughout", result.Witness.Sent > 0 && result.Witness.Delivered == result.Witness.Sent &&
		result.Witness.Duplicates == 0 && result.Witness.Unknown == 0 && result.Witness.SendErrors == 0 && result.Witness.Disconnects == 0,
		"%d of %d witness frames delivered (p99 %s), %d duplicates, %d never sent, %d send errors, %d disconnects %v",
		result.Witness.Delivered, result.Witness.Sent, result.Witness.Latency.P99, result.Witness.Duplicates, result.Witness.Unknown,
		result.Witness.SendErrors, result.Witness.Disconnects, result.Witness.Samples)

	result.PeakSockets = int(h.peak.Load())
	result.Duration = time.Since(result.StartedAt)
	result.Passed = len(result.Failures) == 0
	return result, nil
}

func describeAdmission(took time.Duration, out dialOutcome) string {
	if out.socket != nil {
		return fmt.Sprintf("admitted after %s", took.Round(time.Millisecond))
	}
	return fmt.Sprintf("still refused after %s: HTTP %d, bound %s (%v)", took.Round(time.Millisecond), out.status, out.bound, out.err)
}

// ---- the witness ----

type witness struct {
	machine, viewer *websocket.Conn
	cancel          context.CancelFunc
	sent            atomic.Uint64
	delivered       atomic.Uint64
	sendErrors      atomic.Uint64
	senderDone      chan struct{}
	viewerDone      chan struct{}
	machineDone     chan struct{}

	halt chan struct{}

	mu         sync.Mutex
	latency    Histogram
	sentAt     map[uint64]int64 // sequence -> send time, for frames not yet received
	seen       map[uint64]bool
	duplicates uint64
	unknown    uint64
	stopping   atomic.Bool
	died       *sampleSet
	deaths     atomic.Int64
}

func startWitness(ctx context.Context, h *capHarness, address string) (*witness, error) {
	w := &witness{
		senderDone: make(chan struct{}), viewerDone: make(chan struct{}), machineDone: make(chan struct{}),
		halt: make(chan struct{}), died: newSampleSet(5), sentAt: map[uint64]int64{}, seen: map[uint64]bool{},
	}
	connect := func(kind peerKind, id string) (*websocket.Conn, error) {
		out := h.dial(address)
		if out.socket == nil {
			return nil, fmt.Errorf("%s: refused (%d %s): %v", id, out.status, out.bound, out.err)
		}
		dialCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		p := &peer{kind: kind, id: id, socket: out.socket}
		if err := p.handshake(dialCtx, h.identity); err != nil {
			_ = out.socket.CloseNow()
			return nil, fmt.Errorf("%s: %w", id, err)
		}
		return out.socket, nil
	}
	var err error
	if w.machine, err = connect(kindMachine, capMachineID); err != nil {
		return nil, err
	}
	if w.viewer, err = connect(kindViewer, capViewerID); err != nil {
		_ = w.machine.CloseNow()
		return nil, err
	}
	started := false
	defer func() {
		if !started {
			_ = w.viewer.CloseNow()
			_ = w.machine.CloseNow()
		}
	}()
	joinCtx, joinCancel := context.WithTimeout(ctx, 30*time.Second)
	defer joinCancel()
	if err := writeJSON(joinCtx, w.viewer, "room", "j", map[string]string{"type": relay.RoomSessionJoin, "sessionId": capSessionID}); err != nil {
		return nil, fmt.Errorf("join: %w", err)
	}
	for {
		envelope, err := readEnvelope(joinCtx, w.viewer)
		if err != nil {
			return nil, fmt.Errorf("join: %w", err)
		}
		if envelope.Type != "ack" {
			continue
		}
		var ack struct {
			OK bool `json:"ok"`
		}
		if json.Unmarshal(envelope.Data, &ack) != nil || !ack.OK {
			return nil, errors.New("join: the relay denied session.join")
		}
		break
	}

	started = true
	runCtx, cancel := context.WithCancel(ctx)
	w.cancel = cancel
	go w.read(runCtx, w.viewer, w.viewerDone, true)
	go w.read(runCtx, w.machine, w.machineDone, false)
	go w.send(runCtx, h.scenario.WitnessRate)
	return w, nil
}

func (w *witness) read(ctx context.Context, socket *websocket.Conn, done chan struct{}, viewer bool) {
	defer close(done)
	for {
		_, raw, err := socket.Read(ctx)
		if err != nil {
			if !w.stopping.Load() {
				w.deaths.Add(1)
				w.died.add(fmt.Sprintf("%v (close %v)", err, websocket.CloseStatus(err)))
			}
			return
		}
		if !viewer || !strings.HasPrefix(string(raw), string(framePrefix)) {
			continue
		}
		var frame struct {
			Data struct {
				Nonce string `json:"nonce"`
			} `json:"data"`
		}
		if json.Unmarshal(raw, &frame) != nil {
			continue
		}
		seq, err := strconv.ParseUint(frame.Data.Nonce, 10, 64)
		if err != nil {
			w.mu.Lock()
			w.unknown++
			w.mu.Unlock()
			continue
		}
		w.mu.Lock()
		sentAt, pending := w.sentAt[seq]
		switch {
		case pending:
			delete(w.sentAt, seq)
			w.seen[seq] = true
			w.latency.Record(time.Since(epoch.Add(time.Duration(sentAt))))
			w.delivered.Add(1)
		case w.seen[seq]:
			w.duplicates++
		default:
			w.unknown++
		}
		w.mu.Unlock()
	}
}

func (w *witness) send(ctx context.Context, rate float64) {
	defer close(w.senderDone)
	interval := time.Duration(float64(time.Second) / rate)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	ciphertext := strings.Repeat("A", 344) // 256 bytes, base64'd
	for seq := uint64(0); ; seq++ {
		select {
		case <-ctx.Done():
			return
		case <-w.halt:
			return
		case <-ticker.C:
		}
		frame := fmt.Sprintf(`{"type":"frame","data":{"type":"relay.frame","scope":"session","machineId":%q,"sessionId":%q,"nonce":"%d","ciphertext":%q}}`,
			capMachineID, capSessionID, seq, ciphertext)
		// Registered before the write, so a delivery racing the write's return is not "unknown".
		w.mu.Lock()
		w.sentAt[seq] = sinceEpoch(time.Now())
		w.mu.Unlock()
		writeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		err := w.machine.Write(writeCtx, websocket.MessageText, []byte(frame))
		cancel()
		if err != nil {
			w.mu.Lock()
			delete(w.sentAt, seq)
			w.mu.Unlock()
			if ctx.Err() == nil {
				w.sendErrors.Add(1)
			}
			continue
		}
		w.sent.Add(1)
	}
}

// stop ends the witness: the sender first, then a drain so frames in flight are counted rather
// than reported lost, then the sockets.
func (w *witness) stop() WitnessResult {
	w.stopping.Store(true)
	close(w.halt)
	<-w.senderDone
	drain := time.Now().Add(3 * time.Second)
	for w.delivered.Load() < w.sent.Load() && time.Now().Before(drain) {
		time.Sleep(20 * time.Millisecond)
	}
	_ = w.viewer.Close(websocket.StatusNormalClosure, "")
	_ = w.machine.Close(websocket.StatusNormalClosure, "")
	w.cancel()
	<-w.viewerDone
	<-w.machineDone
	w.mu.Lock()
	defer w.mu.Unlock()
	return WitnessResult{
		Sent: w.sent.Load(), Delivered: w.delivered.Load(), Duplicates: w.duplicates, Unknown: w.unknown,
		SendErrors: w.sendErrors.Load(),
		Latency:    w.latency.Summarize(), Disconnects: int(w.deaths.Load()), Samples: w.died.list(),
	}
}

// ---- the report ----

// WriteText prints the run for a person.
func (r *SocketCapResult) WriteText(out io.Writer) {
	verdict := "PASS"
	if !r.Passed {
		verdict = "FAIL"
	}
	fmt.Fprintf(out, "socket cap: %s in %s\n", verdict, r.Duration.Round(time.Millisecond))
	fmt.Fprintf(out, "  caps: %d unauthenticated per address, %d per address, %d on the node; handshake deadline %s\n",
		r.Limits.PendingPerClient, r.Limits.PerClient, r.Limits.Total, r.Scenario.handshakeTimeout())
	fmt.Fprintf(out, "  peak sockets held by the harness: %d\n", r.PeakSockets)
	fmt.Fprintf(out, "  %-28s %-28s %6s %9s %9s %8s %7s %6s %9s %8s\n",
		"phase", "bound", "addrs", "attempted", "admitted", "refused", "other", "Retry", "took", "witness")
	for _, p := range r.Phases {
		fmt.Fprintf(out, "  %-28s %-28s %6d %9d %9s %8d %7d %5ds %9s %8d\n",
			p.Name, p.Bound, p.Addresses, p.Attempted, fmt.Sprintf("%d/%d", p.Accepted, p.Expected), p.Refused,
			sum(p.WrongBound)+p.Malformed+p.Errors, p.RetryAfter, p.Duration.Round(time.Millisecond), p.WitnessDelivered)
	}
	fmt.Fprintf(out, "  witness: %d/%d frames delivered, p50 %s p99 %s max %s, %d disconnects\n",
		r.Witness.Delivered, r.Witness.Sent, r.Witness.Latency.P50, r.Witness.Latency.P99, r.Witness.Latency.Max, r.Witness.Disconnects)
	for _, c := range r.Checks {
		mark := "ok  "
		if !c.Passed {
			mark = "FAIL"
		}
		fmt.Fprintf(out, "  %s %s -- %s\n", mark, c.Name, c.Detail)
	}
}
