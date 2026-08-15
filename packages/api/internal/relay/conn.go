package relay

import (
	"context"
	"sync"

	"github.com/coder/websocket"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/auth"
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

	out  chan []byte
	done chan struct{}
	// writerDone is closed when the writer goroutine returns, so closeWith can let the queue
	// reach the wire before the close frame does. §4.3's terminal events depend on that
	// ordering: "the relay writes the event before closing, so a client that reads until the
	// close sees why".
	writerDone chan struct{}
	closeOnce  sync.Once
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

// writeLoop is the only writer.
//
// context.Background rather than a per-connection context: a write has to complete or fail on
// its own, and cancelling it mid-message would leave the peer holding half a frame with no
// close frame to explain it. The socket's own failure is the bound.
func (c *Conn) writeLoop() {
	defer close(c.writerDone)
	for {
		select {
		case <-c.done:
			// Drain what is already queued before returning, so a terminal event queued
			// immediately before the close still reaches the wire.
			for {
				select {
				case payload := <-c.out:
					if err := c.ws.Write(context.Background(), websocket.MessageText, payload); err != nil {
						return
					}
				default:
					return
				}
			}
		case payload := <-c.out:
			if err := c.ws.Write(context.Background(), websocket.MessageText, payload); err != nil {
				// The peer is gone. Returning stops the writes; the read loop is what notices
				// and tears the connection down. Senders are never blocked by this because
				// `send` never blocks.
				return
			}
		}
	}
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
		// No close frame with a reason: the peer is by definition not reading, so a coded
		// close would be one more message into a queue that is already full. CloseNow is
		// honest about that.
		c.closeOnce.Do(func() {
			close(c.done)
			_ = c.ws.CloseNow()
		})
	}
}

// closeWith closes the connection with a protocol close code, once.
func (c *Conn) closeWith(code int, reason string) {
	c.closeOnce.Do(func() {
		close(c.done)
		<-c.writerDone
		// The error is dropped: every caller is already on a teardown path, and a close that
		// cannot be written is a socket that is already gone.
		_ = c.ws.Close(websocket.StatusCode(code), reason)
	})
}
