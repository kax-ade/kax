package observe

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"runtime"
	"sync"
	"time"
)

// The metrics both binaries export. Declared here rather than in each binary so the names are one
// vocabulary: a dashboard written against cadre-api reads cadre-relay's series the same way, and the
// `job` label Prometheus adds is what tells them apart.
var (
	// HTTPRequests counts completed requests by route pattern, method and status code.
	HTTPRequests = Default.Counter("cadre_http_requests_total",
		"HTTP requests completed, by ServeMux route pattern, method and status code.",
		"route", "method", "code")
	// HTTPDuration is request latency. Hijacked (WebSocket) requests are excluded: their duration
	// is the socket's lifetime, which would swamp every latency quantile.
	HTTPDuration = Default.Histogram("cadre_http_request_duration_seconds",
		"HTTP request latency in seconds, by route pattern and method. WebSocket upgrades excluded.",
		DefaultLatencyBuckets, "route", "method")
	// RateLimitRejections counts 429s by bucket (`global` or `credential`).
	RateLimitRejections = Default.Counter("cadre_ratelimit_rejections_total",
		"Requests refused by the per-client rate limiter, by bucket.", "bucket")
	// AuthFailures counts refused credentials: `http` is a 401 from any route (bad or missing
	// bearer, wrong password), `ws` a refused relay handshake.
	AuthFailures = Default.Counter("cadre_auth_failures_total",
		"Refused credentials, by surface (http = any 401 response, ws = refused relay handshake).", "surface")
)

var processStart = time.Now()

func init() {
	Default.GaugeFunc("process_start_time_seconds", "Start time of the process since the Unix epoch.",
		func() float64 { return float64(processStart.UnixNano()) / 1e9 })
	Default.GaugeFunc("go_goroutines", "Number of goroutines that currently exist.",
		func() float64 { return float64(runtime.NumGoroutine()) })
	Default.GaugeFunc("go_memstats_heap_alloc_bytes", "Bytes of allocated heap objects.", func() float64 {
		var stats runtime.MemStats
		runtime.ReadMemStats(&stats)
		return float64(stats.HeapAlloc)
	})
}

// RegisterBuildInfo exports the constant `cadre_build_info{service,version}` series, so a
// dashboard can overlay deploys on every other graph.
func RegisterBuildInfo(service, version string) {
	Default.GaugeVecFunc("cadre_build_info", "Always 1; labels carry the running build.",
		[]string{"service", "version"}, func() []Sample { return []Sample{{Labels: []string{service, version}, Value: 1}} })
}

// RegisterDBPools exports connection-pool saturation for each named *sql.DB. A pool whose
// `in_use` sits at `max_open` and whose wait count climbs is the database being the bottleneck.
func RegisterDBPools(pools map[string]*sql.DB) {
	Default.GaugeVecFunc("cadre_db_pool_connections", "Database pool connections, by pool and state.",
		[]string{"pool", "state"}, func() []Sample {
			var samples []Sample
			for _, name := range sortedKeys(pools) {
				stats := pools[name].Stats()
				samples = append(samples,
					Sample{Labels: []string{name, "in_use"}, Value: float64(stats.InUse)},
					Sample{Labels: []string{name, "idle"}, Value: float64(stats.Idle)},
					Sample{Labels: []string{name, "max_open"}, Value: float64(stats.MaxOpenConnections)},
				)
			}
			return samples
		})
	Default.CounterVecFunc("cadre_db_pool_wait_total", "Connections waited for because the pool was exhausted.",
		[]string{"pool"}, func() []Sample {
			var samples []Sample
			for _, name := range sortedKeys(pools) {
				samples = append(samples, Sample{Labels: []string{name}, Value: float64(pools[name].Stats().WaitCount)})
			}
			return samples
		})
	Default.CounterVecFunc("cadre_db_pool_wait_seconds_total", "Total time spent waiting for a pool connection.",
		[]string{"pool"}, func() []Sample {
			var samples []Sample
			for _, name := range sortedKeys(pools) {
				samples = append(samples, Sample{Labels: []string{name}, Value: pools[name].Stats().WaitDuration.Seconds()})
			}
			return samples
		})
}

// RegisterDependencyProbes exports `cadre_dependency_up{dependency}` and
// `cadre_dependency_probe_seconds{dependency}`, measured at scrape time with a one-second bound.
//
// Scrape-time rather than on a background ticker: the listener is internal, so the only caller is
// Prometheus at its own interval, and a probe nobody reads is load for nothing. A nil probe is
// skipped -- that dependency is not configured, which is not the same as down.
func RegisterDependencyProbes(probes map[string]func(context.Context) error) {
	measure := newProbeCache(probes, time.Second, time.Now)
	Default.GaugeVecFunc("cadre_dependency_up", "1 if the dependency answered its probe at scrape time.",
		[]string{"dependency"}, func() []Sample {
			results := measure()
			samples := make([]Sample, 0, len(results))
			for _, name := range sortedKeys(results) {
				samples = append(samples, Sample{Labels: []string{name}, Value: results[name].up})
			}
			return samples
		})
	Default.GaugeVecFunc("cadre_dependency_probe_seconds", "Round-trip time of the dependency probe at scrape time.",
		[]string{"dependency"}, func() []Sample {
			results := measure()
			samples := make([]Sample, 0, len(results))
			for _, name := range sortedKeys(results) {
				samples = append(samples, Sample{Labels: []string{name}, Value: results[name].seconds})
			}
			return samples
		})
}

type probeResult struct {
	up      float64
	seconds float64
}

// newProbeCache returns a function that probes every configured dependency at most once per ttl,
// however many families or concurrent scrapes ask. One measurement feeds both families, so `up`
// and its latency always describe the same round trip, and the lock makes two overlapping scrapes
// share it rather than race on it.
func newProbeCache(probes map[string]func(context.Context) error, ttl time.Duration, now func() time.Time) func() map[string]probeResult {
	var (
		mu      sync.Mutex
		at      time.Time
		results map[string]probeResult
	)
	return func() map[string]probeResult {
		mu.Lock()
		defer mu.Unlock()
		if results != nil && now().Sub(at) < ttl {
			return results
		}
		fresh := map[string]probeResult{}
		for _, name := range sortedKeys(probes) {
			probe := probes[name]
			if probe == nil {
				continue
			}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			started := time.Now()
			err := probe(ctx)
			cancel()
			result := probeResult{seconds: time.Since(started).Seconds()}
			if err == nil {
				result.up = 1
			}
			fresh[name] = result
		}
		results, at = fresh, now()
		return results
	}
}

// InternalHandler is what the metrics listener serves: `/metrics` and, when ready is non-nil,
// `/ready`. Nothing else -- in particular none of the public routes, so the port being reachable
// by accident grants nothing beyond counters.
func InternalHandler(ready http.Handler) http.Handler {
	mux := http.NewServeMux()
	mux.Handle("/metrics", Default)
	if ready != nil {
		mux.Handle("/ready", ready)
	}
	return mux
}

// Serve runs the internal listener until ctx is done. An empty addr is a no-op: metrics are
// opt-in per deployment, because the only safe default address is one nobody can scrape.
//
// A separate listener rather than a bearer token on the public one, and the choice is about
// failure modes: a token can leak or be left at its example value, and a mis-set proxy matcher
// publishes whatever the process serves. A port that no proxy routes and compose does not publish
// has to be *deliberately* exposed to be reachable.
func Serve(ctx context.Context, addr string, handler http.Handler, logger *slog.Logger) (string, error) {
	if addr == "" {
		return "", nil
	}
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return "", err
	}
	server := &http.Server{Handler: handler, ReadHeaderTimeout: 5 * time.Second, WriteTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()
	go func() {
		if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("metrics listener stopped", "error", err)
		}
	}()
	return listener.Addr().String(), nil
}
