package observe

import (
	"bufio"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
)

// Registry holds metric families and writes them in the Prometheus text format.
//
// Families are registered once, at package init or in main, and never removed. Registering a name
// twice replaces the first -- which is what lets a test build a second Server whose gauge
// functions supersede the first one's, and is never what production does.
type Registry struct {
	mu       sync.Mutex
	families map[string]family
}

// NewRegistry returns an empty registry.
func NewRegistry() *Registry { return &Registry{families: map[string]family{}} }

// Default is the process-wide registry, the one /metrics serves. Each binary is one process, so a
// global here is the same shape Prometheus's own default registry has.
var Default = NewRegistry()

type family interface {
	write(w *bufio.Writer, name string)
}

func (r *Registry) register(name string, f family) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.families[name] = f
}

// Sample is one labelled value a gauge function reports.
type Sample struct {
	Labels []string
	Value  float64
}

// ---- counters ----

// CounterVec is a monotonically increasing counter per label combination.
type CounterVec struct {
	help   string
	labels []string
	mu     sync.Mutex
	values map[string]*counterValue
}

type counterValue struct {
	labels []string
	value  float64
}

// Counter registers a counter family. Label values are supplied at With.
func (r *Registry) Counter(name, help string, labels ...string) *CounterVec {
	c := &CounterVec{help: help, labels: labels, values: map[string]*counterValue{}}
	r.register(name, c)
	return c
}

// Add increments the counter for labelValues by delta. A negative delta is ignored: a counter that
// goes down reads as a process restart to `rate()`.
func (c *CounterVec) Add(delta float64, labelValues ...string) {
	if delta < 0 {
		return
	}
	key := labelKey(labelValues)
	c.mu.Lock()
	v, ok := c.values[key]
	if !ok {
		v = &counterValue{labels: append([]string(nil), labelValues...)}
		c.values[key] = v
	}
	v.value += delta
	c.mu.Unlock()
}

// Inc adds one.
func (c *CounterVec) Inc(labelValues ...string) { c.Add(1, labelValues...) }

// Value reads one series, for tests.
func (c *CounterVec) Value(labelValues ...string) float64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	if v, ok := c.values[labelKey(labelValues)]; ok {
		return v.value
	}
	return 0
}

func (c *CounterVec) write(w *bufio.Writer, name string) {
	writeHeader(w, name, c.help, "counter")
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, key := range sortedKeys(c.values) {
		v := c.values[key]
		writeSample(w, name, c.labels, v.labels, "", "", v.value)
	}
}

// ---- histograms ----

// HistogramVec is a cumulative histogram per label combination.
type HistogramVec struct {
	help    string
	labels  []string
	buckets []float64
	mu      sync.Mutex
	values  map[string]*histogramValue
}

type histogramValue struct {
	labels []string
	counts []uint64 // per bucket, not cumulative; the +Inf bucket is `count`
	count  uint64
	sum    float64
}

// DefaultLatencyBuckets suit an HTTP handler measured in seconds: 5ms to 10s.
var DefaultLatencyBuckets = []float64{0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10}

// Histogram registers a histogram family with the given upper bounds (ascending, +Inf implied).
func (r *Registry) Histogram(name, help string, buckets []float64, labels ...string) *HistogramVec {
	sorted := append([]float64(nil), buckets...)
	sort.Float64s(sorted)
	h := &HistogramVec{help: help, labels: labels, buckets: sorted, values: map[string]*histogramValue{}}
	r.register(name, h)
	return h
}

// Observe records one value.
func (h *HistogramVec) Observe(value float64, labelValues ...string) {
	key := labelKey(labelValues)
	h.mu.Lock()
	defer h.mu.Unlock()
	v, ok := h.values[key]
	if !ok {
		v = &histogramValue{labels: append([]string(nil), labelValues...), counts: make([]uint64, len(h.buckets))}
		h.values[key] = v
	}
	for i, bound := range h.buckets {
		if value <= bound {
			v.counts[i]++
			break
		}
	}
	v.count++
	v.sum += value
}

// Count reads one series' observation count, for tests.
func (h *HistogramVec) Count(labelValues ...string) uint64 {
	h.mu.Lock()
	defer h.mu.Unlock()
	if v, ok := h.values[labelKey(labelValues)]; ok {
		return v.count
	}
	return 0
}

func (h *HistogramVec) write(w *bufio.Writer, name string) {
	writeHeader(w, name, h.help, "histogram")
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, key := range sortedKeys(h.values) {
		v := h.values[key]
		var cumulative uint64
		for i, bound := range h.buckets {
			cumulative += v.counts[i]
			writeSample(w, name+"_bucket", h.labels, v.labels, "le", formatFloat(bound), float64(cumulative))
		}
		writeSample(w, name+"_bucket", h.labels, v.labels, "le", "+Inf", float64(v.count))
		writeSample(w, name+"_sum", h.labels, v.labels, "", "", v.sum)
		writeSample(w, name+"_count", h.labels, v.labels, "", "", float64(v.count))
	}
}

// ---- gauges ----

// Gauge is a value set directly.
type Gauge struct {
	help  string
	mu    sync.Mutex
	value float64
}

// Gauge registers a settable, unlabelled gauge.
func (r *Registry) Gauge(name, help string) *Gauge {
	g := &Gauge{help: help}
	r.register(name, g)
	return g
}

// Set replaces the value.
func (g *Gauge) Set(value float64) {
	g.mu.Lock()
	g.value = value
	g.mu.Unlock()
}

// Value reads it, for tests.
func (g *Gauge) Value() float64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.value
}

func (g *Gauge) write(w *bufio.Writer, name string) {
	writeHeader(w, name, g.help, "gauge")
	writeSample(w, name, nil, nil, "", "", g.Value())
}

type gaugeFunc struct {
	help   string
	labels []string
	kind   string
	fn     func() []Sample
}

// GaugeFunc registers a gauge computed at scrape time. fn must be cheap and must not block for
// long: it runs on the scrape request.
func (r *Registry) GaugeFunc(name, help string, fn func() float64) {
	r.register(name, gaugeFunc{help: help, kind: "gauge", fn: func() []Sample { return []Sample{{Value: fn()}} }})
}

// GaugeVecFunc registers a labelled gauge computed at scrape time.
func (r *Registry) GaugeVecFunc(name, help string, labels []string, fn func() []Sample) {
	r.register(name, gaugeFunc{help: help, labels: labels, kind: "gauge", fn: fn})
}

// CounterVecFunc registers a labelled counter read from somewhere else at scrape time -- a
// database pool's cumulative wait count, say -- which is monotonic but not owned here.
func (r *Registry) CounterVecFunc(name, help string, labels []string, fn func() []Sample) {
	r.register(name, gaugeFunc{help: help, labels: labels, kind: "counter", fn: fn})
}

func (g gaugeFunc) write(w *bufio.Writer, name string) {
	writeHeader(w, name, g.help, g.kind)
	for _, s := range g.fn() {
		writeSample(w, name, g.labels, s.Labels, "", "", s.Value)
	}
}

// ---- exposition ----

// WriteTo writes every family, sorted by name so the output is stable.
func (r *Registry) WriteTo(out *bufio.Writer) {
	r.mu.Lock()
	names := make([]string, 0, len(r.families))
	for name := range r.families {
		names = append(names, name)
	}
	families := make([]family, len(names))
	sort.Strings(names)
	for i, name := range names {
		families[i] = r.families[name]
	}
	r.mu.Unlock()
	for i, f := range families {
		f.write(out, names[i])
	}
}

// ServeHTTP answers a scrape.
func (r *Registry) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if req.Method != http.MethodGet && req.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	buffered := bufio.NewWriter(w)
	r.WriteTo(buffered)
	_ = buffered.Flush()
}

func writeHeader(w *bufio.Writer, name, help, kind string) {
	fmt.Fprintf(w, "# HELP %s %s\n# TYPE %s %s\n", name, escapeHelp(help), name, kind)
}

func writeSample(w *bufio.Writer, name string, labelNames, labelValues []string, extraName, extraValue string, value float64) {
	w.WriteString(name)
	pairs := 0
	for i, label := range labelNames {
		if i >= len(labelValues) {
			break
		}
		if pairs == 0 {
			w.WriteByte('{')
		} else {
			w.WriteByte(',')
		}
		pairs++
		w.WriteString(label)
		w.WriteString(`="`)
		w.WriteString(escapeLabel(labelValues[i]))
		w.WriteByte('"')
	}
	if extraName != "" {
		if pairs == 0 {
			w.WriteByte('{')
		} else {
			w.WriteByte(',')
		}
		pairs++
		w.WriteString(extraName)
		w.WriteString(`="`)
		w.WriteString(extraValue)
		w.WriteByte('"')
	}
	if pairs > 0 {
		w.WriteByte('}')
	}
	w.WriteByte(' ')
	w.WriteString(formatFloat(value))
	w.WriteByte('\n')
}

func formatFloat(v float64) string {
	switch {
	case math.IsInf(v, 1):
		return "+Inf"
	case math.IsInf(v, -1):
		return "-Inf"
	case math.IsNaN(v):
		return "NaN"
	}
	return strconv.FormatFloat(v, 'g', -1, 64)
}

var (
	labelEscaper = strings.NewReplacer(`\`, `\\`, "\n", `\n`, `"`, `\"`)
	helpEscaper  = strings.NewReplacer(`\`, `\\`, "\n", `\n`)
)

func escapeLabel(v string) string { return labelEscaper.Replace(v) }
func escapeHelp(v string) string  { return helpEscaper.Replace(v) }

func labelKey(values []string) string { return strings.Join(values, "\xff") }

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
