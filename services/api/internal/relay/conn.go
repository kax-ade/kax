package relay

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
)

// OutboundQueueDepth is how many messages may be waiting to be written to one peer before the
// relay gives up on it.
//
// # The protocol document specifies no backpressure at all, and this is what that costs
//
// `docs/relay-ws-protocol.md` says nothing about a slow reader, and neither does the
// TypeScript ingress: `ws.send` on a peer that has stopped reading buffers in the process,
// without limit, so one stalled client is unbounded relay memory. That is one of §9's stated
// reasons for the port -- "per-connection goroutines make per-socket backpressure natural" --
// so this implementation has a bound where the reference has none.
//
// **This is a deliberate divergence, and it is observable.** A peer that stops reading is
// disconnected here and merely accumulates there. 64 messages is roomier than any burst this
// slice can produce (a frame is forwarded to one room, and a client in one session receives
// one copy) and small enough that the worst case is bounded by `connections x 64 x 1 MiB` of
// *queued* rather than unbounded memory. The right long-term answer is per-socket rate
// limiting, which is not this slice.
const OutboundQueueDepth = 64

// WriteTimeout bounds one write to one peer.
//
// # This is not a nicety; without it the teardown deadlocks
//
// A peer that stops reading fills its TCP window, and `ws.Write` then blocks for as long as the
// peer likes. The first version of this file wrote with `context.Background()` and had
// `closeWith` wait for the writer to finish before closing the socket -- so the wait could never
// end, because closing the socket was the only thing that would have unblocked the write. The
// read loop's deferred teardown never ran, the connection stayed in its rooms forever, and a
// concurrent `send` overflowing into `closeOnce.Do` blocked *another* connection's goroutine
// behind it. Found by an independent review of the first slice, not by a test.
//
// Two things close that hole and both are here: every write carries a deadline, and closeWith's
// drain is bounded (CloseDrainTimeout). Ten seconds is far longer than a healthy peer needs for
// a message bounded at 1 MiB and short enough that a wedged one is reclaimed rather than leaked.
const WriteTimeout = 10 * time.Second

// CloseDrainTimeout bounds how long a coded close waits for the queue to reach the wire.
//
// The wait exists so a terminal event is *seen*: §4.3's `fenced` and `revoked` are written
// before the close, and a close frame that overtook them would leave a client with no reason.
// The bound exists so that guarantee is best-effort rather than unbounded -- a peer that is not
// reading gets closed instead of pinning a goroutine.
const CloseDrainTimeout = 2 * time.Second

// Conn is one live WebSocket connection.
//
// # Concurrency contract
//
// coder/websocket allows one concurrent reader and one concurrent writer, and nothing here
// violates that: the read loop is the only caller of Read, and the single writer goroutine
// started by newConn is the only caller of Write. Everything else -- a frame arriving from
// another connection's read loop, the handshake timer -- reaches this connection through the
// `out` channel or through closeWith, and never touches the socket directly.
//
// `rooms` is guarded by the Hub's mutex, not by a mutex here. The membership of a connection
// and the membership of a room are one fact written in two places, and one lock over both is
// the only way they cannot disagree.
//
// `out` is **never closed**. A closed channel would turn the ordinary race -- one connection's
// read loop forwarding a frame while another goroutine tears this connection down -- into a
// send-on-closed-channel panic, and there is no lock ordering that removes it without putting
// the fan-out behind a per-connection mutex. `done` carries the same signal without the
// hazard: after it is closed, a straggling send is dropped rather than fatal.
type Conn struct {
	id        string
	ws        *websocket.Conn
	hub       *Hub
	principal auth.Principal
	rooms     map[string]struct{}
	// removedFromHub is set by Hub.remove and guarded by the hub's mutex, like `rooms`.
	//
	// It is a tombstone, and it exists because a *join* can now arrive from a goroutine that is not
	// this connection's read loop. The visibility sweep snapshots connections, reads the database --
	// bounded, but not instant -- and then joins rooms; if the teardown ran in between, an
	// unconditional join would put a dead connection back into the room maps. Nothing would ever
	// take it out again: the teardown has already run once, and the sweep that would find it looks
	// in `user:<id>`, which the teardown also cleared. See Hub.joinLocked.
	removedFromHub bool
	// attachments maps every `session:` and `machine:` room this connection holds to the machine
	// that room's `room` request was authorized against. Guarded by the hub's mutex, like `rooms`,
	// and kept in step with it by Hub.joinAttachment and Hub.leaveLocked.
	//
	// It is what makes a routed frame's authorization one map read rather than a store read: a
	// client's session-scoped frame names both a session and a machine, and membership of the
	// session room alone says nothing about which machine the frame may go to. See
	// Server.onUserFrame. Nil until the first attachment.
	attachments map[string]attachment
	// viewer is a user connection's presence state, published by Server.attach so the attachment
	// re-check -- which runs on another goroutine and holds only the Conn -- can retire the relay
	// viewer of a session room it leaves (Server.evictViewer). Nil for a machine principal and
	// before attach.
	viewer atomic.Pointer[userState]

	out  chan []byte
	done chan struct{}
	// writerDone is closed when the writer goroutine returns, so closeWith can let the queue
	// reach the wire before the close frame does. §4.3's terminal events depend on that
	// ordering: "the relay writes the event before closing, so a client that reads until the
	// close sees why".
	writerDone chan struct{}
	closeOnce  sync.Once
	// claimed is set by whichever terminal path took ownership of this connection's teardown.
	// See claimTerminal.
	claimed atomic.Bool
	// lease is the F1 writer lease this uplink presented, and nil until an `uplink.hello` claims
	// one -- which is most connections, since only a machine principal can claim and a hello may
	// legitimately omit the claim.
	//
	// An atomic pointer rather than a plain field because it is written by this connection's own
	// read loop and read by FenceGuard's sweep goroutine. Written once in practice: a daemon
	// presents one lease per process, and a re-presented claim writes the same pair.
	//
	// It lives here rather than in a map on the machine registry so that there is exactly one
	// lifetime to reason about -- the connection's. A parallel map would need removing on every
	// teardown path, and a leaked entry would be a claim compared against a socket that no longer
	// exists.
	lease atomic.Pointer[FenceClaim]
	// slot is this socket's place in the connection cap (sockets.go). Nil for a Conn built
	// without one, which every method on it tolerates.
	slot *socketSlot

	// Lifecycle diagnostics (#749). requestID is the upgrade request's id, so the three log lines a
	// socket produces (opened, authenticated, closed) join to the access line and to what the
	// client saw in its 101. The counters are the socket's traffic after the handshake. closeCode
	// and closeReason are written once, by whichever of closeWith and abort wins closeOnce.
	requestID   string
	openedAt    time.Time
	messagesIn  atomic.Int64
	bytesIn     atomic.Int64
	messagesOut atomic.Int64
	bytesOut    atomic.Int64
	closeCode   atomic.Int64
	closeReason atomic.Pointer[string]
	// peerClose is the close code the *peer* sent first, or 0. Set only when this side had not
	// already begun closing -- see notePeerClose.
	peerClose atomic.Int64
}

func newConn(id string, socket *websocket.Conn, hub *Hub) *Conn {
	conn := &Conn{
		id:         id,
		ws:         socket,
		hub:        hub,
		rooms:      make(map[string]struct{}),
		out:        make(chan []byte, OutboundQueueDepth),
		done:       make(chan struct{}),
		writerDone: make(chan struct{}),
	}
	go conn.writeLoop()
	return conn
}

// writeDeadlineCtx is a single-goroutine reusable timeout context for Conn.writeLoop.
// While healthy writes complete before WriteTimeout, the single time.Timer is simply Reset/Stopped
// with zero per-message timerCtx or channel allocations. Once the timer fires on a stalled write,
// write() aborts the connection and writeLoop exits immediately, so `done` is never reused after close.
type writeDeadlineCtx struct {
	mu       sync.Mutex
	deadline time.Time
	done     chan struct{}
	expired  atomic.Bool
	timer    *time.Timer
}

func newWriteDeadlineCtx() *writeDeadlineCtx {
	ctx := &writeDeadlineCtx{done: make(chan struct{})}
	ctx.timer = time.AfterFunc(time.Hour, func() {
		ctx.mu.Lock()
		if !ctx.expired.Swap(true) {
			close(ctx.done)
		}
		ctx.mu.Unlock()
	})
	ctx.timer.Stop()
	return ctx
}

func (w *writeDeadlineCtx) arm(timeout time.Duration) {
	w.mu.Lock()
	w.deadline = time.Now().Add(timeout)
	w.timer.Reset(timeout)
	w.mu.Unlock()
}

func (w *writeDeadlineCtx) disarm() bool {
	stopped := w.timer.Stop()
	return stopped && !w.expired.Load()
}

func (w *writeDeadlineCtx) Deadline() (time.Time, bool) {
	w.mu.Lock()
	d := w.deadline
	w.mu.Unlock()
	return d, true
}

func (w *writeDeadlineCtx) Done() <-chan struct{} { return w.done }

func (w *writeDeadlineCtx) Err() error {
	if w.expired.Load() {
		return context.DeadlineExceeded
	}
	return nil
}

func (w *writeDeadlineCtx) Value(any) any { return nil }

// writeLoop is the only writer.
func (c *Conn) writeLoop() {
	defer close(c.writerDone)
	wctx := newWriteDeadlineCtx()
	defer func() { wctx.timer.Stop() }()
	for {
		select {
		case <-c.done:
			// Drain what is already queued before returning, so a terminal event queued
			// immediately before the close still reaches the wire.
			for {
				select {
				case payload := <-c.out:
					if !c.write(&wctx, payload) {
						return
					}
				default:
					return
				}
			}
		case payload := <-c.out:
			if !c.write(&wctx, payload) {
				return
			}
		}
	}
}

// write puts one message on the wire, and reports whether the connection is still usable.
//
// A failed or timed-out write tears the connection down here rather than leaving it to the read
// loop. coder/websocket does close the socket on any method error, including a context
// expiry -- so the read loop *would* unblock -- but relying on that would make this file's
// correctness a property of the library's error handling. Closing `done` explicitly also stops
// further sends queueing into a connection nothing will drain.
func (c *Conn) write(wctx **writeDeadlineCtx, payload []byte) bool {
	ctx := *wctx
	ctx.arm(WriteTimeout)
	err := c.ws.Write(ctx, websocket.MessageText, payload)
	reusable := ctx.disarm()
	if err != nil {
		c.abortWith("write failed")
		return false
	}
	c.messagesOut.Add(1)
	c.bytesOut.Add(int64(len(payload)))
	metricFrames.Inc("out")
	metricBytes.Add(float64(len(payload)), "out")
	// If the goroutine was descheduled after ws.Write succeeded long enough for the timer to fire,
	// swap in a fresh writeDeadlineCtx instead of aborting a healthy connection.
	if !reusable {
		*wctx = newWriteDeadlineCtx()
	}
	return true
}

// abortWith severs the connection with no close frame, recording the cause for the close log line.
// Used where a coded close cannot be delivered: the peer is not reading, or the write that would
// carry it has just failed.
func (c *Conn) abortWith(reason string) {
	c.closeOnce.Do(func() {
		c.noteClose(-1, reason)
		close(c.done)
		_ = c.ws.CloseNow()
	})
}

// noteClose records how this connection ended. Only ever called inside closeOnce, so the first
// closer's account is the one kept. code -1 means no close frame was sent (an abort).
func (c *Conn) noteClose(code int, reason string) {
	c.closeCode.Store(int64(code))
	c.closeReason.Store(&reason)
}

// notePeerClose records a read error's close code as the peer's, but only if this side had not
// already started closing. When the relay closes first (a revocation, a fence, a protocol error),
// the peer's echoed close frame arrives as the pending Read's error too, and reading it as the
// peer's would blame the client for the relay's decision.
func (c *Conn) notePeerClose(err error) {
	if c.closing() {
		return
	}
	if code := websocket.CloseStatus(err); code != -1 {
		c.peerClose.CompareAndSwap(0, int64(code))
	}
}

// closeCause is what noteClose recorded, or (0, "") if the connection has not been closed by this
// side.
func (c *Conn) closeCause() (int, string) {
	reason := c.closeReason.Load()
	if reason == nil {
		return 0, ""
	}
	return int(c.closeCode.Load()), *reason
}

// send queues one already-serialized message.
//
// Never blocks. A full queue is a peer that has stopped reading, and the answer is to close it
// rather than to block the goroutine of whichever *other* connection was forwarding -- which
// on this path is a machine's uplink, so blocking would let one stalled viewer stall a machine.
func (c *Conn) send(payload []byte) {
	if payload == nil {
		return
	}
	select {
	case <-c.done:
		return
	default:
	}
	select {
	case c.out <- payload:
	case <-c.done:
	default:
		// No close frame with a reason: the peer is by definition not reading, so a coded close
		// would be one more message into a queue that is already full. abort is honest about
		// that -- and, unlike closeWith, it does not wait for the writer, so a fan-out goroutine
		// serving a whole room cannot be parked here by one wedged peer.
		c.abortWith("slow consumer: outbound queue full")
	}
}

// claimTerminal takes ownership of writing a terminal event and closing this connection,
// returning false if something already has.
//
// The claim exists because the close it precedes is **deferred**: §4.3's terminal events are
// written first and the close waits for them to drain, so a revocation sweep hands the close to
// its own goroutine rather than blocking the poll loop behind a peer that is not reading. Until
// that goroutine runs, the connection is neither closing nor out of its room -- so a second
// sweep, one event later in the same batch, would see a live connection, count it again and
// queue a second `revoked` onto a socket that is already going away.
//
// A compare-and-swap rather than a "has it started closing yet" read, for the same reason the
// handshake deadline uses one: exactly one side must win, and a read plus an act can be
// descheduled in between.
func (c *Conn) claimTerminal() bool { return c.claimed.CompareAndSwap(false, true) }

// terminalClaimed reports whether a terminal path has taken ownership of this connection.
//
// Read by the uplink handlers, and the reason is F1: `fenceOtherUplinks` claims the loser's
// terminal from the *winner's* goroutine and defers the close, so between the claim and the close
// reaching the wire the loser's own read loop is still running and its socket still has whatever it
// pipelined. Without this check a superseded writer keeps upserting sessions for a machine it no
// longer holds -- over the top of the host that does. `closing()` is not enough: it only becomes
// true once closeWith has run, which is one goroutine hop later.
//
// Advisory in the other direction and harmlessly so: a connection may be claimed the instant after
// this returns false, which is the ordinary race between two uplinks and ends with the same closed
// socket either way.
func (c *Conn) terminalClaimed() bool { return c.claimed.Load() }

// closing reports whether this connection has already begun tearing down.
//
// Needed because leaving the hub is not synchronous with closing: `done` is closed immediately,
// while the room membership is dropped by the read loop's deferred teardown once its Read
// unblocks. A revocation sweep that ran in that window would see a connection it has already
// dropped, count it again and queue a second terminal event onto a socket that is going away.
// Neither is harmful -- closeWith is once-only and send after `done` is discarded -- but a
// count that double-reports is a count an operator cannot use.
//
// Advisory, and cannot be otherwise: a connection may start closing the instant after this
// returns false. That is the ordinary race between a peer hanging up and the relay dropping it,
// and both orders end with the same closed socket.
func (c *Conn) closing() bool {
	select {
	case <-c.done:
		return true
	default:
		return false
	}
}

// closeWith closes the connection with a protocol close code, once.
//
// The order is the one `live-core.ts` arrived at for its terminal events: what is already
// queued is written first, then the close frame -- bounded by CloseDrainTimeout, so a peer that
// is not reading is severed rather than allowed to hold this goroutine.
func (c *Conn) closeWith(code int, reason string) {
	c.closeOnce.Do(func() {
		c.noteClose(code, reason)
		close(c.done)
		select {
		case <-c.writerDone:
		case <-time.After(CloseDrainTimeout):
			// The writer is stuck on a peer that stopped reading. Its own WriteTimeout will
			// reclaim it; this close does not wait for that.
		}
		// The error is dropped: every caller is already on a teardown path, and a close that
		// cannot be written is a socket that is already gone.
		_ = c.ws.Close(websocket.StatusCode(code), reason)
	})
}
