package observe

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// RequestIDHeader is the header a client may send and will always get back.
const RequestIDHeader = "X-Request-Id"

// maxRequestIDLen bounds an honoured inbound id: long enough for a UUID or a W3C trace id, short
// enough that a caller cannot make every log line arbitrarily wide.
const maxRequestIDLen = 64

// maxPanicMessage bounds how much of a panic value reaches the access line.
const maxPanicMessage = 200

// maxErrorBody bounds what is held back for error-body rewriting. Every error body these services
// write is a handful of keys; anything larger is passed through untouched.
const maxErrorBody = 64 << 10

// requestInfo is the per-request record the middleware owns and handlers annotate. A pointer in
// the context rather than values, because the principal is learned *inside* the handler chain --
// by auth, after the middleware has already handed the request on -- and has to travel back out
// to the access line.
type requestInfo struct {
	id string

	mu        sync.Mutex
	kind      string
	principal string
	pattern   string
}

type requestInfoKey struct{}

func infoFrom(ctx context.Context) *requestInfo {
	info, _ := ctx.Value(requestInfoKey{}).(*requestInfo)
	return info
}

// RequestID returns the id carried by ctx, or "" outside a Middleware.
func RequestID(ctx context.Context) string {
	if info := infoFrom(ctx); info != nil {
		return info.id
	}
	return ""
}

// WithRequestID returns a context carrying id, for work that outlives its request but belongs to
// it (a WebSocket's lifetime) or that a test wants to stamp.
func WithRequestID(ctx context.Context, id string) context.Context {
	if info := infoFrom(ctx); info != nil && info.id == id {
		return ctx
	}
	return context.WithValue(ctx, requestInfoKey{}, &requestInfo{id: id})
}

// NotePrincipal records who a request authenticated as, for the access line. Called by auth once a
// credential verifies; a no-op outside a Middleware. The id is hashed at the point it is logged,
// never stored in the clear anywhere else.
func NotePrincipal(ctx context.Context, kind, id string) {
	info := infoFrom(ctx)
	if info == nil {
		return
	}
	info.mu.Lock()
	info.kind, info.principal = kind, id
	info.mu.Unlock()
}

func (info *requestInfo) principalOf() (kind, principal string) {
	info.mu.Lock()
	defer info.mu.Unlock()
	return info.kind, info.principal
}

// Middleware is the observability chain both binaries put in front of everything: it assigns or
// honours a request id, records the access-log line, counts the request, and adds `requestId` to
// JSON error bodies. It is **outermost** -- outside the rate limiter -- so a 429 and a refused
// WebSocket upgrade are logged, counted and correlatable too.
type Middleware struct {
	logger *slog.Logger
	// Now is a test seam. Nil reads the wall clock.
	Now func() time.Time
	// GenerateID is a test seam. Nil mints 128 random bits as hex.
	GenerateID func() string
	// Quiet lists exact paths logged at debug rather than info: the container healthcheck asks
	// `/health` every few seconds, and a line per probe buries everything else. They are still
	// counted.
	Quiet map[string]struct{}
}

// NewMiddleware builds the chain. A nil logger discards.
func NewMiddleware(logger *slog.Logger, quiet ...string) *Middleware {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	set := make(map[string]struct{}, len(quiet))
	for _, p := range quiet {
		set[p] = struct{}{}
	}
	return &Middleware{logger: logger, Quiet: set}
}

func (m *Middleware) now() time.Time {
	if m.Now != nil {
		return m.Now()
	}
	return time.Now()
}

func (m *Middleware) generateID() string {
	if m.GenerateID != nil {
		return m.GenerateID()
	}
	var raw [16]byte
	// crypto/rand.Read does not fail on any supported platform (Go 1.24+ documents it as never
	// returning an error), so there is no fallback branch to keep honest.
	_, _ = rand.Read(raw[:])
	return hex.EncodeToString(raw[:])
}

// requestID honours an inbound id or mints one.
//
// The validation is an allowlist, and it is what makes echoing the value into a header, a JSON body
// and a log line safe: no CR or LF, no quote or backslash, no control byte, no space. Anything else
// -- including an empty or over-long value -- is replaced rather than sanitised, because a mangled
// client id is worse than a fresh one for correlation.
func (m *Middleware) requestID(r *http.Request) string {
	inbound := r.Header.Get(RequestIDHeader)
	if len(inbound) == 0 || len(inbound) > maxRequestIDLen {
		return m.generateID()
	}
	for i := 0; i < len(inbound); i++ {
		c := inbound[i]
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9':
		case c == '-' || c == '_' || c == '.' || c == ':':
		default:
			return m.generateID()
		}
	}
	return inbound
}

// Wrap returns the chain around next.
func (m *Middleware) Wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		info := &requestInfo{id: m.requestID(r)}
		// Before the handler runs, so it is on every response whatever writes it: a 101, a 429
		// from the limiter, a 404 from the mux.
		w.Header().Set(RequestIDHeader, info.id)

		recorder := &responseRecorder{ResponseWriter: w, status: http.StatusOK}
		inner := r.WithContext(context.WithValue(r.Context(), requestInfoKey{}, info))
		started := m.now()
		route := func() string {
			// http.ServeMux writes the matched pattern into the request it was *called with*,
			// which is `inner` here only if nothing between this middleware and the mux cloned it
			// -- and the rate limiter and auth both clone. Routes is the reliable path; Pattern is
			// the fallback for a chain with no clone in it.
			if routed := info.route(); routed != "" {
				return routed
			}
			if inner.Pattern != "" {
				return inner.Pattern
			}
			// No route matched: a genuine 404, or a request refused before routing (429).
			// Labelled as such rather than with the raw path, which is caller-chosen and unbounded.
			return "unmatched"
		}
		// A WebSocket's access line is written when the upgrade succeeds, not when the socket
		// closes hours later: a tester's "at 14:02" has to find it near 14:02. The relay's own
		// `connection closed` line is what records the socket's end. Found by an independent
		// review.
		recorder.onHijack = func() { m.record(r, info, recorder, route(), m.now().Sub(started), nil) }

		defer func() {
			if p := recover(); p != nil {
				// A panicking handler is the request an operator most needs to find, so it still
				// gets its line and its count before the panic continues to net/http.
				if !recorder.hijacked {
					// 500 only when nothing reached the wire. A handler that had already sent its
					// header gave the client that status (and a cut-off body); logging 500 would
					// describe a response nobody saw. An abort keeps its status for the same
					// reason, and because it is net/http's sanctioned way to abandon a response,
					// not a crash that should move the 5xx rate.
					if p != http.ErrAbortHandler && (!recorder.wroteHead || recorder.held != nil) {
						recorder.status = http.StatusInternalServerError
					}
					recorder.held = nil
					m.record(r, info, recorder, route(), m.now().Sub(started), p)
				}
				panic(p)
			}
		}()
		next.ServeHTTP(recorder, inner)
		recorder.finish(info.id)
		if !recorder.hijacked {
			m.record(r, info, recorder, route(), m.now().Sub(started), nil)
		}
	})
}

// route is the pattern Routes recorded, if the request reached a mux wrapped by it.
func (info *requestInfo) route() string {
	info.mu.Lock()
	defer info.mu.Unlock()
	return info.pattern
}

// Routes wraps a ServeMux so the pattern it matches is recorded for the access line and the
// metrics. It must sit *directly* around the mux: the mux writes the pattern into the request it
// is handed, which is this wrapper's `r`, and any clone between here and the outer middleware
// would hide it.
//
// The pattern is resolved *before* serving as well as read after, so it is known while the handler
// is still running -- which a WebSocket's access line, written at the upgrade, needs. That costs a
// second pattern match per request, which is deliberate: serving the handler mux.Handler returns
// would skip ServeHTTP's population of r.PathValue, which the routes read.
func Routes(mux *http.ServeMux) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		info := infoFrom(r.Context())
		if info != nil {
			if _, pattern := mux.Handler(r); pattern != "" {
				info.setPattern(pattern)
			}
		}
		mux.ServeHTTP(w, r)
		if info != nil && r.Pattern != "" {
			info.setPattern(r.Pattern)
		}
	})
}

func (info *requestInfo) setPattern(pattern string) {
	info.mu.Lock()
	info.pattern = pattern
	info.mu.Unlock()
}

// record writes the access line and the request-level metrics.
//
// Nothing here is a body, a query string, a raw path, an address or a plain identifier: see the
// package doc's privacy rule.
func (m *Middleware) record(r *http.Request, info *requestInfo, recorder *responseRecorder, route string, elapsed time.Duration, panicked any) {
	status := recorder.status
	if recorder.hijacked {
		// A successful upgrade never writes a status through this writer; 101 is what the peer got.
		status = http.StatusSwitchingProtocols
	}
	attrs := []any{
		slog.String("request_id", info.id),
		slog.String("method", r.Method),
		slog.String("route", route),
		slog.Int("status", status),
		slog.Float64("duration_ms", float64(elapsed.Microseconds())/1000),
		slog.Int("bytes", recorder.written),
	}
	// Present once auth has run, which for a rejected request it has not -- so a 401 has neither
	// key, and that is the honest record: no principal was established.
	if kind, principal := info.principalOf(); kind != "" {
		attrs = append(attrs, slog.String("principal_kind", kind), slog.String("principal", HashID(principal)))
	}
	if recorder.hijacked {
		attrs = append(attrs, slog.Bool("upgraded", true))
	}
	aborted := panicked == http.ErrAbortHandler
	if panicked != nil {
		if aborted {
			attrs = append(attrs, slog.Bool("aborted", true))
		} else {
			// The type, and the message cut short: a panic value is free text, which the privacy
			// rule says may not be trusted to be free of a credential. net/http logs the full
			// value and stack itself; this line only has to make the request findable.
			message := fmt.Sprint(panicked)
			if len(message) > maxPanicMessage {
				message = message[:maxPanicMessage] + "..."
			}
			attrs = append(attrs, slog.String("panic_type", fmt.Sprintf("%T", panicked)), slog.String("panic", message))
		}
	}
	if agent := r.UserAgent(); agent != "" {
		// The client and its version, which is most of what a bug report is missing. Truncated
		// because it is caller-chosen.
		if len(agent) > 128 {
			agent = agent[:128]
		}
		attrs = append(attrs, slog.String("user_agent", agent))
	}

	level := slog.LevelInfo
	switch {
	case panicked != nil && !aborted:
		level = slog.LevelError
	case aborted:
		level = slog.LevelWarn
	case status >= 500:
		level = slog.LevelError
	case status == http.StatusTooManyRequests || status == http.StatusUnauthorized:
		level = slog.LevelWarn
	default:
		if _, quiet := m.Quiet[r.URL.Path]; quiet {
			level = slog.LevelDebug
		}
	}
	// No context passed on purpose: request_id is already an explicit attribute here, and the
	// context handler would add it a second time.
	m.logger.Log(context.Background(), level, "request", attrs...)

	if recorder.hijacked {
		return
	}
	HTTPRequests.Inc(route, methodLabel(r.Method), strconv.Itoa(status))
	HTTPDuration.Observe(elapsed.Seconds(), route, methodLabel(r.Method))
	// Every 401 on the HTTP surface is a refused credential, so this is a predicate here rather
	// than an increment in each handler's writeUnauthorized -- nothing has to remember to count.
	if status == http.StatusUnauthorized {
		AuthFailures.Inc("http")
	}
}

// methodLabel bounds the method label: a caller can send any token as a method, and every distinct
// one would otherwise be a new series.
func methodLabel(method string) string {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch,
		http.MethodDelete, http.MethodOptions:
		return method
	}
	return "OTHER"
}

// responseRecorder captures what the wire saw, and holds back a JSON error body until the handler
// returns so the request id can be added to it.
type responseRecorder struct {
	http.ResponseWriter
	status    int
	written   int
	wroteHead bool
	hijacked  bool
	// held is non-nil while a JSON error body is being held back. See WriteHeader.
	held *bytes.Buffer
	// onHijack runs once a hijack succeeds. See Middleware.Wrap.
	onHijack func()
}

// Unwrap lets http.ResponseController reach the real writer for anything not forwarded here.
func (r *responseRecorder) Unwrap() http.ResponseWriter { return r.ResponseWriter }

// Hijack is implemented, not left to Unwrap, so the recorder *knows* the connection was taken: a
// refused upgrade is logged with the status it got, and an accepted one as 101 with no latency
// sample (its duration is the socket's life).
func (r *responseRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := http.NewResponseController(r.ResponseWriter).Hijack()
	if err == nil {
		r.hijacked = true
		if r.onHijack != nil {
			r.onHijack()
		}
	}
	return conn, rw, err
}

func (r *responseRecorder) WriteHeader(status int) {
	if status >= 100 && status < 200 && status != http.StatusSwitchingProtocols {
		// An informational response (100 Continue, 103 Early Hints) is not the final status:
		// forward it and leave the real WriteHeader still to come.
		r.ResponseWriter.WriteHeader(status)
		return
	}
	if r.wroteHead {
		return
	}
	r.wroteHead = true
	r.status = status
	if status >= 400 && isJSON(r.Header().Get("Content-Type")) {
		// Hold the status line back too: once it is written, Content-Length is committed and the
		// body can no longer grow by a key.
		r.held = &bytes.Buffer{}
		return
	}
	r.ResponseWriter.WriteHeader(status)
}

func (r *responseRecorder) Write(payload []byte) (int, error) {
	if !r.wroteHead {
		r.WriteHeader(http.StatusOK)
	}
	if r.held != nil {
		if r.held.Len()+len(payload) <= maxErrorBody {
			r.held.Write(payload)
			return len(payload), nil
		}
		// Too big to be one of ours. Give up on rewriting and pass everything through as it was.
		r.release()
	}
	n, err := r.ResponseWriter.Write(payload)
	r.written += n
	return n, err
}

// Flush forwards, releasing a held body first: a handler that flushes wants its bytes on the wire.
func (r *responseRecorder) Flush() {
	if r.held != nil {
		r.release()
	}
	if flusher, ok := r.ResponseWriter.(http.Flusher); ok {
		flusher.Flush()
	}
}

// release writes a held status and body unmodified and stops holding.
func (r *responseRecorder) release() {
	held := r.held
	r.held = nil
	r.ResponseWriter.WriteHeader(r.status)
	n, _ := r.ResponseWriter.Write(held.Bytes())
	r.written += n
}

// finish writes a held error body with `requestId` added. A body that is not a JSON object is
// written as it was.
func (r *responseRecorder) finish(requestID string) {
	held := r.held
	if held == nil {
		return
	}
	r.held = nil
	body := held.Bytes()
	var decoded map[string]json.RawMessage
	if err := json.Unmarshal(body, &decoded); err == nil && decoded != nil {
		if _, present := decoded["requestId"]; !present {
			decoded["requestId"], _ = json.Marshal(requestID)
			if encoded, err := json.Marshal(decoded); err == nil {
				body = encoded
			}
		}
	}
	// The handler may have declared a length for the body it wrote; it is not this body's length.
	r.Header().Del("Content-Length")
	r.ResponseWriter.WriteHeader(r.status)
	n, _ := r.ResponseWriter.Write(body)
	r.written += n
}

func isJSON(contentType string) bool {
	mediaType, _, _ := strings.Cut(contentType, ";")
	mediaType = strings.ToLower(strings.TrimSpace(mediaType))
	return mediaType == "application/json" || strings.HasSuffix(mediaType, "+json")
}
