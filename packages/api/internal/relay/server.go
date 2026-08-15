package relay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/auth"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/tokens"
)

// Verifier is the token check. `*auth.Verifier` satisfies it, and it is stated as an interface
// for one reason: so this package cannot grow a second verifier. There is one implementation,
// it is the one `cadre-api` uses on its own routes, and the seam exists so a test can inject a
// clock rather than so an alternative can be written.
type Verifier interface {
	Verify(ctx context.Context, token string) (auth.Principal, error)
}

// Config is what a Server needs. Every field is required except Logger.
type Config struct {
	Store    Store
	Verifier Verifier
	Logger   *slog.Logger
	// HandshakeTimeout defaults to the protocol's HandshakeTimeout.
	HandshakeTimeout time.Duration
	// MaxMessageBytes defaults to the protocol's MaxMessageBytes.
	MaxMessageBytes int64
}

// Server is the `/relay/v1` ingress. Safe for concurrent use.
type Server struct {
	store            Store
	verifier         Verifier
	log              *slog.Logger
	hub              *Hub
	handshakeTimeout time.Duration
	maxMessageBytes  int64
	nextID           atomic.Uint64
	// revocations is installed by NewRevocationWatcher, before anything is served, and is nil
	// when no watcher runs (a relay with no epoch database -- see cmd/cadre-relay). Read on every
	// handshake; see dropIfRevoked.
	revocations atomic.Pointer[RevocationWatcher]
}

func NewServer(config Config) (*Server, error) {
	switch {
	case config.Store == nil:
		return nil, errors.New("relay: a server needs a store")
	case config.Verifier == nil:
		return nil, errors.New("relay: a server needs a token verifier")
	}
	logger := config.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	timeout := config.HandshakeTimeout
	if timeout <= 0 {
		timeout = HandshakeTimeout
	}
	limit := config.MaxMessageBytes
	if limit <= 0 {
		limit = MaxMessageBytes
	}
	return &Server{
		store:            config.Store,
		verifier:         config.Verifier,
		log:              logger,
		hub:              NewHub(),
		handshakeTimeout: timeout,
		maxMessageBytes:  limit,
	}, nil
}

// Handler mounts the ingress on Path and nothing else.
//
// Every other path is 404. That is the whole HTTP surface of this binary: §9's REST work is a
// later slice, and a relay that answered something on `/` would be claiming to serve it.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.Handle(Path, s)
	return mux
}

// ServeHTTP upgrades one request.
//
// No subprotocol is negotiated and no query parameter is read (§1) -- in particular not a
// token, which is the point of putting the credential in the first message: query strings land
// in access logs, proxy logs and Referer headers.
//
// InsecureSkipVerify is set, and the reason is not laziness. coder/websocket's Origin check
// compares the Origin header's host against the Host header, which is a browser-CSRF defence
// for a cookie-authenticated endpoint. This endpoint has no ambient authority at all: it is
// unauthenticated until a `hello` carries a bearer token, and a browser cannot be made to send
// one it does not have. Meanwhile the check breaks every non-browser client -- the daemon, the
// CLI, the conformance suite -- behind any reverse proxy that rewrites Host. The TypeScript
// ingress performs no origin check either, so enabling one here would be a behavioural
// divergence dressed as hardening.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	socket, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		// Accept has already written a response.
		s.log.Debug("relay: upgrade refused", "error", err)
		return
	}
	socket.SetReadLimit(s.maxMessageBytes)

	conn := newConn(fmt.Sprintf("go-%d", s.nextID.Add(1)), socket, s.hub)
	s.serve(r.Context(), conn)
}

// serve is the read loop: handshake, then dispatch until the peer or the relay closes.
func (s *Server) serve(ctx context.Context, conn *Conn) {
	defer s.hub.remove(conn)

	// The handshake deadline is a timer rather than a context on the first Read, because the two
	// produce different close codes: a cancelled Read tears the socket down without a close
	// frame, and §3 requires 4408.
	//
	// A compare-and-swap decides the race between the deadline and a successful handshake, not a
	// "has it finished yet" check. The first version read a `done` channel and could be
	// descheduled between reading it and closing the connection -- so a handshake that had
	// already succeeded and sent `ready` could be torn down with 4408 afterwards. Caught by an
	// independent review. With a CAS exactly one side wins: either the timer closes the
	// connection and no `ready` is ever written, or `ready` goes out and the timer can no longer
	// fire. `settled` is the seam through which handshake learns which.
	var settled atomic.Bool
	timer := time.AfterFunc(s.handshakeTimeout, func() {
		if settled.CompareAndSwap(false, true) {
			conn.closeWith(CloseHandshakeTimeout, "handshake timeout")
		}
	})
	defer timer.Stop()

	principal, ok := s.handshake(ctx, conn, &settled)
	timer.Stop()
	if !ok {
		return
	}
	conn.principal = principal

	// The rooms a principal holds from the handshake. A user joins `user:<id>` so a machine
	// can address a targeted frame at them; a machine joins `uplink:<id>` so a client's frame
	// can reach it.
	//
	// A user's *visibility* rooms -- `ws:<id>` and `share:<id>` -- are not joined, because
	// nothing in this slice emits a registry event to address to them. See the package doc.
	//
	// Named by principalRoom rather than concatenated here, because the revocation sweep has to
	// address the *same* room from an outbox subject: two spellings of one fact is how a
	// revocation ends up sweeping a room nothing joins.
	if room, ok := principalRoom(principal.Kind, principal.ID); ok {
		s.hub.join(conn, room)
		// Publish, then re-check. The token was verified against a floor read *before* this
		// connection was in any room, so a revocation that landed in between would have swept an
		// empty room and been consumed. RevocationWatcher's package comment has the ordering
		// argument in full; the short version is that one of the two always sees the other.
		if s.dropIfRevoked(conn, room) {
			return
		}
	}

	for {
		messageType, raw, err := conn.ws.Read(ctx)
		if err != nil {
			// Includes the peer's close, a read past the size ceiling (coder/websocket has
			// already answered 1009), and the HTTP server's context going away.
			conn.closeWith(int(websocket.StatusNormalClosure), "")
			return
		}
		if messageType != websocket.MessageText {
			// Never valid: everything on this seam is sealed base64 inside a JSON payload
			// (§7). Refused rather than dropped so an implementer finds out immediately.
			conn.closeWith(CloseProtocol, "binary frames are not supported")
			return
		}
		envelope, err := DecodeEnvelope(raw)
		if err != nil {
			// Ignored, not refused (§2). Only the *first* message has to be well formed.
			continue
		}
		s.dispatch(ctx, conn, envelope)
	}
}

// handshake reads the first message and authenticates it (§3).
//
// # Pipelining is served by not reading, which is a divergence worth naming
//
// §3 allows a client to send `hello` and its first `room` in the same tick, and says the relay
// queues up to 64 KiB of that and closes 4400 beyond it. This implementation authenticates
// *synchronously* in the read loop, so there is no queue: anything the client pipelined stays
// in the socket receive buffer and is read, in order, the moment the handshake completes. The
// promise §3 actually makes to a client -- pipelined messages are processed in order after
// `ready` -- holds. The 64 KiB bound is unobservable here, and a client that exceeded it is
// served rather than closed. Recorded in the findings note as a place the document specifies
// an artifact of one implementation's event loop as if it were wire behaviour.
func (s *Server) handshake(ctx context.Context, conn *Conn, settled *atomic.Bool) (auth.Principal, bool) {
	messageType, raw, err := conn.ws.Read(ctx)
	if err != nil {
		// The peer went away, or the handshake timer closed the socket under us. Either way
		// the close code is already decided.
		conn.closeWith(CloseProtocol, "no hello")
		return auth.Principal{}, false
	}
	if messageType != websocket.MessageText {
		conn.closeWith(CloseProtocol, "binary frames are not supported")
		return auth.Principal{}, false
	}
	envelope, err := DecodeEnvelope(raw)
	if err != nil || envelope.Type != "hello" {
		conn.closeWith(CloseProtocol, "expected hello")
		return auth.Principal{}, false
	}
	hello, ok := DecodeHello(envelope.Data)
	if !ok {
		conn.closeWith(CloseUnauthorized, "unauthorized")
		return auth.Principal{}, false
	}

	principal, err := s.verifier.Verify(ctx, hello.Token)
	if err != nil {
		// One verdict, whatever the rule was: §3 says a refusal says nothing beyond the code.
		// The reason goes to the log, where an operator can see it and a peer cannot.
		s.log.Info("relay: handshake refused", "connection", conn.id, "error", err)
		conn.closeWith(CloseUnauthorized, "unauthorized")
		return auth.Principal{}, false
	}
	if principal.Kind != tokens.KindUser && principal.Kind != tokens.KindMachine {
		// Unreachable through auth.Verifier, which refuses any other kind. Kept because
		// everything below branches on the kind, and "some third kind reaches a handler" is
		// the failure this file must not have.
		conn.closeWith(CloseUnauthorized, "unauthorized")
		return auth.Principal{}, false
	}

	// The deadline's other half. Claiming `settled` here means the timer can no longer fire;
	// losing it means the timer already closed this connection, so `ready` must not be written
	// and the caller must not treat the principal as admitted.
	if !settled.CompareAndSwap(false, true) {
		return auth.Principal{}, false
	}
	conn.send(mustEncode(Envelope{
		Type: "ready",
		ID:   envelope.ID,
		Data: readyData(principal),
	}))
	return principal, true
}

// dispatch routes one decoded envelope by `type` (§4).
//
// An unknown type is ignored and never refused: the protocol grows additively (architecture
// §2.2), and a client speaking a newer relay's vocabulary must not be disconnected for it. A
// repeated `hello` lands here too -- identity is fixed at the handshake (§3).
func (s *Server) dispatch(ctx context.Context, conn *Conn, envelope Envelope) {
	isUser := conn.principal.IsUser()
	switch envelope.Type {
	case "room":
		if !isUser {
			// §5's one deliberate divergence from socket.io, and it is in the document: a
			// machine principal gets `{"ok":false}` here, where socket.io registers no `room`
			// listener at all and leaves the client's callback pending forever.
			s.ackIfCorrelated(conn, envelope, false)
			return
		}
		s.ackIfCorrelated(conn, envelope, s.onRoom(ctx, conn, envelope.Data))
	case "frame":
		if isUser {
			s.onUserFrame(conn, envelope.Data)
			return
		}
		s.onMachineFrame(conn, envelope.Data)
	case "signal":
		if isUser {
			s.onUserSignal(conn, envelope.Data)
			return
		}
		s.onMachineSignal(conn, envelope.Data)
	case "uplink":
		// Out of scope for this slice and dropped in silence, because every uplink message is
		// a *write* against tables §10.1 has this service reading read-only. See the package
		// doc for the full list and for what a machine still gets: forwarding works.
		if !isUser {
			s.log.Debug("relay: dropping an uplink message; the registry write side is not in this slice",
				"machine", conn.principal.ID)
		}
	default:
	}
}

// ackIfCorrelated answers a `room` request that carried a correlation id (§5).
//
// A request with no id is processed and not answered, matching socket.io, where the ack
// callback is optional and a client that passes none never learns the verdict.
// An id that is present and *empty* is still an id: the other implementation admits `""` and
// acks it, so a client correlating on it is answered there and must be answered here.
func (s *Server) ackIfCorrelated(conn *Conn, envelope Envelope, ok bool) {
	if envelope.ID == nil {
		return
	}
	conn.send(ack(envelope.ID, ok))
}

// onRoom authorizes and applies a room request (§4.1).
//
// Every denial is `false` and they are indistinguishable: a machine that does not exist and a
// machine this user may not see produce the same answer, which is the uniform deny the
// TypeScript relay gives and the reason a client cannot probe for machine ids here.
func (s *Server) onRoom(ctx context.Context, conn *Conn, data []byte) bool {
	request, err := DecodeRoomRequest(data)
	if err != nil {
		// Includes a `type` this relay does not serve. Fail closed: a room request naming a
		// scope that is out of scope is denied, not silently accepted.
		return false
	}
	userID := conn.principal.ID

	if request.Type == RoomSessionLeave {
		// Always succeeds, and needs no authorization: leaving a room you are not in is a
		// no-op, and leaving one you are in is your right.
		s.hub.leave(conn, "session:"+request.SessionID)
		return true
	}

	// The machine the request is about. For a session join that is the session's machine, so a
	// session id that names no session denies -- with the same `false` as a session on a
	// machine this user cannot see.
	machineID := request.MachineID
	if request.Type == RoomSessionJoin {
		session, err := s.store.FindSession(ctx, request.SessionID)
		if err != nil {
			s.logStoreError(err, "find session", conn)
			return false
		}
		machineID = session.MachineID
	}

	machine, err := s.store.FindMachine(ctx, machineID)
	if err != nil {
		s.logStoreError(err, "find machine", conn)
		return false
	}

	// The scope carries the *found* machine's id, not the requested one, exactly as
	// `live-core.ts` passes `machine?.id`. Identical when the row exists, and the difference
	// only shows up on a path that has already denied.
	scope := RoleScope{MachineID: machine.ID}
	if request.Type == RoomSessionJoin {
		scope.SessionID = request.SessionID
	}
	role, err := EffectiveRole(ctx, s.store, userID, scope)
	if err != nil {
		s.logStoreError(err, "resolve the effective role", conn)
		return false
	}
	if !CanRead(role) {
		return false
	}

	if request.Type == RoomMachineJoin {
		s.hub.join(conn, "machine:"+machine.ID)
		return true
	}
	s.hub.join(conn, "session:"+request.SessionID)
	// The TypeScript relay also registers a relay viewer and emits `presence` here. Presence
	// is out of this slice (it needs the tracker's write side), so a client joining a session
	// through this relay is authorized and forwarded to, and is not announced to the machine.
	return true
}

// onUserFrame forwards a client's frame to the machine's uplink (§4.1).
func (s *Server) onUserFrame(conn *Conn, data []byte) {
	frame, err := DecodeFrame(data)
	if err != nil {
		return // dropped in silence, exactly as a failed `safeParse` is
	}
	if !s.hub.in(conn, frame.Room(frame.MachineID)) {
		return // not authorized for this scope
	}
	// senderUserId is relay-verified and always overwritten; targetUserId is daemon-only and
	// is stripped. Neither is trusted from a client -- which is the whole of 3R's sender
	// identity, and is why these two lines are the ones the conformance suite asserts on.
	frame.SenderUserID = pointer(conn.principal.ID)
	frame.TargetUserID = nil
	s.hub.emit(event("frame", frame), "uplink:"+frame.MachineID)
}

// onUserSignal forwards a client's signal to the machine's uplink, under the same
// authorization a machine-scoped frame gets.
func (s *Server) onUserSignal(conn *Conn, data []byte) {
	signal, err := DecodeSignal(data)
	if err != nil {
		return
	}
	if !s.hub.in(conn, "machine:"+signal.MachineID) {
		return
	}
	signal.SenderUserID = pointer(conn.principal.ID)
	signal.TargetUserID = nil
	s.hub.emit(event("signal", signal), "uplink:"+signal.MachineID)
}

// onMachineFrame forwards a machine's frame to the room it addresses, or to one user (§4.2).
//
// A frame whose `machineId` is not this machine's own is dropped. That check is what stops an
// enrolled machine from injecting traffic into another machine's rooms, and it is the reason
// the room name below is built from the *authenticated* id rather than from the payload.
func (s *Server) onMachineFrame(conn *Conn, data []byte) {
	frame, err := DecodeFrame(data)
	if err != nil || frame.MachineID != conn.principal.ID {
		return
	}
	if frame.TargetUserID != nil && *frame.TargetUserID != "" {
		s.hub.emit(event("frame", frame), "user:"+*frame.TargetUserID)
		return
	}
	s.hub.emit(event("frame", frame), frame.Room(conn.principal.ID))
}

// onMachineSignal returns a machine's answer to the addressed user alone (§4.2).
//
// Without a `targetUserId` it is dropped: machine signaling always replies to a specific
// offerer, and a signal broadcast to a room would hand one peer's SDP to another.
func (s *Server) onMachineSignal(conn *Conn, data []byte) {
	signal, err := DecodeSignal(data)
	if err != nil || signal.MachineID != conn.principal.ID {
		return
	}
	if signal.TargetUserID == nil || *signal.TargetUserID == "" {
		return
	}
	s.hub.emit(event("signal", signal), "user:"+*signal.TargetUserID)
}

// logStoreError records the difference the wire cannot carry.
//
// A missing row and an unreachable database are one verdict to the client (§4.1's uniform
// deny) and must not be one line in the log: the first is a client asking about something that
// is not there, the second is an outage. ErrNotFound is therefore dropped at debug and
// everything else is a warning.
func (s *Server) logStoreError(err error, what string, conn *Conn) {
	if errors.Is(err, ErrNotFound) {
		s.log.Debug("relay: denying a room request", "reason", what, "connection", conn.id)
		return
	}
	s.log.Warn("relay: a store read failed, denying the request",
		"operation", what, "connection", conn.id, "error", err)
}

// dropIfRevoked closes a just-joined connection that a revocation already passed over, and
// reports whether it did.
//
// The second half of the publish-then-re-check pair described on RevocationWatcher. It is a map
// lookup, not a database read: the authoritative floor was already read by the verifier, and what
// this closes is the window between that read and the join.
//
// It runs *after* `ready` has been sent, which is not a problem worth reordering for: the client
// receives `ready` and then `revoked` and then the close, which is a client that was admitted and
// immediately revoked -- an accurate account of what happened, and one it already has to handle,
// since a bump one millisecond later produces exactly the same three messages.
func (s *Server) dropIfRevoked(conn *Conn, room string) bool {
	watcher := s.revocations.Load()
	if watcher == nil {
		return false
	}
	notice, ok := watcher.notice(room)
	if !ok {
		return false
	}
	if aze := conn.principal.Aze; aze != nil && *aze >= notice.Epoch {
		return false
	}
	// Losing the claim means a sweep is already dropping this connection, so the terminal event
	// is on its way and this goroutine's job is only to stop serving it.
	if conn.claimTerminal() {
		conn.send(event("revoked", notice))
		conn.closeWith(CloseRevoked, "revoked")
	}
	s.log.Info("relay: dropped a connection that authenticated into a revocation",
		"connection", conn.id, "principal", conn.principal.ID, "epoch", notice.Epoch)
	return true
}

// readyData is the `ready` payload: the principal the relay authenticated (§3).
//
// `aze` is deliberately absent. The claim is the relay's business, not the client's, and a
// client that learned its own epoch would have one more thing to get wrong on reconnect.
func readyData(principal auth.Principal) []byte {
	type wirePrincipal struct {
		Kind string `json:"kind"`
		ID   string `json:"id"`
	}
	payload, err := json.Marshal(struct {
		Principal wirePrincipal `json:"principal"`
	}{Principal: wirePrincipal{Kind: string(principal.Kind), ID: principal.ID}})
	if err != nil {
		return nil
	}
	return payload
}
