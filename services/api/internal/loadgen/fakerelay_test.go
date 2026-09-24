package loadgen

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/AlayaGear/gear-cadre/services/api/internal/relay"
)

// A deliberately wrong relay, so the harness's correctness checks can be shown to fire.
//
// It speaks just enough of the wire for a run -- hello/ready (with a challenge for a machine), a
// room join that is always granted, and frame forwarding -- and then routes frames wrongly in one of
// the ways a real relay regression could. It trusts every token unverified: what is under test is
// the harness's judgement, not authentication.
type misroute int

const (
	// broadcast sends every machine frame to every user connection: other sessions' viewers and
	// outsiders included.
	broadcast misroute = iota
	// duplicate delivers every machine frame to its session's viewers twice.
	duplicate
	// swap delivers each frame twice to a session's first viewer and never to its second -- the
	// same number of deliveries in aggregate, so only a per-receiver check sees it.
	swap
	// echo also sends each viewer's upstream frame back into its own session room, where a viewer
	// with a direction-blind check would mistake it for a downstream frame of its own session.
	echo
	// misstamp delivers upstream frames to the right machine with the wrong relay-stamped sender --
	// the relay's sender identity being the one fact a machine trusts about who typed something.
	misstamp
	// upToEveryMachine delivers each upstream frame to every machine, not just the one it names.
	upToEveryMachine
	// downToMachines also delivers each downstream frame to every machine uplink.
	downToMachines
)

type fakeConn struct {
	ws      *websocket.Conn
	machine bool
	id      string
	mu      sync.Mutex
	session string
	order   int
}

func (c *fakeConn) write(payload []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = c.ws.Write(ctx, websocket.MessageText, payload)
}

type fakeRelay struct {
	mode  misroute
	mu    sync.Mutex
	conns []*fakeConn
	joins map[string]int
}

func (f *fakeRelay) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	ws.SetReadLimit(relay.MaxMessageBytes)
	defer ws.CloseNow()
	ctx := r.Context()
	c := &fakeConn{ws: ws}

	_, raw, err := ws.Read(ctx)
	if err != nil {
		return
	}
	hello, _ := relay.DecodeEnvelope(raw)
	token, _ := relay.DecodeHello(hello.Data)
	var claims struct {
		Sub  string `json:"sub"`
		Kind string `json:"kind"`
	}
	if parts := strings.Split(token.Token, "."); len(parts) == 3 {
		payload, _ := base64.RawURLEncoding.DecodeString(parts[1])
		_ = json.Unmarshal(payload, &claims)
	}
	c.id, c.machine = claims.Sub, claims.Kind == "machine"
	if c.machine {
		c.write([]byte(`{"type":"challenge","id":"h","data":{"nonce":"bm9uY2U="}}`))
		if _, _, err := ws.Read(ctx); err != nil {
			return
		}
	}
	c.write([]byte(`{"type":"ready","id":"h","data":{}}`))
	f.mu.Lock()
	f.conns = append(f.conns, c)
	f.mu.Unlock()

	for {
		_, raw, err := ws.Read(ctx)
		if err != nil {
			return
		}
		envelope, err := relay.DecodeEnvelope(raw)
		if err != nil {
			continue
		}
		switch envelope.Type {
		case "room":
			var request struct {
				SessionID string `json:"sessionId"`
			}
			_ = json.Unmarshal(envelope.Data, &request)
			f.mu.Lock()
			if f.joins == nil {
				f.joins = map[string]int{}
			}
			c.mu.Lock()
			c.session, c.order = request.SessionID, f.joins[request.SessionID]
			c.mu.Unlock()
			f.joins[request.SessionID]++
			f.mu.Unlock()
			c.write([]byte(`{"type":"ack","id":"j","data":{"ok":true}}`))
		case "frame":
			frame, err := relay.DecodeFrame(envelope.Data)
			if err != nil {
				continue
			}
			f.route(c, frame)
		}
	}
}

func (f *fakeRelay) route(from *fakeConn, frame relay.RelayFrame) {
	f.mu.Lock()
	conns := append([]*fakeConn(nil), f.conns...)
	f.mu.Unlock()
	session := ""
	if frame.SessionID != nil {
		session = *frame.SessionID
	}
	if !from.machine {
		// Upstream: to the machine, correctly stamped -- unless the mode says otherwise.
		sender := from.id
		if f.mode == misstamp {
			sender = "someone-else"
		}
		frame.SenderUserID = &sender
		payload := mustEvent(frame)
		for _, c := range conns {
			if c.machine && (c.id == frame.MachineID || f.mode == upToEveryMachine) {
				c.write(payload)
			}
			if f.mode == echo && !c.machine && sessionOf(c) == session {
				c.write(payload)
			}
		}
		return
	}
	payload := mustEvent(frame)
	for _, c := range conns {
		if c.machine {
			if f.mode == downToMachines {
				c.write(payload)
			}
			continue
		}
		joined, order := sessionOf(c), orderOf(c)
		switch f.mode {
		case broadcast:
			c.write(payload)
		case duplicate:
			if joined == session {
				c.write(payload)
				c.write(payload)
			}
		case swap:
			if joined == session && order == 0 {
				c.write(payload)
				c.write(payload)
			} else if joined == session && order > 1 {
				c.write(payload)
			}
		default:
			if joined == session {
				c.write(payload)
			}
		}
	}
}

func sessionOf(c *fakeConn) string { c.mu.Lock(); defer c.mu.Unlock(); return c.session }
func orderOf(c *fakeConn) int      { c.mu.Lock(); defer c.mu.Unlock(); return c.order }

func mustEvent(frame relay.RelayFrame) []byte {
	data, _ := json.Marshal(frame)
	encoded, _ := relay.EncodeEnvelope(relay.Envelope{Type: "frame", Data: data})
	return encoded
}

func runAgainstFake(t *testing.T, mode misroute, scenario Scenario) *Result {
	t.Helper()
	identity, err := NewIdentity()
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(&fakeRelay{mode: mode})
	t.Cleanup(server.Close)
	target := Target{URL: "ws" + strings.TrimPrefix(server.URL, "http") + relay.Path, InProcess: true}
	result, err := Run(context.Background(), target, identity, scenario, DefaultThresholds, nil)
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	return result
}

func failureNamed(result *Result, prefix string) bool {
	for _, failure := range result.Failures {
		if strings.HasPrefix(failure, prefix) {
			return true
		}
	}
	return false
}

// Each wrong relay must be caught by the check written for it, not merely fail somehow: a harness
// that failed these runs for an unrelated reason (a timeout, say) would pass a weaker test and
// still be blind to the defect.
func TestTheHarnessCatchesARelayThatRoutesWrongly(t *testing.T) {
	base := smallScenario()
	base.UpstreamRate = 0

	t.Run("broadcast to everyone", func(t *testing.T) {
		r := runAgainstFake(t, broadcast, base)
		if r.Passed || r.Misrouted == 0 || r.OutsiderFrames == 0 {
			t.Fatalf("passed=%v misrouted=%d outsider=%d failures=%v", r.Passed, r.Misrouted, r.OutsiderFrames, r.Failures)
		}
	})
	t.Run("duplicates", func(t *testing.T) {
		r := runAgainstFake(t, duplicate, base)
		if r.Passed || r.Surplus == 0 || !failureNamed(r, "correctness:") {
			t.Fatalf("passed=%v surplus=%d failures=%v", r.Passed, r.Surplus, r.Failures)
		}
	})
	t.Run("one viewer's surplus hiding another's loss", func(t *testing.T) {
		r := runAgainstFake(t, swap, base)
		if r.Downstream.Delivered != r.Downstream.Expected {
			t.Fatalf("the swap is meant to balance in aggregate: delivered %d expected %d", r.Downstream.Delivered, r.Downstream.Expected)
		}
		if r.Passed || r.Surplus == 0 || r.Downstream.Shortfall == 0 || !failureNamed(r, "loss:") {
			t.Fatalf("passed=%v surplus=%d shortfall=%d failures=%v", r.Passed, r.Surplus, r.Downstream.Shortfall, r.Failures)
		}
	})
	t.Run("upstream echoed into the session", func(t *testing.T) {
		// One viewer per session is the shape in which an echoed upstream frame's viewer index
		// equals the session index, so a direction-blind viewer would accept it.
		scenario := base
		scenario.ViewersPerSession = 1
		scenario.UpstreamRate = 20
		scenario.UpstreamBytes = 64
		r := runAgainstFake(t, echo, scenario)
		if r.Passed || r.Misrouted == 0 {
			t.Fatalf("passed=%v misrouted=%d failures=%v", r.Passed, r.Misrouted, r.Failures)
		}
	})

	upstream := base
	upstream.UpstreamRate = 20
	upstream.UpstreamBytes = 64
	for _, c := range []struct {
		name string
		mode misroute
	}{
		{"upstream stamped with the wrong sender", misstamp},
		{"upstream delivered to every machine", upToEveryMachine},
		{"downstream delivered to the machines too", downToMachines},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := runAgainstFake(t, c.mode, upstream)
			if r.Passed || r.Misrouted == 0 || !failureNamed(r, "correctness:") {
				t.Fatalf("passed=%v misrouted=%d failures=%v", r.Passed, r.Misrouted, r.Failures)
			}
		})
	}
}

// Two harness processes drive disjoint halves of one relay with -machine-offset. A frame the relay
// hands to the wrong half must be a misroute there, not a delivery that happens to parse.
func TestAFrameFromTheOtherHalfOfASplitRunIsAMisroute(t *testing.T) {
	scenario := smallScenario()
	scenario.UpstreamRate = 0
	scenario.MachineOffset = 3
	// A downstream frame from machine 0 of the *other* half: global session 0, which this half
	// (offset 3, 2 sessions per machine) numbers from 6.
	other := appendFrame(nil, "lg-m00000", "lg-s00000-000", dirDown, 'm', 0, 1, 1, "x")
	own := appendFrame(nil, "lg-m00003", "lg-s00003-000", dirDown, 'm', 6, 1, 1, "x")
	p := &peer{kind: kindViewer, session: 0}
	p.onFrame(other, epoch, scenario)
	if p.misrouted != 1 || p.delivered != 0 {
		t.Fatalf("a frame from the other half: misrouted %d delivered %d", p.misrouted, p.delivered)
	}
	p.onFrame(own, epoch, scenario)
	if p.misrouted != 1 || p.delivered != 1 {
		t.Fatalf("this half's own frame: misrouted %d delivered %d", p.misrouted, p.delivered)
	}
}

// A sender that dies or stalls must account for every slot still due in the window, and for none
// outside it -- this count is what stops a stalled uplink from lowering the loss it caused.
func TestUnsentSlotsAreCountedInsideTheWindowOnly(t *testing.T) {
	base := time.Unix(1000, 0)
	s := &sender{measureStart: base.Add(3 * time.Second), measureEnd: base.Add(18 * time.Second)}
	ms := func(n int) time.Duration { return time.Duration(n) * time.Millisecond }
	for _, c := range []struct {
		name     string
		next     time.Time
		interval time.Duration
		want     uint64
	}{
		{"from the window's start, 10/s for 15s", base.Add(3 * time.Second), ms(100), 150},
		{"from warmup: warmup slots are not counted", base, ms(100), 150},
		{"mid-window", base.Add(10 * time.Second), ms(100), 80},
		{"off-grid phase", base.Add(ms(3050)), ms(100), 150},
		{"the last slot before the end", base.Add(ms(17999)), ms(100), 1},
		{"at the end: nothing left", base.Add(18 * time.Second), ms(100), 0},
		{"after the end", base.Add(20 * time.Second), ms(100), 0},
	} {
		if got := s.measuredSlotsFrom(c.next, c.interval); got != c.want {
			t.Errorf("%s: %d slots, want %d", c.name, got, c.want)
		}
	}
}
