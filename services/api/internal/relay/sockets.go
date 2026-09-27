package relay

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"strconv"
	"sync"
	"time"
)

// # The connection cap on `/relay/v1` (#747)
//
// ExemptPaths explains why the WebSocket upgrade is not behind the request-rate limiter, and names
// what it leaves open: an anonymous caller can open sockets and hold each for HandshakeTimeout
// without authenticating. The tool for that is a connection count, and this is it. Three bounds,
// each checked before `websocket.Accept`, so a refused socket costs one HTTP response and nothing
// else:
//
//  1. **Unauthenticated sockets per client** (SocketLimits.PendingPerClient). A socket is pending
//     from the upgrade until its `hello` is admitted. This is the anonymous-hold vector, so it is
//     the tight one. An honest client holds one pending socket for a handshake's round trips; the
//     default leaves room for a large office NAT reconnecting at once after a relay restart,
//     since clients redial on the same backoff schedule.
//  2. **All sockets per client** (SocketLimits.PerClient), pending or authenticated. A person runs
//     a desktop connection per machine plus a daemon per machine, so an office of fifty behind one
//     NAT can legitimately hold a few hundred; the default is several times that and far below
//     what exhausts a node.
//  3. **All sockets on this node** (SocketLimits.Total). The ceiling a flood from many addresses
//     meets once the per-client caps no longer bind.
//
// "Client" is the address internal/ratelimit resolves, under the same TRUST_PROXY posture and the
// same IPv6 /64 grouping (ratelimit.BucketKey), so the two limiters agree on who a caller is.
//
// # Per node, deliberately not in Redis
//
// A connection count is a gauge, not a window: it must go down exactly when a socket closes. Kept
// in Redis, a node that crashed would leave its sockets counted forever against addresses that no
// longer hold them -- a cap that ratchets into a lockout. So each node counts its own sockets, and
// N nodes admit N times the per-client cap between them. Behind a load balancer that is still a
// bound proportional to the node count, not to the attacker's patience.
//
// # Why a refused upgrade is an HTTP status
//
// A browser cannot read the status of a failed upgrade (ExemptPaths, point 2), so a person sees a
// generic connection failure either way; what matters is that the socket is never accepted. The
// daemon and the CLI see the status and back off through their reconnect loop.
//
// # What this does not bound
//
// Once authenticated, a socket leaves the tight bound, so one account can hold up to PerClient
// sockets per address it controls. That is a per-account quota, not a per-address one, and it
// belongs with the account's other soft quotas rather than here.

// Defaults for SocketLimits. See the type for what each bounds.
const (
	DefaultMaxPendingSocketsPerClient = 64
	DefaultMaxSocketsPerClient        = 1024
	DefaultMaxSockets                 = 20_000
)

// SocketLimits bounds the WebSocket connections this node holds. A zero field takes its default;
// there is deliberately no spelling of "unlimited", for the reason ratelimit.ParsePolicy gives.
type SocketLimits struct {
	PendingPerClient int
	PerClient        int
	Total            int
}

// WithDefaults fills every zero field and makes the three bounds nest: a *defaulted* inner bound
// is clamped to the outer one, so an operator who tightens only the node ceiling on a small box
// gets a per-client bound no larger than it rather than a refusal to start or a bound that can
// never bind. Two explicitly set values that do not nest are LoadConfig's to refuse.
func (l SocketLimits) WithDefaults() SocketLimits {
	if l.Total <= 0 {
		l.Total = DefaultMaxSockets
	}
	if l.PerClient <= 0 {
		l.PerClient = DefaultMaxSocketsPerClient
	}
	if l.PendingPerClient <= 0 {
		l.PendingPerClient = DefaultMaxPendingSocketsPerClient
	}
	// The clamp is unconditional: for a defaulted inner bound it is the point, and explicit values
	// that do not nest reach here only from a programmatic Config (LoadConfig refuses them), where
	// the tighter bound is the one in force anyway.
	l.PerClient = min(l.PerClient, l.Total)
	l.PendingPerClient = min(l.PendingPerClient, l.PerClient)
	return l
}

// socketCounts is one client's sockets on this node.
type socketCounts struct{ pending, open int }

// socketLimiter counts sockets per client. Safe for concurrent use. Its map holds only clients with
// at least one live socket, so its size is bounded by Total.
type socketLimiter struct {
	limits  SocketLimits
	log     *slog.Logger
	now     func() time.Time
	mu      sync.Mutex
	clients map[string]*socketCounts
	total   int
	// Refusals are logged at most once per socketWarnEvery per kind: a cap that is refusing honest
	// users (most often a proxy that TRUST_PROXY does not know about, which puts everyone on one
	// address) must be visible, and a flood must not become a log flood.
	lastWarned [refusedTotal + 1]time.Time
	suppressed [refusedTotal + 1]uint64
}

// socketWarnEvery bounds how often one kind of refusal is logged.
const socketWarnEvery = time.Minute

func newSocketLimiter(limits SocketLimits, logger *slog.Logger) *socketLimiter {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	return &socketLimiter{
		limits: limits.WithDefaults(), log: logger, now: time.Now, clients: map[string]*socketCounts{},
	}
}

// socketRefusal says which bound refused a socket.
type socketRefusal int

const (
	socketAdmitted socketRefusal = iota
	refusedPendingPerClient
	refusedPerClient
	refusedTotal
)

// socketSlot is one admitted socket's place in the counts. authenticate and release are each
// idempotent, and release after authenticate gives back the right counter.
type socketSlot struct {
	limiter       *socketLimiter
	client        string
	mu            sync.Mutex
	authenticated bool
	released      bool
}

// admit counts one new, unauthenticated socket for client, or refuses it.
func (l *socketLimiter) admit(client string) (*socketSlot, socketRefusal) {
	l.mu.Lock()
	defer l.mu.Unlock()
	counts := l.clients[client]
	if counts == nil {
		counts = &socketCounts{}
	}
	refusal := socketAdmitted
	switch {
	case l.total >= l.limits.Total:
		refusal = refusedTotal
	case counts.pending+counts.open >= l.limits.PerClient:
		refusal = refusedPerClient
	case counts.pending >= l.limits.PendingPerClient:
		refusal = refusedPendingPerClient
	}
	if refusal != socketAdmitted {
		metricSocketRefusals.Inc(refusal.String())
		l.warnLocked(refusal, client)
		return nil, refusal
	}
	counts.pending++
	l.clients[client] = counts
	l.total++
	return &socketSlot{limiter: l, client: client}, socketAdmitted
}

// warnLocked logs a refusal, sampled. The caller holds l.mu. The client address is logged because
// it is what an operator needs to tell "one abuser" from "everyone behind the proxy".
func (l *socketLimiter) warnLocked(refusal socketRefusal, client string) {
	now := l.now()
	if !l.lastWarned[refusal].IsZero() && now.Sub(l.lastWarned[refusal]) < socketWarnEvery {
		l.suppressed[refusal]++
		return
	}
	suppressed := l.suppressed[refusal]
	l.lastWarned[refusal], l.suppressed[refusal] = now, 0
	l.log.Warn("relay: connection cap refused a WebSocket upgrade",
		"bound", refusal.String(), "client", client,
		"pending_per_client", l.limits.PendingPerClient, "per_client", l.limits.PerClient,
		"node", l.limits.Total, "node_open", l.total, "suppressed_since_last_warning", suppressed)
}

func (r socketRefusal) String() string {
	switch r {
	case refusedPendingPerClient:
		return "unauthenticated-per-client"
	case refusedPerClient:
		return "per-client"
	case refusedTotal:
		return "node"
	}
	return "admitted"
}

// authenticate moves the socket from pending to open: its `hello` was admitted.
func (s *socketSlot) authenticate() {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.authenticated || s.released {
		return
	}
	s.authenticated = true
	s.limiter.mu.Lock()
	defer s.limiter.mu.Unlock()
	counts := s.limiter.clients[s.client]
	counts.pending--
	counts.open++
}

// release gives the socket's slot back. Called once the connection has ended.
func (s *socketSlot) release() {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.released {
		return
	}
	s.released = true
	s.limiter.mu.Lock()
	defer s.limiter.mu.Unlock()
	counts := s.limiter.clients[s.client]
	if s.authenticated {
		counts.open--
	} else {
		counts.pending--
	}
	s.limiter.total--
	if counts.pending == 0 && counts.open == 0 {
		delete(s.limiter.clients, s.client)
	}
}

// counts is a snapshot for tests: (pending, open) for one client, and the node total.
func (l *socketLimiter) counts(client string) (pending, open, total int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if counts := l.clients[client]; counts != nil {
		pending, open = counts.pending, counts.open
	}
	return pending, open, l.total
}

// socketCloseAllowance is how long past the handshake deadline a pending socket can still hold its
// slot: the relay's own close drain plus the WebSocket close handshake's wait for the peer.
const socketCloseAllowance = CloseDrainTimeout + 5*time.Second

// socketLongRetry is the Retry-After for the bounds that long-lived authenticated sockets fill, for
// which there is no deadline to quote.
const socketLongRetry = 30 * time.Second

// refuseSocket answers a refused upgrade. The per-client refusals are 429 and the node ceiling is
// 503, because it says nothing about this caller. A pending-bound refusal quotes the longest a
// pending socket can hold its slot (handshake deadline plus close allowance); the other two quote
// socketLongRetry. The body is the same `{statusCode, error, message}` shape the request limiter
// writes.
func refuseSocket(w http.ResponseWriter, refusal socketRefusal, handshakeTimeout time.Duration) {
	status, message := http.StatusTooManyRequests, "too many unauthenticated connections from this address"
	retryAfter := handshakeTimeout + socketCloseAllowance
	switch refusal {
	case refusedPerClient:
		message, retryAfter = "too many connections from this address", socketLongRetry
	case refusedTotal:
		status, message = http.StatusServiceUnavailable, "this relay node is at its connection limit"
		retryAfter = socketLongRetry
	}
	retryAfterSeconds := int((retryAfter + time.Second - 1) / time.Second)
	header := w.Header()
	header.Set("Retry-After", strconv.Itoa(retryAfterSeconds))
	header.Set("Content-Type", "application/json; charset=utf-8")
	header.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	body, _ := json.Marshal(map[string]any{
		"statusCode": status, "error": http.StatusText(status), "message": message,
	})
	_, _ = w.Write(body)
}
