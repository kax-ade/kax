package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/observe"
	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
)

// TestReadyIs503WhileADependencyIsDown is the route an uptime monitor pages on (#749): where
// /health stays 200 through a Postgres outage by design, /ready must not.
func TestReadyIs503WhileADependencyIsDown(t *testing.T) {
	up := func(context.Context) error { return nil }
	down := func(context.Context) error { return errors.New("dial tcp: connection refused") }
	cases := []struct {
		name   string
		probes HealthProbes
		want   int
	}{
		{"everything up", HealthProbes{Postgres: up, OrgBus: func() OrgBusHealth { return OrgBusHealth{Configured: true} }, OrgBusReachable: up}, http.StatusOK},
		{"postgres down", HealthProbes{Postgres: down}, http.StatusServiceUnavailable},
		{"redis unreachable", HealthProbes{Postgres: up, OrgBus: func() OrgBusHealth { return OrgBusHealth{Configured: true} }, OrgBusReachable: down}, http.StatusServiceUnavailable},
		{"redis publishes failing, redis unreachable", HealthProbes{Postgres: up, OrgBus: func() OrgBusHealth { return OrgBusHealth{Configured: true, Failing: true} }, OrgBusReachable: down}, http.StatusServiceUnavailable},
		// The sticky case: the last publish failed during a blip, Redis has since recovered, and
		// nothing has been published since. /health still says orgbus is down; /ready must not
		// keep paging for it.
		{"last publish failed but redis answers now", HealthProbes{Postgres: up, OrgBus: func() OrgBusHealth { return OrgBusHealth{Configured: true, Failing: true} }, OrgBusReachable: up}, http.StatusOK},
		// No Redis at all is a deployment choice, reported degraded by /health and not paged on here.
		{"redis not configured", HealthProbes{Postgres: up, OrgBus: func() OrgBusHealth { return OrgBusHealth{} }}, http.StatusOK},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			handler := healthHandler(t, tc.probes)
			response := get(t, handler, ReadyPath)
			if response.Code != tc.want {
				t.Fatalf("GET /ready = %d, want %d (%s)", response.Code, tc.want, response.Body.String())
			}
			var report HealthReport
			if err := json.Unmarshal(response.Body.Bytes(), &report); err != nil {
				t.Fatalf("body is not the health report: %v", err)
			}
			if bytes.Contains(response.Body.Bytes(), []byte("refused")) {
				t.Fatalf("the probe error leaked into /ready: %s", response.Body.String())
			}
			// /health keeps its liveness contract whatever /ready says.
			if code := get(t, handler, "/health").Code; code != http.StatusOK {
				t.Fatalf("GET /health = %d while /ready = %d", code, response.Code)
			}
		})
	}
}

// TestReadyIsNotRateLimited: a monitor that got a 429 would page someone about a healthy process.
func TestReadyIsNotRateLimited(t *testing.T) {
	_, signer := testHandler(t)
	handler := mustNew(t, Config{Signer: signer, RateLimit: RateLimit{Global: ratelimit.Policy{Max: 1, Window: time.Hour}}})
	for i := 0; i < 5; i++ {
		if code := get(t, handler, ReadyPath).Code; code != http.StatusOK {
			t.Fatalf("request %d to /ready = %d", i+1, code)
		}
	}
	// And the bucket is real: a metered path is refused after one.
	get(t, handler, "/.well-known/jwks.json")
	if code := get(t, handler, "/.well-known/jwks.json").Code; code != http.StatusTooManyRequests {
		t.Fatalf("the limiter did not engage (%d), so this test proves nothing", code)
	}
}

// TestObservedHandlerEndToEnd drives the real cadre-api handler behind the observe middleware, the
// way cmd/cadre-api serves it: a 429 carries the request id in its header and body and is counted
// by bucket, and a routed request is logged under its pattern.
func TestObservedHandlerEndToEnd(t *testing.T) {
	var logs bytes.Buffer
	_, signer := testHandler(t)
	logger := observe.NewLogger(&logs, "cadre-api", slog.LevelInfo)
	handler := observe.NewMiddleware(logger).Wrap(mustNew(t, Config{
		Signer:    signer,
		RateLimit: RateLimit{Credential: ratelimit.Policy{Max: 1, Window: time.Hour}},
	}))
	rejectionsBefore := observe.RateLimitRejections.Value("credential")

	post := func() *httptest.ResponseRecorder {
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, "/auth/login", nil))
		return recorder
	}
	post()
	refused := post()
	if refused.Code != http.StatusTooManyRequests {
		t.Fatalf("second login = %d, want 429", refused.Code)
	}
	id := refused.Header().Get(observe.RequestIDHeader)
	var body map[string]any
	if err := json.Unmarshal(refused.Body.Bytes(), &body); err != nil {
		t.Fatalf("429 body is not JSON: %s", refused.Body.String())
	}
	if id == "" || body["requestId"] != id {
		t.Fatalf("429 header id %q, body %v", id, body)
	}
	if got := observe.RateLimitRejections.Value("credential"); got != rejectionsBefore+1 {
		t.Fatalf("credential rejections %v, want %v", got, rejectionsBefore+1)
	}
	if !bytes.Contains(logs.Bytes(), []byte(`"request_id":"`+id+`"`)) {
		t.Fatalf("the 429's id is not in the log, so a tester quoting it finds nothing:\n%s", logs.String())
	}

	logs.Reset()
	get(t, handler, "/.well-known/jwks.json")
	if !bytes.Contains(logs.Bytes(), []byte(`"route":"/.well-known/jwks.json"`)) {
		t.Fatalf("a routed request is not logged under its pattern:\n%s", logs.String())
	}
}
