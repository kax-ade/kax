package relay

import (
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// recent is an `updatedAt` inside the quota's window, offset so successive writes are ordered.
func recent(offset int) string {
	return time.Now().UTC().Add(time.Duration(offset) * time.Second).Format("2006-01-02T15:04:05.000Z")
}

func sessionWithStatus(sessionID, status, updatedAt string) map[string]any {
	session := registrySession(sessionID, testMachine, updatedAt)
	session["status"] = status
	return session
}

type quotaHarness struct {
	t       *testing.T
	machine *client
	owner   *client
}

// newQuotaHarness is a machine with a quota of one running session, and an owner watching its
// registry. The fixture's own session (testSession) is dated the zero time -- far outside the
// quota's window -- so it does not count: the machine starts with room for exactly one.
func newQuotaHarness(t *testing.T) *quotaHarness {
	h := newHarness(t, registryFixture(), func(c *Config) { c.MaxRunningSessionsPerMachine = 1 })
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(2*time.Second, "registry")
	return &quotaHarness{t: t, machine: machine, owner: owner}
}

func (q *quotaHarness) upsert(session map[string]any) {
	q.machine.sendJSON("uplink", "", map[string]any{"type": "uplink.session.upsert", "session": session})
}

// next is the id of the next session the owner is told about.
func (q *quotaHarness) next() string {
	q.t.Helper()
	payload := expectRegistry(q.t, q.owner, "registry.session.upsert")
	session, _ := payload["session"].(map[string]any)
	id, _ := session["sessionId"].(string)
	return id
}

// TestAMachineCannotRunMoreSessionsThanTheQuota is #747's soft quota on sessions per machine: past
// the limit a *new* running session is neither stored nor announced. A refusal is proved by what
// arrives next -- a session reported ended, which is never refused, must be the very next event.
func TestAMachineCannotRunMoreSessionsThanTheQuota(t *testing.T) {
	t.Parallel()
	q := newQuotaHarness(t)

	q.upsert(sessionWithStatus("s-second", SessionStatusRunning, recent(0)))
	if got := q.next(); got != "s-second" {
		t.Fatalf("announced %q, want s-second (within the quota)", got)
	}
	q.upsert(sessionWithStatus("s-third", SessionStatusRunning, recent(1)))
	q.upsert(sessionWithStatus("s-done", SessionStatusEnded, recent(2)))
	if got := q.next(); got != "s-done" {
		t.Fatalf("announced %q next, want s-done: s-third was past the quota and must not be announced", got)
	}

	// Updates to stored sessions always go through, at the quota or not: an update to a running
	// one, and an ended one reported running again -- which a mirrored session does whenever it
	// wakes, and which must not leave its row saying `ended` about a live session.
	q.upsert(sessionWithStatus("s-second", SessionStatusRunning, recent(3)))
	if got := q.next(); got != "s-second" {
		t.Fatalf("announced %q, want the update to s-second", got)
	}
	q.upsert(sessionWithStatus("s-done", SessionStatusRunning, recent(4)))
	if got := q.next(); got != "s-done" {
		t.Fatalf("announced %q, want s-done waking up even at the quota", got)
	}

	// Ending sessions makes room for a new one.
	q.upsert(sessionWithStatus("s-second", SessionStatusEnded, recent(5)))
	q.upsert(sessionWithStatus("s-done", SessionStatusEnded, recent(6)))
	_, _ = q.next(), q.next()
	q.upsert(sessionWithStatus("s-third", SessionStatusRunning, recent(7)))
	if got := q.next(); got != "s-third" {
		t.Fatalf("announced %q, want s-third now that a slot is free", got)
	}
}

// TestARunningRowNobodyEndedStopsCountingAfterTheWindow: a daemon that crashed never reports its
// running sessions ended, and without a window those rows would hold the machine at its limit
// forever.
func TestARunningRowNobodyEndedStopsCountingAfterTheWindow(t *testing.T) {
	t.Parallel()
	q := newQuotaHarness(t)
	stale := time.Now().UTC().Add(-2 * runningSessionWindow).Format("2006-01-02T15:04:05.000Z")
	q.upsert(sessionWithStatus("s-abandoned", SessionStatusRunning, stale))
	if got := q.next(); got != "s-abandoned" {
		t.Fatalf("announced %q, want s-abandoned (within the quota when written)", got)
	}
	q.upsert(sessionWithStatus("s-new", SessionStatusRunning, recent(0)))
	if got := q.next(); got != "s-new" {
		t.Fatalf("announced %q, want s-new: a running row untouched for two days must not count", got)
	}
}

// TestAHelloCarryingMoreThanTheQuotaAnnouncesOnlyWhatFits: the hello's session list goes through the
// same check, one session at a time.
func TestAHelloCarryingMoreThanTheQuotaAnnouncesOnlyWhatFits(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), func(c *Config) { c.MaxRunningSessionsPerMachine = 1 })
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(2*time.Second, "registry")

	// A quota of one (the fixture's own session is outside the window): of three new running
	// sessions in the hello, only the first fits. The ended one always goes through.
	m := h.dial(t)
	m.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	m.sendJSON("uplink", "", map[string]any{
		"type": "uplink.hello",
		"sessions": []any{
			sessionWithStatus("s-h1", SessionStatusRunning, recent(0)),
			sessionWithStatus("s-h2", SessionStatusRunning, recent(1)),
			sessionWithStatus("s-h3", SessionStatusRunning, recent(2)),
			sessionWithStatus("s-h-end", SessionStatusEnded, recent(3)),
		},
	})
	var announced []string
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && len(announced) < 2 {
		envelope := owner.nextEvent(time.Until(deadline))
		if envelope.Type != "registry" {
			continue
		}
		payload := decodeEvent(t, envelope)
		if payload["type"] != "registry.session.upsert" {
			continue
		}
		session, _ := payload["session"].(map[string]any)
		id, _ := session["sessionId"].(string)
		announced = append(announced, id)
	}
	if len(announced) != 2 || announced[0] != "s-h1" || announced[1] != "s-h-end" {
		t.Fatalf("the hello announced %v, want [s-h1 s-h-end]: s-h2 and s-h3 are past the quota", announced)
	}
}

func TestTheRunningSessionQuotaDefaults(t *testing.T) {
	t.Parallel()
	cfg, err := LoadConfig(envMap(rateLimitEnv(t)))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.MaxRunningSessionsPerMachine != DefaultMaxRunningSessionsPerMachine {
		t.Fatalf("quota %d by default, want %d", cfg.MaxRunningSessionsPerMachine, DefaultMaxRunningSessionsPerMachine)
	}
	env := rateLimitEnv(t)
	env[EnvMaxRunningSessionsPerMachine] = "7"
	if cfg, err := LoadConfig(envMap(env)); err != nil || cfg.MaxRunningSessionsPerMachine != 7 {
		t.Fatalf("quota %v (err %v), want 7", cfg, err)
	}
	for _, bad := range []string{"0", "-3", "many"} {
		env[EnvMaxRunningSessionsPerMachine] = bad
		if _, err := LoadConfig(envMap(env)); err == nil {
			t.Errorf("%s=%q was accepted", EnvMaxRunningSessionsPerMachine, bad)
		}
	}
}
