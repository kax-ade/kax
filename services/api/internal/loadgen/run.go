package loadgen

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	mathrand "math/rand/v2"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/AlayaGear/gear-cadre/services/api/internal/relay"
)

// Target is the relay a run drives.
type Target struct {
	// URL is the `/relay/v1` WebSocket endpoint, e.g. ws://127.0.0.1:8081/relay/v1.
	URL string
	// PID is the relay's process, sampled for CPU and RSS. Zero means the relay is not observable
	// from here (an in-process relay, or one on another host), and the report says so rather than
	// printing zeros.
	PID int
	// InProcess says the relay runs inside this process (the package's own tests), so the harness's
	// CPU and memory figures include the relay's.
	InProcess bool
	// Remote says the relay is on another host, so the host-CPU figures describe the harness's host
	// only and say nothing about whether the relay was starved.
	Remote bool
}

// Thresholds are what makes a run a failure. Correctness failures -- a misrouted frame, a frame
// reaching an outsider -- fail a run whatever these say.
type Thresholds struct {
	// MaxP99 is the downstream delivery p99 above which the run fails.
	MaxP99 time.Duration `json:"maxP99Ns"`
	// MaxLoss is the fraction of expected deliveries that may be missing.
	MaxLoss float64 `json:"maxLoss"`
	// MaxLateFraction is the fraction of sends that may start more than LateAfter behind schedule.
	MaxLateFraction float64 `json:"maxLateFraction"`
}

// DefaultThresholds: a terminal that streams with a quarter-second hiccup one frame in a hundred is
// the edge of usable, and no loss is tolerable beyond rounding.
var DefaultThresholds = Thresholds{MaxP99: 250 * time.Millisecond, MaxLoss: 0.001, MaxLateFraction: 0.01}

// A run is flagged as contended when less than ContendedIdle of the host was idle across the window
// *and* processes other than the relay and the harness used at least ContendedOthers of it. Both
// halves matter: a small box saturated by the relay and the harness alone is the relay's limit
// showing, not the host's interference, and must not be excused.
const (
	ContendedIdle   = 0.30
	ContendedOthers = 0.30
)

// epoch is this process's monotonic origin. Every time a frame carries is an offset from it, and
// both ends read it through the monotonic clock -- sender and receiver are one process. Wall-clock
// times would drift apart over a run (macOS slews the wall clock), and an earlier build that sent
// wall-clock due times recorded scheduled latency *below* send latency, which cannot happen.
var epoch = time.Now()

func sinceEpoch(t time.Time) int64 { return int64(t.Sub(epoch)) }

// LateAfter is how far behind its schedule a send must start to count as late.
const LateAfter = 100 * time.Millisecond

// Result is everything one run measured.
type Result struct {
	Scenario   Scenario   `json:"scenario"`
	SizeMix    string     `json:"sizeMix"`
	Thresholds Thresholds `json:"thresholds"`
	StartedAt  time.Time  `json:"startedAt"`
	// HostLoad is the host's load average when the run started and when it ended, with the host's
	// logical CPU count: a load above that count means the numbers below are the host's.
	HostLoadStart string `json:"hostLoadStart"`
	HostLoadEnd   string `json:"hostLoadEnd"`
	HostCPUs      int    `json:"hostCpus"`

	Connect    ConnectResult `json:"connect"`
	Downstream FlowResult    `json:"downstream"`
	Upstream   FlowResult    `json:"upstream"`

	// Misrouted counts frames a receiver got for a session (or machine) it is not attached to.
	Misrouted uint64 `json:"misrouted"`
	// OutsiderFrames counts frames delivered to a connection that joined nothing.
	OutsiderFrames uint64 `json:"outsiderFrames"`
	// Surplus counts deliveries beyond what a receiver should have had -- a duplicate, or a frame
	// the relay routed to a receiver it happened to fit. Checked per receiver, so one receiver's
	// surplus cannot cancel another's loss.
	Surplus uint64 `json:"surplus"`
	// ControlMessages counts everything else receivers saw: presence, registry events, acks.
	ControlMessages uint64 `json:"controlMessages"`
	// ControlByType splits ControlMessages by envelope type and receiver kind ("machine presence",
	// "viewer registry", ...). It is how a presence storm shows up: one `presence` per membership
	// change, addressed to the whole room and its uplink.
	ControlByType map[string]uint64 `json:"controlByType,omitempty"`
	// Disconnects are connections that died before the run closed them -- on this relay, most
	// likely a peer evicted because its 64-message outbound queue filled.
	Disconnects       int      `json:"disconnects"`
	DisconnectSamples []string `json:"disconnectSamples,omitempty"`
	// DisconnectTimeline counts disconnects by the second they happened in, relative to the start of
	// traffic (negative: during the connect phase). A steady trickle and a cliff are different
	// failures -- the second is one eviction causing the next.
	DisconnectTimeline map[int]int `json:"disconnectTimeline,omitempty"`
	// DisconnectsByKind splits Disconnects into machines, viewers and outsiders.
	DisconnectsByKind map[string]int `json:"disconnectsByKind,omitempty"`

	// SendLag is how far behind schedule each send started. A long tail here is either the relay
	// pushing back (a full TCP window on the uplink) or the harness running out of CPU; Harness
	// below says which is plausible.
	SendLag    Summary `json:"sendLag"`
	LateSends  uint64  `json:"lateSends"`
	SendErrors uint64  `json:"sendErrors"`
	// Unsent counts frames that were due inside the measured window and were never written: their
	// sender died, or was still behind when the drain ran out. They are neither expected nor late,
	// so without this count a stalled uplink would *lower* the loss it caused.
	Unsent uint64 `json:"unsent"`

	Relay   *ProcResult `json:"relay,omitempty"`
	Harness *ProcResult `json:"harness,omitempty"`

	Failures []string `json:"failures"`
	Passed   bool     `json:"passed"`
	// HostIdle is the fraction of the whole host's CPU that was idle across the measured window,
	// and OtherCores what processes other than the relay and the harness used in it (negative
	// readings from rounding are reported as zero). -1 when the host could not be measured.
	HostIdle   float64 `json:"hostIdle"`
	OtherCores float64 `json:"otherCores"`
	// HostContended is set when less than ContendedIdle of the host's CPU was idle across the window
	// and other processes took at least ContendedOthers of it: the relay and the harness may then have
	// been queueing for CPU behind other work, and a failure may be the host's rather than the
	// relay's. Caveats says so in words.
	HostContended bool `json:"hostContended"`
	// RelayRemote records Target.Remote.
	RelayRemote bool     `json:"relayRemote,omitempty"`
	Caveats     []string `json:"caveats,omitempty"`
}

// ConnectResult is the ramp.
type ConnectResult struct {
	Attempted int           `json:"attempted"`
	Succeeded int           `json:"succeeded"`
	Failed    int           `json:"failed"`
	Duration  time.Duration `json:"durationNs"`
	// Handshake is dial -> `ready`, including TCP, the upgrade, the token check and (for a machine)
	// the proof of possession.
	Handshake Summary `json:"handshake"`
	// Join is `session.join` -> its ack.
	Join         Summary  `json:"join"`
	ErrorSamples []string `json:"errorSamples,omitempty"`
}

// FlowResult is one direction of traffic over the measured window.
type FlowResult struct {
	FramesSent       uint64  `json:"framesSent"`
	Expected         uint64  `json:"expectedDeliveries"`
	Delivered        uint64  `json:"delivered"`
	LossRatio        float64 `json:"lossRatio"`
	FramesPerSec     float64 `json:"framesPerSec"`
	DeliveriesPerSec float64 `json:"deliveriesPerSec"`
	// BytesPerSec is delivered WebSocket payload bytes per second (the JSON envelope, not TCP).
	BytesPerSec float64 `json:"bytesPerSec"`
	// Latency is receive time minus the moment the frame was written.
	Latency Summary `json:"latency"`
	// ScheduledLatency is receive time minus the moment the frame was *due*. The two differ by the
	// time a sender spent behind schedule -- blocked on a full uplink, or not scheduled at all -- so
	// this is the figure that cannot hide backpressure (coordinated omission), and the one the p99
	// threshold is applied to.
	ScheduledLatency Summary `json:"scheduledLatency"`
	// Shortfall is the sum over receivers of deliveries they should have had and did not.
	Shortfall uint64 `json:"shortfall"`
}

// ProcResult is one process's cost.
type ProcResult struct {
	// BaselineRSS is before any connection; ConnectedRSS after every connection is up and before
	// traffic; PeakRSS the largest seen during the run.
	BaselineRSS  uint64 `json:"baselineRssBytes"`
	ConnectedRSS uint64 `json:"connectedRssBytes"`
	PeakRSS      uint64 `json:"peakRssBytes"`
	// PerConnectionBytes is (ConnectedRSS - BaselineRSS) / connections: the idle cost of a socket.
	PerConnectionBytes float64 `json:"perConnectionBytes"`
	// CPUCores is CPU seconds per wall second over the measured window.
	CPUCores float64 `json:"cpuCores"`
	// CPUMicrosPerDelivery is CPU time over the window divided by deliveries in both directions.
	CPUMicrosPerDelivery float64 `json:"cpuMicrosPerDelivery"`
	// GOMAXPROCS is the core cap the relay was started with; 0 is uncapped.
	GOMAXPROCS int    `json:"gomaxprocs,omitempty"`
	Note       string `json:"note,omitempty"`
}

type peerKind int

const (
	kindMachine peerKind = iota
	kindViewer
	kindOutsider
)

// peer is one connection. Every counter is owned by the peer's reader goroutine and read only
// after that goroutine has exited (readers.Wait), which is what makes plain fields safe.
type peer struct {
	kind    peerKind
	id      string
	machine int
	// session is the global session index a viewer joined; -1 otherwise.
	session int
	// viewer is the global viewer index; -1 otherwise.
	viewer int
	socket *websocket.Conn
	ack    chan bool

	latency   Histogram
	scheduled Histogram
	delivered uint64
	bytes     uint64
	misrouted uint64
	control   uint64
	byType    map[string]uint64
	died      error
	diedAt    time.Time
}

// Run drives one scenario against one relay.
func Run(ctx context.Context, target Target, identity *Identity, scenario Scenario, thresholds Thresholds, logf func(string, ...any)) (*Result, error) {
	if err := scenario.Validate(); err != nil {
		return nil, err
	}
	if logf == nil {
		logf = func(string, ...any) {}
	}
	result := &Result{
		Scenario: scenario, SizeMix: scenario.SizesLabel(), Thresholds: thresholds, StartedAt: time.Now(),
		HostLoadStart: LoadAverage(), HostCPUs: runtime.NumCPU(), RelayRemote: target.Remote,
	}

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	var relaySampler, selfSampler *Sampler
	var relayBase, selfBase ProcSample
	if target.PID > 0 {
		relaySampler = NewSampler(runCtx, target.PID, 500*time.Millisecond)
		relayBase, _ = relaySampler.Now()
	}
	selfSampler = NewSampler(runCtx, os.Getpid(), 500*time.Millisecond)
	selfBase, _ = selfSampler.Now()

	dialer := &websocket.DialOptions{
		// No proxy, whatever the environment says: the thing being measured is the relay, and a
		// local HTTP proxy in the path would measure the proxy.
		HTTPClient: &http.Client{Transport: &http.Transport{Proxy: nil}},
	}

	// ---- connect ----
	var (
		peers       []*peer
		peersMu     sync.Mutex
		readers     sync.WaitGroup
		stopping    atomic.Bool
		handshakeMu sync.Mutex
		handshake   Histogram
		join        Histogram
		failed      atomic.Int64
		errSamples  = newSampleSet(5)
	)
	joinedPerSession := make([]int, scenario.Sessions())
	var joinedMu sync.Mutex

	startReader := func(p *peer) {
		readers.Add(1)
		go func() {
			defer readers.Done()
			p.read(runCtx, &stopping, scenario)
		}()
	}

	connectOne := func(p *peer) error {
		began := time.Now()
		dialCtx, dialCancel := context.WithTimeout(runCtx, 30*time.Second)
		defer dialCancel()
		socket, _, err := websocket.Dial(dialCtx, target.URL, dialer)
		if err != nil {
			return fmt.Errorf("dial: %w", err)
		}
		socket.SetReadLimit(relay.MaxMessageBytes)
		p.socket = socket
		if err := p.handshake(dialCtx, identity); err != nil {
			_ = socket.CloseNow()
			return err
		}
		handshakeMu.Lock()
		handshake.Record(time.Since(began))
		handshakeMu.Unlock()
		startReader(p)
		if p.kind != kindViewer {
			return nil
		}
		// From here on the reader owns the socket's read side; a failure must close the socket so
		// that reader exits, since this peer will not be in the list the teardown closes.
		joined := false
		defer func() {
			if !joined {
				_ = socket.CloseNow()
			}
		}()
		joinStart := time.Now()
		if err := writeJSON(dialCtx, socket, "room", "j", map[string]string{
			"type": relay.RoomSessionJoin, "sessionId": sessionIDFor(scenario, p.session),
		}); err != nil {
			return fmt.Errorf("join: %w", err)
		}
		select {
		case ok := <-p.ack:
			if !ok {
				return errors.New("join: the relay denied session.join")
			}
		case <-dialCtx.Done():
			return fmt.Errorf("join: no ack: %w", dialCtx.Err())
		}
		handshakeMu.Lock()
		join.Record(time.Since(joinStart))
		handshakeMu.Unlock()
		joinedMu.Lock()
		joinedPerSession[p.session]++
		joinedMu.Unlock()
		joined = true
		return nil
	}

	var all []*peer
	for m := 0; m < scenario.Machines; m++ {
		all = append(all, &peer{kind: kindMachine, id: scenario.machineName(m), machine: m, session: -1, viewer: -1})
	}
	machineCount := len(all)
	for m := 0; m < scenario.Machines; m++ {
		for j := 0; j < scenario.SessionsPerMachine; j++ {
			for v := 0; v < scenario.ViewersPerSession; v++ {
				si := sessionIndex(scenario, m, j)
				all = append(all, &peer{
					kind: kindViewer, id: scenario.viewerName(m, j, v), machine: m, session: si,
					viewer: si*scenario.ViewersPerSession + v, ack: make(chan bool, 1),
				})
			}
		}
	}
	for o := 0; o < scenario.Outsiders; o++ {
		all = append(all, &peer{kind: kindOutsider, id: scenario.outsiderName(o), machine: -1, session: -1, viewer: -1})
	}
	result.Connect.Attempted = len(all)

	connectStart := time.Now()
	connectBatch := func(batch []*peer) {
		sem := make(chan struct{}, scenario.DialConcurrency)
		var wg sync.WaitGroup
		for _, p := range batch {
			if runCtx.Err() != nil {
				break
			}
			sem <- struct{}{}
			wg.Add(1)
			go func(p *peer) {
				defer wg.Done()
				defer func() { <-sem }()
				if err := connectOne(p); err != nil {
					failed.Add(1)
					errSamples.add(fmt.Sprintf("%s: %v", p.id, err))
					return
				}
				peersMu.Lock()
				peers = append(peers, p)
				peersMu.Unlock()
			}(p)
		}
		wg.Wait()
	}
	// Machines first, so a viewer's join finds its uplink already there -- the order a real
	// deployment has, since a session exists only once its machine reported it.
	logf("connecting %d machines", machineCount)
	connectBatch(all[:machineCount])
	logf("connecting %d viewers and %d outsiders", len(all)-machineCount-scenario.Outsiders, scenario.Outsiders)
	connectBatch(all[machineCount:])
	result.Connect.Duration = time.Since(connectStart)
	result.Connect.Failed = int(failed.Load())
	result.Connect.Succeeded = len(peers)
	result.Connect.Handshake = handshake.Summarize()
	result.Connect.Join = join.Summarize()
	result.Connect.ErrorSamples = errSamples.list()
	logf("connected %d/%d in %s", len(peers), len(all), result.Connect.Duration.Round(time.Millisecond))

	// Let the join storm's presence fan-out settle before the idle memory reading.
	time.Sleep(time.Second)
	var relayConnected, selfConnected ProcSample
	if relaySampler != nil {
		relayConnected, _ = relaySampler.Now()
	}
	selfConnected, _ = selfSampler.Now()

	// ---- traffic ----
	payloads, err := buildCiphertexts(scenario)
	if err != nil {
		return nil, err
	}
	begin := time.Now()
	measureStart := begin.Add(scenario.Warmup)
	measureEnd := measureStart.Add(scenario.Duration)

	var senders sync.WaitGroup
	downSent := make([]uint64, scenario.Sessions())
	upSent := make([]uint64, scenario.Viewers())
	lagHists := make([]*Histogram, 0, len(peers))
	var lateSends, sendErrors, unsent atomic.Uint64
	for i, p := range peers {
		var rate float64
		switch p.kind {
		case kindMachine:
			rate = scenario.FrameRate * float64(scenario.SessionsPerMachine)
		case kindViewer:
			rate = scenario.UpstreamRate
		default:
			continue
		}
		if rate <= 0 {
			continue
		}
		lag := &Histogram{}
		lagHists = append(lagHists, lag)
		senders.Add(1)
		go func(p *peer, seed uint64) {
			defer senders.Done()
			s := sender{
				p: p, scenario: scenario, payloads: payloads, rate: rate,
				begin: begin, measureStart: measureStart, measureEnd: measureEnd,
				rng: mathrand.New(mathrand.NewPCG(uint64(scenario.Seed), seed)),
				lag: lag, late: &lateSends, errs: &sendErrors, unsent: &unsent,
				downSent: downSent, upSent: upSent,
			}
			s.run(runCtx)
		}(p, uint64(i))
	}

	var relayMeasureStart, relayMeasureEnd, selfMeasureStart, selfMeasureEnd ProcSample
	sleepUntil(runCtx, measureStart)
	if relaySampler != nil {
		relayMeasureStart, _ = relaySampler.Now()
	}
	selfMeasureStart, _ = selfSampler.Now()
	hostWindow := HostCPUWindow(scenario.Duration)
	logf("measuring for %s", scenario.Duration)
	sleepUntil(runCtx, measureEnd)
	if relaySampler != nil {
		relayMeasureEnd, _ = relaySampler.Now()
	}
	selfMeasureEnd, _ = selfSampler.Now()
	hostIdle, hostOK := hostWindow()
	senders.Wait()
	sleepUntil(runCtx, time.Now().Add(scenario.Drain))

	// ---- teardown ----
	stopping.Store(true)
	for _, p := range peers {
		_ = p.socket.CloseNow()
	}
	readers.Wait()
	runEnd := time.Now()
	result.HostLoadEnd = LoadAverage()

	// ---- reduce ----
	var downHist, upHist, downSched, upSched Histogram
	disconnectSamples := newSampleSet(5)
	// What each receiver should have had. A viewer: every measured frame its session's machine sent.
	// A machine: every measured frame its own viewers sent.
	perMachineViewers := scenario.SessionsPerMachine * scenario.ViewersPerSession
	expectedFor := func(p *peer) uint64 {
		switch p.kind {
		case kindViewer:
			return downSent[p.session]
		case kindMachine:
			var total uint64
			for v := p.machine * perMachineViewers; v < (p.machine+1)*perMachineViewers; v++ {
				total += upSent[v]
			}
			return total
		}
		return 0
	}
	kindName := map[peerKind]string{kindMachine: "machine", kindViewer: "viewer", kindOutsider: "outsider"}
	for _, p := range peers {
		result.Misrouted += p.misrouted
		result.ControlMessages += p.control
		for kind, n := range p.byType {
			if result.ControlByType == nil {
				result.ControlByType = map[string]uint64{}
			}
			result.ControlByType[kindName[p.kind]+" "+kind] += n
		}
		if p.died != nil {
			result.Disconnects++
			disconnectSamples.add(fmt.Sprintf("%s: %v", p.id, p.died))
			if result.DisconnectTimeline == nil {
				result.DisconnectTimeline = map[int]int{}
			}
			second := int(math.Floor(p.diedAt.Sub(begin).Seconds()))
			result.DisconnectTimeline[second]++
			if result.DisconnectsByKind == nil {
				result.DisconnectsByKind = map[string]int{}
			}
			result.DisconnectsByKind[kindName[p.kind]]++
		}
		var flow *FlowResult
		switch p.kind {
		case kindViewer:
			flow = &result.Downstream
			downHist.Merge(&p.latency)
			downSched.Merge(&p.scheduled)
		case kindMachine:
			flow = &result.Upstream
			upHist.Merge(&p.latency)
			upSched.Merge(&p.scheduled)
		case kindOutsider:
			result.OutsiderFrames += p.delivered
			continue
		}
		expected := expectedFor(p)
		flow.Expected += expected
		flow.Delivered += p.delivered
		flow.BytesPerSec += float64(p.bytes)
		switch {
		case p.delivered > expected:
			result.Surplus += p.delivered - expected
		case p.delivered < expected:
			flow.Shortfall += expected - p.delivered
		}
	}
	result.DisconnectSamples = disconnectSamples.list()
	for _, sent := range downSent {
		result.Downstream.FramesSent += sent
	}
	for _, sent := range upSent {
		result.Upstream.FramesSent += sent
	}
	window := scenario.Duration.Seconds()
	finishFlow(&result.Downstream, &downHist, &downSched, window)
	finishFlow(&result.Upstream, &upHist, &upSched, window)
	var lagHist Histogram
	for _, h := range lagHists {
		lagHist.Merge(h)
	}
	result.SendLag = lagHist.Summarize()
	result.LateSends = lateSends.Load()
	result.SendErrors = sendErrors.Load()
	result.Unsent = unsent.Load()

	deliveries := float64(result.Downstream.Delivered + result.Upstream.Delivered)
	connections := float64(result.Connect.Succeeded)
	if relaySampler != nil {
		if relayMeasureEnd.At.IsZero() {
			result.Relay = &ProcResult{Note: fmt.Sprintf("the relay process could not be sampled: %v", relaySampler.Err())}
		} else {
			result.Relay = procResult(relayBase, relayConnected, relayMeasureStart, relayMeasureEnd,
				relaySampler.PeakRSS(result.StartedAt, runEnd), connections, deliveries)
		}
	}
	result.Harness = procResult(selfBase, selfConnected, selfMeasureStart, selfMeasureEnd,
		selfSampler.PeakRSS(result.StartedAt, runEnd), connections, deliveries)
	result.Harness.Note = "the load generator itself; it shares the host with the relay"
	if target.InProcess {
		result.Harness.Note = "the load generator and the relay together: the relay runs in this process"
	}

	result.HostIdle, result.OtherCores = -1, -1
	if hostOK {
		result.HostIdle = hostIdle
		ours := result.Harness.CPUCores
		if result.Relay != nil && !target.InProcess {
			ours += result.Relay.CPUCores
		}
		result.OtherCores = max(0, (1-hostIdle)*float64(result.HostCPUs)-ours)
	}

	result.judge()
	if ctx.Err() != nil {
		// Interrupted: senders stopped without accounting for their remaining slots, so the counts
		// above are partial and must not read as a verdict.
		result.Failures = append(result.Failures, "interrupted: the run was cancelled before it finished, so its counts are partial")
		result.Passed = false
	}
	return result, nil
}

func procResult(base, connected, start, end ProcSample, peak uint64, connections, deliveries float64) *ProcResult {
	r := &ProcResult{BaselineRSS: base.RSSBytes, ConnectedRSS: connected.RSSBytes, PeakRSS: peak}
	if connections > 0 && connected.RSSBytes > base.RSSBytes {
		r.PerConnectionBytes = float64(connected.RSSBytes-base.RSSBytes) / connections
	}
	if wall := end.At.Sub(start.At).Seconds(); wall > 0 && !start.At.IsZero() {
		cpu := end.CPUSeconds - start.CPUSeconds
		r.CPUCores = cpu / wall
		if deliveries > 0 {
			r.CPUMicrosPerDelivery = cpu * 1e6 / deliveries
		}
	}
	return r
}

func finishFlow(flow *FlowResult, hist, scheduled *Histogram, window float64) {
	flow.Latency = hist.Summarize()
	flow.ScheduledLatency = scheduled.Summarize()
	if flow.Expected > 0 {
		flow.LossRatio = float64(flow.Shortfall) / float64(flow.Expected)
	}
	if window > 0 {
		flow.FramesPerSec = float64(flow.FramesSent) / window
		flow.DeliveriesPerSec = float64(flow.Delivered) / window
		flow.BytesPerSec /= window
	}
}

// judge decides pass/fail. Every failure is named, so a sweep's stopping point says *why*.
func (r *Result) judge() {
	var failures []string
	add := func(format string, args ...any) { failures = append(failures, fmt.Sprintf(format, args...)) }
	if r.Connect.Failed > 0 {
		add("connect: %d of %d connections failed", r.Connect.Failed, r.Connect.Attempted)
	}
	if r.Misrouted > 0 {
		add("correctness: %d frames reached a connection not attached to their session", r.Misrouted)
	}
	if r.OutsiderFrames > 0 {
		add("correctness: %d frames reached a connection that joined nothing", r.OutsiderFrames)
	}
	if r.Surplus > 0 {
		add("correctness: %d deliveries beyond what their receivers were sent (duplicated or cross-routed)", r.Surplus)
	}
	if r.Disconnects > 0 {
		add("disconnects: %d connections died mid-run", r.Disconnects)
	}
	if r.SendErrors > 0 {
		add("send: %d writes failed", r.SendErrors)
	}
	if r.Unsent > 0 {
		add("schedule: %d frames due in the window were never sent (a sender stalled past the drain, or its socket died)", r.Unsent)
	}
	if r.Downstream.LossRatio > r.Thresholds.MaxLoss {
		add("loss: downstream %.4f%% of deliveries missing (limit %.4f%%)", 100*r.Downstream.LossRatio, 100*r.Thresholds.MaxLoss)
	}
	if r.Upstream.LossRatio > r.Thresholds.MaxLoss {
		add("loss: upstream %.4f%% of deliveries missing (limit %.4f%%)", 100*r.Upstream.LossRatio, 100*r.Thresholds.MaxLoss)
	}
	if l := r.Downstream.ScheduledLatency; l.Count > 0 && l.P99 > r.Thresholds.MaxP99 {
		add("latency: downstream p99 from schedule %s over the %s limit", l.P99.Round(time.Microsecond), r.Thresholds.MaxP99)
	}
	if total := r.SendLag.Count; total > 0 && float64(r.LateSends)/float64(total) > r.Thresholds.MaxLateFraction {
		add("schedule: %d of %d sends started over %s late (relay backpressure or a CPU-bound harness; see cpu)", r.LateSends, total, LateAfter)
	}
	if r.Downstream.Expected == 0 && r.Scenario.ViewersPerSession > 0 {
		add("nothing measured: no downstream deliveries were expected")
	}
	r.Failures = failures
	r.Passed = len(failures) == 0

	var caveats []string
	switch {
	case r.RelayRemote:
		caveats = append(caveats, "the relay is on another host: the host figures are the harness's, and say nothing about whether the relay was starved")
	case r.HostIdle < 0:
		caveats = append(caveats, "the host's CPU could not be measured, so contention is unknown")
	case r.HostIdle < ContendedIdle && r.OtherCores >= ContendedOthers*float64(r.HostCPUs):
		r.HostContended = true
		caveats = append(caveats, fmt.Sprintf("only %.0f%% of the host's %d CPUs was idle across the window, and other processes used %.1f cores of it",
			100*r.HostIdle, r.HostCPUs, r.OtherCores))
	}
	if r.HostContended && !r.Passed {
		caveats = append(caveats, "this failure may be the host's rather than the relay's: rerun on a quiet host before reading it as a relay limit")
	}
	r.Caveats = caveats
}

// ---- the wire ----

func writeJSON(ctx context.Context, socket *websocket.Conn, envelopeType, id string, payload any) error {
	data, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	envelope := relay.Envelope{Type: envelopeType, Data: data}
	if id != "" {
		envelope.ID = &id
	}
	encoded, err := relay.EncodeEnvelope(envelope)
	if err != nil {
		return err
	}
	return socket.Write(ctx, websocket.MessageText, encoded)
}

// readEnvelope reads one message during the handshake, when nothing else is reading the socket.
func readEnvelope(ctx context.Context, socket *websocket.Conn) (relay.Envelope, error) {
	for {
		kind, raw, err := socket.Read(ctx)
		if err != nil {
			return relay.Envelope{}, err
		}
		if kind != websocket.MessageText {
			continue
		}
		envelope, err := relay.DecodeEnvelope(raw)
		if err != nil {
			continue
		}
		return envelope, nil
	}
}

func (p *peer) handshake(ctx context.Context, identity *Identity) error {
	var token string
	var err error
	if p.kind == kindMachine {
		token, err = identity.machineToken(p.id)
	} else {
		token, err = identity.userToken(p.id)
	}
	if err != nil {
		return fmt.Errorf("mint: %w", err)
	}
	if err := writeJSON(ctx, p.socket, "hello", "h", map[string]string{"token": token}); err != nil {
		return fmt.Errorf("hello: %w", err)
	}
	envelope, err := readEnvelope(ctx, p.socket)
	if err != nil {
		return fmt.Errorf("hello: %v (close %v)", err, websocket.CloseStatus(err))
	}
	if p.kind == kindMachine {
		if envelope.Type != "challenge" {
			return fmt.Errorf("hello: expected challenge, got %q", envelope.Type)
		}
		var challenge struct {
			Nonce string `json:"nonce"`
		}
		if err := json.Unmarshal(envelope.Data, &challenge); err != nil || challenge.Nonce == "" {
			return errors.New("hello: unreadable challenge")
		}
		publicKey, signature := identity.proof(p.id, challenge.Nonce)
		if err := writeJSON(ctx, p.socket, "proof", "", map[string]string{"publicKey": publicKey, "signature": signature}); err != nil {
			return fmt.Errorf("proof: %w", err)
		}
		envelope, err = readEnvelope(ctx, p.socket)
		if err != nil {
			return fmt.Errorf("proof: %v (close %v)", err, websocket.CloseStatus(err))
		}
	}
	if envelope.Type != "ready" {
		return fmt.Errorf("hello: expected ready, got %q", envelope.Type)
	}
	return nil
}

var (
	framePrefix = []byte(`{"type":"frame"`)
	ackPrefix   = []byte(`{"type":"ack"`)
	ackOK       = []byte(`"ok":true`)
	nonceKey    = []byte(`"nonce":"`)
)

// read is the peer's only reader, from `ready` until the socket closes.
//
// It never decodes a frame's JSON: it finds the nonce by substring, which is safe because the
// relay's encoder writes `nonce` before `ciphertext` and a base64 ciphertext cannot contain a
// quote. Decoding a 64 KiB frame per delivery would make the harness, not the relay, the thing a
// large run measures.
func (p *peer) read(ctx context.Context, stopping *atomic.Bool, scenario Scenario) {
	var buf bytes.Buffer
	for {
		kind, reader, err := p.socket.Reader(ctx)
		if err != nil {
			if !stopping.Load() {
				p.died, p.diedAt = fmt.Errorf("%v (close %v)", err, websocket.CloseStatus(err)), time.Now()
			}
			return
		}
		buf.Reset()
		if _, err := buf.ReadFrom(reader); err != nil {
			if !stopping.Load() {
				p.died, p.diedAt = err, time.Now()
			}
			return
		}
		received := time.Now()
		if kind != websocket.MessageText {
			continue
		}
		raw := buf.Bytes()
		switch {
		case bytes.HasPrefix(raw, framePrefix):
			p.onFrame(raw, received, scenario)
		case bytes.HasPrefix(raw, ackPrefix) && p.ack != nil:
			select {
			case p.ack <- bytes.Contains(raw, ackOK):
			default:
			}
			p.countControl(raw)
		default:
			p.countControl(raw)
		}
	}
}

var typePrefix = []byte(`{"type":"`)

// countControl tallies a non-frame message by its envelope type. Control traffic is a small
// fraction of messages, so reading the type here costs nothing a frame pays.
func (p *peer) countControl(raw []byte) {
	p.control++
	kind := "other"
	if rest, ok := bytes.CutPrefix(raw, typePrefix); ok {
		if end := bytes.IndexByte(rest, '"'); end > 0 && end <= 32 {
			kind = string(rest[:end])
		}
	}
	if p.byType == nil {
		p.byType = map[string]uint64{}
	}
	p.byType[kind]++
}

func (p *peer) onFrame(raw []byte, received time.Time, scenario Scenario) {
	if p.kind == kindOutsider {
		p.delivered++
		return
	}
	n, ok := parseNonce(raw)
	if !ok {
		p.misrouted++
		return
	}
	// Subjects travel as global indices -- this process's offset included -- so a frame routed
	// between two harness processes' halves of one relay cannot pass for one of this process's own.
	sessionBase := scenario.MachineOffset * scenario.SessionsPerMachine
	if n.direction == dirDown {
		n.subject -= sessionBase
	} else {
		n.subject -= sessionBase * scenario.ViewersPerSession
	}
	switch p.kind {
	case kindViewer:
		// A viewer receives downstream frames for the one session it joined, and nothing else --
		// not another session's, and not an upstream frame echoed back into its room.
		if n.direction != dirDown || n.subject != p.session {
			p.misrouted++
			return
		}
	case kindMachine:
		// A machine receives upstream frames from its own viewers, and each must carry the
		// relay-stamped sender that viewer authenticated as.
		perMachine := scenario.SessionsPerMachine * scenario.ViewersPerSession
		if n.direction != dirUp || n.subject < 0 || n.subject >= scenario.Viewers() || n.subject/perMachine != p.machine {
			p.misrouted++
			return
		}
		if !bytes.Contains(raw, []byte(`"senderUserId":"`+viewerIDFor(scenario, n.subject)+`"`)) {
			p.misrouted++
			return
		}
	}
	if n.phase != 'm' {
		return
	}
	p.delivered++
	p.bytes += uint64(len(raw))
	at := received.Sub(epoch)
	p.latency.Record(at - time.Duration(n.sentAt))
	p.scheduled.Record(at - time.Duration(n.dueAt))
}

const (
	dirDown = 'd'
	dirUp   = 'u'
)

type nonce struct {
	direction, phase byte
	subject          int
	sentAt, dueAt    int64
}

// parseNonce reads `<direction><phase>.<subject>.<sentUnixNanos>.<dueUnixNanos>` out of a frame
// envelope. The subject is a global session index downstream and a global viewer index upstream,
// which is why the direction travels with it: without it one could be mistaken for the other.
func parseNonce(raw []byte) (nonce, bool) {
	at := bytes.Index(raw, nonceKey)
	if at < 0 {
		return nonce{}, false
	}
	rest := raw[at+len(nonceKey):]
	end := bytes.IndexByte(rest, '"')
	if end < 4 {
		return nonce{}, false
	}
	value := rest[:end]
	n := nonce{direction: value[0], phase: value[1]}
	if (n.direction != dirDown && n.direction != dirUp) || value[2] != '.' {
		return nonce{}, false
	}
	parts := bytes.Split(value[3:], []byte{'.'})
	if len(parts) != 3 {
		return nonce{}, false
	}
	var err1, err2, err3 error
	n.subject, err1 = strconv.Atoi(string(parts[0]))
	n.sentAt, err2 = strconv.ParseInt(string(parts[1]), 10, 64)
	n.dueAt, err3 = strconv.ParseInt(string(parts[2]), 10, 64)
	if err1 != nil || err2 != nil || err3 != nil {
		return nonce{}, false
	}
	return n, true
}

// ---- the senders ----

type ciphertexts struct {
	down    []string
	weights []int
	total   int
	up      string
}

// buildCiphertexts makes one random base64 string per size, reused for every frame of that size.
// The relay never reads a ciphertext, so reuse costs it nothing it would otherwise pay, and it
// keeps the harness from spending its CPU on random bytes.
func buildCiphertexts(scenario Scenario) (*ciphertexts, error) {
	make64 := func(n int) (string, error) {
		raw := make([]byte, (n*3)/4+3)
		if _, err := rand.Read(raw); err != nil {
			return "", err
		}
		return base64.StdEncoding.EncodeToString(raw)[:n], nil
	}
	c := &ciphertexts{}
	for _, size := range scenario.Sizes {
		value, err := make64(size.Bytes)
		if err != nil {
			return nil, err
		}
		c.down = append(c.down, value)
		c.weights = append(c.weights, size.Weight)
		c.total += size.Weight
	}
	if scenario.UpstreamBytes > 0 {
		value, err := make64(scenario.UpstreamBytes)
		if err != nil {
			return nil, err
		}
		c.up = value
	}
	return c, nil
}

func (c *ciphertexts) pick(rng *mathrand.Rand) string {
	n := rng.IntN(c.total)
	for i, w := range c.weights {
		if n < w {
			return c.down[i]
		}
		n -= w
	}
	return c.down[len(c.down)-1]
}

type sender struct {
	p                               *peer
	scenario                        Scenario
	payloads                        *ciphertexts
	rate                            float64
	begin, measureStart, measureEnd time.Time
	rng                             *mathrand.Rand
	lag                             *Histogram
	late, errs, unsent              *atomic.Uint64
	// downSent is indexed by global session and written only by that session's machine sender;
	// upSent by global viewer and written only by that viewer's sender. Read after senders.Wait.
	downSent, upSent []uint64
}

// run sends on an open-loop schedule: send k is due at begin + phase + k/rate whatever happened to
// send k-1, so a relay that pushes back shows up as lag rather than as a quietly lower rate.
//
// A frame belongs to the measured window by when it was *due*, not by when it went out, and every
// frame due before the window closes is sent -- late if need be -- until the drain runs out. What is
// still unsent then, or when the socket dies, is counted as Unsent rather than silently dropped from
// both the sent and the expected totals.
func (s *sender) run(ctx context.Context) {
	interval := time.Duration(float64(time.Second) / s.rate)
	// A random phase, so a thousand machines do not all send on the same tick.
	next := s.begin.Add(time.Duration(s.rng.Int64N(int64(interval) + 1)))
	giveUp := s.measureEnd.Add(s.scenario.Drain)
	buf := make([]byte, 0, 1024)
	machine := s.scenario.machineName(s.p.machine)
	sessionBase := s.scenario.MachineOffset * s.scenario.SessionsPerMachine
	viewerBase := sessionBase * s.scenario.ViewersPerSession
	for k := 0; next.Before(s.measureEnd); k++ {
		if time.Until(next) > 0 && !sleepUntil(ctx, next) {
			return
		}
		if ctx.Err() != nil {
			return
		}
		now := time.Now()
		if now.After(giveUp) {
			s.unsent.Add(s.measuredSlotsFrom(next, interval))
			return
		}
		phase := byte('w')
		if !next.Before(s.measureStart) {
			phase = 'm'
			// Only the measured window is judged: a warmup transient is what warmup is for.
			lag := now.Sub(next)
			s.lag.Record(lag)
			if lag > LateAfter {
				s.late.Add(1)
			}
		}

		var session, subject int
		var ciphertext string
		direction := byte(dirDown)
		if s.p.kind == kindMachine {
			session = sessionIndex(s.scenario, s.p.machine, k%s.scenario.SessionsPerMachine)
			subject = sessionBase + session
			ciphertext = s.payloads.pick(s.rng)
		} else {
			direction = dirUp
			session = s.p.session
			subject = viewerBase + s.p.viewer
			ciphertext = s.payloads.up
		}
		buf = appendFrame(buf[:0], machine, sessionIDFor(s.scenario, session), direction, phase, subject,
			sinceEpoch(now), sinceEpoch(next), ciphertext)

		writeCtx, cancel := context.WithTimeout(ctx, relay.WriteTimeout)
		err := s.p.socket.Write(writeCtx, websocket.MessageText, buf)
		cancel()
		if err != nil {
			if ctx.Err() == nil {
				s.errs.Add(1)
				s.unsent.Add(s.measuredSlotsFrom(next, interval))
			}
			return
		}
		if phase == 'm' {
			if s.p.kind == kindMachine {
				s.downSent[session]++
			} else {
				s.upSent[s.p.viewer]++
			}
		}
		next = next.Add(interval)
	}
}

// measuredSlotsFrom counts the schedule's slots from `next` onward that fall due inside the
// measured window [measureStart, measureEnd).
func (s *sender) measuredSlotsFrom(next time.Time, interval time.Duration) uint64 {
	if next.Before(s.measureStart) {
		skip := (s.measureStart.Sub(next) + interval - 1) / interval
		next = next.Add(skip * interval)
	}
	if !next.Before(s.measureEnd) {
		return 0
	}
	return uint64((s.measureEnd.Sub(next)-1)/interval) + 1
}

// appendFrame writes a `frame` envelope by hand: every field is ASCII the harness chose, so there
// is nothing to escape, and json.Marshal per send would be a per-frame allocation the relay is not
// being measured for.
func appendFrame(buf []byte, machine, session string, direction, phase byte, subject int, sentAt, dueAt int64, ciphertext string) []byte {
	buf = append(buf, `{"type":"frame","data":{"type":"relay.frame","scope":"session","machineId":"`...)
	buf = append(buf, machine...)
	buf = append(buf, `","sessionId":"`...)
	buf = append(buf, session...)
	buf = append(buf, `","nonce":"`...)
	buf = append(buf, direction, phase, '.')
	buf = strconv.AppendInt(buf, int64(subject), 10)
	buf = append(buf, '.')
	buf = strconv.AppendInt(buf, sentAt, 10)
	buf = append(buf, '.')
	buf = strconv.AppendInt(buf, dueAt, 10)
	buf = append(buf, `","ciphertext":"`...)
	buf = append(buf, ciphertext...)
	buf = append(buf, `"}}`...)
	return buf
}

func sessionIDFor(scenario Scenario, global int) string {
	return scenario.sessionName(global/scenario.SessionsPerMachine, global%scenario.SessionsPerMachine)
}

// viewerIDFor is viewerID from a global viewer index: session si*V+v, session si = m*S+j.
func viewerIDFor(scenario Scenario, global int) string {
	session, v := global/scenario.ViewersPerSession, global%scenario.ViewersPerSession
	return scenario.viewerName(session/scenario.SessionsPerMachine, session%scenario.SessionsPerMachine, v)
}

// sleepUntil sleeps to a deadline, returning false if ctx ended first.
func sleepUntil(ctx context.Context, deadline time.Time) bool {
	wait := time.Until(deadline)
	if wait <= 0 {
		return ctx.Err() == nil
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

// sampleSet keeps the first few distinct error strings, so a run with ten thousand identical
// failures prints one line rather than ten thousand.
type sampleSet struct {
	mu    sync.Mutex
	limit int
	seen  map[string]bool
	order []string
	extra int
}

func newSampleSet(limit int) *sampleSet { return &sampleSet{limit: limit, seen: map[string]bool{}} }

func (s *sampleSet) add(value string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.order) >= s.limit {
		s.extra++
		return
	}
	if s.seen[value] {
		return
	}
	s.seen[value] = true
	s.order = append(s.order, value)
}

func (s *sampleSet) list() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := append([]string(nil), s.order...)
	if s.extra > 0 {
		out = append(out, fmt.Sprintf("... and %d more", s.extra))
	}
	return out
}
