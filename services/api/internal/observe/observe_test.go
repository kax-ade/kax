package observe

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// syncBuffer is a bytes.Buffer safe to read while a server goroutine is still logging into it.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

// snapshot copies what has been written so far.
func (b *syncBuffer) snapshot() *bytes.Buffer {
	b.mu.Lock()
	defer b.mu.Unlock()
	return bytes.NewBuffer(append([]byte(nil), b.buf.Bytes()...))
}

// logLines decodes every JSON record written to buf.
func logLines(t *testing.T, buf *bytes.Buffer) []map[string]any {
	t.Helper()
	var lines []map[string]any
	for _, raw := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		if raw == "" {
			continue
		}
		var line map[string]any
		if err := json.Unmarshal([]byte(raw), &line); err != nil {
			t.Fatalf("log line is not JSON: %q: %v", raw, err)
		}
		lines = append(lines, line)
	}
	return lines
}

func accessLine(t *testing.T, buf *bytes.Buffer) map[string]any {
	t.Helper()
	for _, line := range logLines(t, buf) {
		if line["msg"] == "request" {
			return line
		}
	}
	t.Fatalf("no access line in %s", buf.String())
	return nil
}

// clone stands in for the rate limiter and auth, both of which hand the next handler a *copy* of
// the request -- which is what hides r.Pattern from the outer middleware without Routes.
func clone(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), struct{ k int }{1}, 1)))
	})
}

func newTestMiddleware(buf *bytes.Buffer) *Middleware {
	return NewMiddleware(NewLogger(buf, "test", slog.LevelDebug), "/health")
}

func TestRequestIDIsMintedEchoedAndInContext(t *testing.T) {
	var buf bytes.Buffer
	var seen string
	mux := http.NewServeMux()
	mux.HandleFunc("GET /things/{id}", func(w http.ResponseWriter, r *http.Request) {
		seen = RequestID(r.Context())
		// A record logged with the request's context carries the id without the handler naming it.
		slog.New(contextHandler{slog.NewJSONHandler(&buf, nil)}).InfoContext(r.Context(), "inside")
		w.WriteHeader(http.StatusNoContent)
	})
	handler := newTestMiddleware(&buf).Wrap(clone(Routes(mux)))

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/things/secret-id?token=abc", nil))

	id := rec.Header().Get(RequestIDHeader)
	if len(id) != 32 {
		t.Fatalf("minted id %q, want 32 hex chars", id)
	}
	if seen != id {
		t.Fatalf("handler saw %q, response carried %q", seen, id)
	}
	var inside map[string]any
	for _, line := range logLines(t, &buf) {
		if line["msg"] == "inside" {
			inside = line
		}
	}
	if inside["request_id"] != id {
		t.Fatalf("a record logged with the request context lacks request_id: %v", inside)
	}

	line := accessLine(t, &buf)
	if line["request_id"] != id || line["route"] != "GET /things/{id}" || line["status"] != float64(204) ||
		line["method"] != "GET" || line["service"] != "test" {
		t.Fatalf("access line = %v", line)
	}
	// The privacy rule: neither the raw path's id nor the query string reaches the log.
	if strings.Contains(buf.String(), "secret-id") || strings.Contains(buf.String(), "token=abc") {
		t.Fatalf("raw path or query leaked into the log: %s", buf.String())
	}
}

func TestInboundRequestIDIsHonouredOnlyWhenSafe(t *testing.T) {
	cases := map[string]bool{
		"abc-123_DEF.4:5":        true,
		"":                       false,
		strings.Repeat("a", 65):  false,
		"has space":              false,
		"quote\"":                false,
		"crlf\r\nX-Evil: 1":      false,
		"slash/../":              false,
		strings.Repeat("b", 64):  true,
		"0123456789abcdef012345": true,
	}
	for inbound, honoured := range cases {
		m := newTestMiddleware(&bytes.Buffer{})
		m.GenerateID = func() string { return "minted" }
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.Header.Set(RequestIDHeader, inbound)
		m.Wrap(http.NotFoundHandler()).ServeHTTP(rec, req)
		got := rec.Header().Get(RequestIDHeader)
		if honoured && got != inbound {
			t.Errorf("inbound %q: got %q, want it honoured", inbound, got)
		}
		if !honoured && got != "minted" {
			t.Errorf("inbound %q: got %q, want it replaced", inbound, got)
		}
	}
}

func TestJSONErrorBodiesCarryTheRequestID(t *testing.T) {
	cases := []struct {
		name        string
		status      int
		contentType string
		body        string
		want        string // "" means unchanged
	}{
		{"json error", 401, "application/json; charset=utf-8", `{"error":"unauthorized"}`, `{"error":"unauthorized","requestId":"rid-1"}`},
		{"fastify-shaped 429", 429, "application/json", `{"statusCode":429,"error":"Too Many Requests"}`, `{"error":"Too Many Requests","requestId":"rid-1","statusCode":429}`},
		{"problem+json", 500, "application/problem+json", `{"title":"x"}`, `{"requestId":"rid-1","title":"x"}`},
		{"already has one", 400, "application/json", `{"error":"x","requestId":"theirs"}`, ""},
		{"json array", 400, "application/json", `["x"]`, ""},
		{"plain text error", 404, "text/plain; charset=utf-8", "404 page not found\n", ""},
		{"json success", 200, "application/json", `{"ok":true}`, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := newTestMiddleware(&bytes.Buffer{})
			m.GenerateID = func() string { return "rid-1" }
			handler := m.Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", tc.contentType)
				// The length of the *original* body, which must not survive the rewrite: a stale
				// Content-Length truncates the rewritten body on the wire.
				w.Header().Set("Content-Length", strconv.Itoa(len(tc.body)))
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			server := httptest.NewServer(handler)
			defer server.Close()
			// Over a real connection, because a wrong Content-Length is only visible on the wire.
			res, err := http.Get(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			var got bytes.Buffer
			if _, err := got.ReadFrom(res.Body); err != nil {
				t.Fatalf("reading the body: %v", err)
			}
			want := tc.want
			if want == "" {
				want = tc.body
			}
			if res.StatusCode != tc.status || got.String() != want {
				t.Fatalf("status %d body %q, want %d %q", res.StatusCode, got.String(), tc.status, want)
			}
		})
	}
}

func TestUnrewrittenBodiesAreByteIdentical(t *testing.T) {
	for _, tc := range []struct {
		status      int
		contentType string
		body        string
	}{
		{404, "text/plain; charset=utf-8", "404 page not found\n"},
		{200, "application/json", `{"ok":true}`},
		{400, "application/json", `["x"]`},
	} {
		m := newTestMiddleware(&bytes.Buffer{})
		rec := httptest.NewRecorder()
		m.Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", tc.contentType)
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(tc.body))
		})).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
		if rec.Code != tc.status || rec.Body.String() != tc.body {
			t.Errorf("%d %s: got %d %q", tc.status, tc.contentType, rec.Code, rec.Body.String())
		}
	}
}

func TestOversizedErrorBodyPassesThrough(t *testing.T) {
	big := `{"error":"` + strings.Repeat("x", maxErrorBody) + `"}`
	m := newTestMiddleware(&bytes.Buffer{})
	rec := httptest.NewRecorder()
	m.Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(500)
		_, _ = w.Write([]byte(big[:10]))
		_, _ = w.Write([]byte(big[10:]))
	})).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if rec.Code != 500 || rec.Body.String() != big {
		t.Fatalf("oversized body was altered: %d, %d bytes", rec.Code, rec.Body.Len())
	}
}

func TestAccessLineCarriesHashedPrincipalAndCounts401(t *testing.T) {
	var buf bytes.Buffer
	before := AuthFailures.Value("http")
	handler := newTestMiddleware(&buf).Wrap(clone(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		NotePrincipal(r.Context(), "user", "user-cuid-1")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":"unauthorized"}`))
	})))
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/auth/login", nil))

	line := accessLine(t, &buf)
	if line["principal_kind"] != "user" || line["principal"] != HashID("user-cuid-1") || line["level"] != "WARN" {
		t.Fatalf("access line = %v", line)
	}
	if strings.Contains(buf.String(), "user-cuid-1") {
		t.Fatalf("the plain principal id reached the log: %s", buf.String())
	}
	if got := AuthFailures.Value("http"); got != before+1 {
		t.Fatalf("auth failures %v -> %v, want +1", before, got)
	}
}

func TestQuietPathsLogAtDebugAndUnmatchedRoutesAreLabelled(t *testing.T) {
	var buf bytes.Buffer
	handler := newTestMiddleware(&buf).Wrap(Routes(http.NewServeMux()))
	before := HTTPRequests.Value("unmatched", "GET", "404")
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/health", nil))
	line := accessLine(t, &buf)
	if line["level"] != "DEBUG" || line["route"] != "unmatched" {
		t.Fatalf("access line = %v", line)
	}
	if got := HTTPRequests.Value("unmatched", "GET", "404"); got != before+1 {
		t.Fatalf("requests counter %v -> %v", before, got)
	}
}

func TestWebSocketUpgradeSurvivesTheWrapper(t *testing.T) {
	var logs syncBuffer
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		_, msg, err := conn.Read(r.Context())
		if err != nil {
			return
		}
		_ = conn.Write(r.Context(), websocket.MessageText, msg)
		_ = conn.Close(websocket.StatusNormalClosure, "")
	})
	server := httptest.NewServer(NewMiddleware(NewLogger(&logs, "test", slog.LevelDebug)).Wrap(clone(Routes(mux))))
	defer server.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, res, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/ws", nil)
	if err != nil {
		t.Fatalf("upgrade through the middleware failed: %v", err)
	}
	if res.Header.Get(RequestIDHeader) == "" {
		t.Fatalf("the 101 carried no request id")
	}
	if err := conn.Write(ctx, websocket.MessageText, []byte("ping")); err != nil {
		t.Fatal(err)
	}
	if _, echoed, err := conn.Read(ctx); err != nil || string(echoed) != "ping" {
		t.Fatalf("echo = %q, %v", echoed, err)
	}
	_ = conn.Close(websocket.StatusNormalClosure, "")

	deadline := time.Now().Add(2 * time.Second)
	for !strings.Contains(logs.snapshot().String(), `"upgraded":true`) && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	line := accessLine(t, logs.snapshot())
	if line["status"] != float64(101) || line["upgraded"] != true || line["route"] != "/ws" {
		t.Fatalf("access line = %v", line)
	}
}

func TestExposition(t *testing.T) {
	r := NewRegistry()
	c := r.Counter("t_total", "a \"counter\"\nwith a newline", "route", "code")
	c.Inc("/a", "200")
	c.Add(2, `we"ird\`, "500")
	c.Add(-5, "/a", "200") // ignored
	h := r.Histogram("t_seconds", "latency", []float64{0.1, 1}, "route")
	h.Observe(0.05, "/a")
	h.Observe(0.5, "/a")
	h.Observe(5, "/a")
	r.GaugeFunc("t_up", "up", func() float64 { return 1 })

	var out bytes.Buffer
	w := bufio.NewWriter(&out)
	r.WriteTo(w)
	_ = w.Flush()
	want := `# HELP t_seconds latency
# TYPE t_seconds histogram
t_seconds_bucket{route="/a",le="0.1"} 1
t_seconds_bucket{route="/a",le="1"} 2
t_seconds_bucket{route="/a",le="+Inf"} 3
t_seconds_sum{route="/a"} 5.55
t_seconds_count{route="/a"} 3
# HELP t_total a "counter"\nwith a newline
# TYPE t_total counter
t_total{route="/a",code="200"} 1
t_total{route="we\"ird\\",code="500"} 2
# HELP t_up up
# TYPE t_up gauge
t_up 1
`
	if out.String() != want {
		t.Fatalf("exposition:\n%s\nwant:\n%s", out.String(), want)
	}
}

func TestLoadSettings(t *testing.T) {
	env := func(values map[string]string) func(string) string {
		return func(k string) string { return values[k] }
	}
	got, err := LoadSettings(env(nil))
	if err != nil || got.Level != slog.LevelInfo || got.MetricsAddr != "" {
		t.Fatalf("defaults = %+v, %v", got, err)
	}
	got, err = LoadSettings(env(map[string]string{"CADRE_LOG_LEVEL": "debug", "CADRE_METRICS_ADDR": ":9464"}))
	if err != nil || got.Level != slog.LevelDebug || got.MetricsAddr != ":9464" {
		t.Fatalf("set = %+v, %v", got, err)
	}
	if _, err := LoadSettings(env(map[string]string{"CADRE_LOG_LEVEL": "loud"})); err == nil {
		t.Fatal("an unknown level was accepted")
	}
	if _, err := LoadSettings(env(map[string]string{"CADRE_METRICS_ADDR": "9464"})); err == nil {
		t.Fatal("a bare port was accepted as an address")
	}
}

func TestInternalHandlerServesOnlyMetricsAndReady(t *testing.T) {
	handler := InternalHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	for path, want := range map[string]int{"/metrics": 200, "/ready": 503, "/health": 404, "/auth/login": 404} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != want {
			t.Errorf("%s = %d, want %d", path, rec.Code, want)
		}
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if !strings.Contains(rec.Body.String(), "cadre_http_requests_total") ||
		!strings.HasPrefix(rec.Header().Get("Content-Type"), "text/plain; version=0.0.4") {
		t.Fatalf("scrape = %q %q", rec.Header().Get("Content-Type"), rec.Body.String()[:80])
	}
}

func TestHashID(t *testing.T) {
	if HashID("") != "" {
		t.Fatal("empty id hashed to something")
	}
	// Pinned, because the runbook tells an operator how to recompute it with sha256sum.
	// printf 'cadre-principal:%s' user-1 | sha256sum | cut -c1-12
	if got := HashID("user-1"); got != "ab8391159272" {
		t.Fatalf("HashID(user-1) = %s; the runbook's recompute recipe would disagree", got)
	}
}

// TestDependencyProbesRunOncePerScrape: both families come from one measurement, so a scrape costs
// one round trip per dependency and `up` agrees with its own latency. A nil probe is a dependency
// this deployment does not run, and is absent rather than reported down.
func TestDependencyProbesRunOncePerScrape(t *testing.T) {
	calls := 0
	clock := time.Unix(0, 0)
	measure := newProbeCache(map[string]func(context.Context) error{
		"postgres": func(context.Context) error { calls++; return nil },
		"redis":    nil,
	}, time.Second, func() time.Time { return clock })

	first := measure()
	second := measure()
	if calls != 1 {
		t.Fatalf("probed %d times within one TTL, want 1", calls)
	}
	if first["postgres"].up != 1 || second["postgres"] != first["postgres"] {
		t.Fatalf("results = %v then %v", first, second)
	}
	if _, present := first["redis"]; present {
		t.Fatal("an unconfigured dependency was reported")
	}
	clock = clock.Add(2 * time.Second)
	measure()
	if calls != 2 {
		t.Fatalf("the cache did not expire: %d calls", calls)
	}
}

// TestAPanickingHandlerIsStillLoggedAndCounted: the request an operator most needs to find must not
// vanish from the log because it crashed. The panic still reaches net/http afterwards.
func TestAPanickingHandlerIsStillLoggedAndCounted(t *testing.T) {
	var buf bytes.Buffer
	mux := http.NewServeMux()
	mux.HandleFunc("/boom", func(http.ResponseWriter, *http.Request) { panic("kaboom") })
	handler := newTestMiddleware(&buf).Wrap(clone(Routes(mux)))
	before := HTTPRequests.Value("/boom", "GET", "500")

	func() {
		defer func() {
			if recover() == nil {
				t.Fatal("the panic was swallowed; net/http must still see it")
			}
		}()
		handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/boom", nil))
	}()

	line := accessLine(t, &buf)
	if line["status"] != float64(500) || line["panic"] != "kaboom" || line["level"] != "ERROR" || line["route"] != "/boom" {
		t.Fatalf("access line = %v", line)
	}
	if got := HTTPRequests.Value("/boom", "GET", "500"); got != before+1 {
		t.Fatalf("requests counter %v -> %v", before, got)
	}
}

// TestInformationalResponsesDoNotCommitTheStatus: a 103 Early Hints before the real status must not
// be mistaken for the final one.
func TestInformationalResponsesDoNotCommitTheStatus(t *testing.T) {
	var buf bytes.Buffer
	handler := newTestMiddleware(&buf).Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusEarlyHints)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"error":"nope"}`))
	}))
	server := httptest.NewServer(handler)
	defer server.Close()
	res, err := http.Get(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var body map[string]any
	_ = json.NewDecoder(res.Body).Decode(&body)
	if res.StatusCode != http.StatusNotFound || body["requestId"] == nil {
		t.Fatalf("final status %d body %v", res.StatusCode, body)
	}
	if line := accessLine(t, &buf); line["status"] != float64(404) {
		t.Fatalf("access line = %v", line)
	}
}

// TestAWebSocketIsLoggedAtTheUpgrade: the access line exists while the socket is still open, so it
// sits beside the time the tester reports rather than wherever the socket happened to close.
func TestAWebSocketIsLoggedAtTheUpgrade(t *testing.T) {
	var logs syncBuffer
	release := make(chan struct{})
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		<-release
	})
	server := httptest.NewServer(NewMiddleware(NewLogger(&logs, "test", slog.LevelDebug)).Wrap(clone(Routes(mux))))
	defer server.Close()
	defer close(release)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/ws", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()

	deadline := time.Now().Add(2 * time.Second)
	for !strings.Contains(logs.snapshot().String(), `"upgraded":true`) {
		if time.Now().After(deadline) {
			t.Fatalf("no access line while the socket is open:\n%s", logs.snapshot().String())
		}
		time.Sleep(5 * time.Millisecond)
	}
	if line := accessLine(t, logs.snapshot()); line["route"] != "/ws" || line["status"] != float64(101) {
		t.Fatalf("access line = %v", line)
	}
}

// TestAbortsAndLatePanicsKeepTheStatusTheClientSaw: http.ErrAbortHandler is not a crash, and a
// panic after the header went out did not produce a 500 on the wire. Neither may move the 5xx rate.
func TestAbortsAndLatePanicsKeepTheStatusTheClientSaw(t *testing.T) {
	for _, tc := range []struct {
		name      string
		value     any
		wantLevel string
	}{
		{"abort", http.ErrAbortHandler, "WARN"},
		{"late panic", "after the header", "ERROR"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var buf bytes.Buffer
			route := "/late-" + strings.ReplaceAll(tc.name, " ", "-")
			mux := http.NewServeMux()
			mux.HandleFunc(route, func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte("partial"))
				panic(tc.value)
			})
			handler := newTestMiddleware(&buf).Wrap(Routes(mux))
			func() {
				defer func() { _ = recover() }()
				handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, route, nil))
			}()
			line := accessLine(t, &buf)
			if line["status"] != float64(200) || line["level"] != tc.wantLevel {
				t.Fatalf("access line = %v", line)
			}
			if HTTPRequests.Value(route, "GET", "500") != 0 {
				t.Fatal("counted as a 500")
			}
		})
	}
}

func TestAPanicMessageIsTruncated(t *testing.T) {
	var buf bytes.Buffer
	handler := newTestMiddleware(&buf).Wrap(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		panic(strings.Repeat("s", 1000))
	}))
	func() {
		defer func() { _ = recover() }()
		handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/", nil))
	}()
	line := accessLine(t, &buf)
	if message, _ := line["panic"].(string); len(message) > maxPanicMessage+3 || line["panic_type"] != "string" {
		t.Fatalf("panic attrs = %q (%d bytes), type %v", message, len(message), line["panic_type"])
	}
}
