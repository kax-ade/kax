package loadgen

import (
	"math"
	"math/bits"
	"time"
)

// Histogram is a log-linear histogram of durations in nanoseconds.
//
// Each power of two is split into 32 linear sub-buckets, so a reported percentile is within about
// 3% of the true value (the bucket width over its lower bound is at most 1/32). That is far finer
// than the run-to-run noise of a loopback benchmark, and it makes recording one array increment --
// which matters because a receiver records every delivery and must not become the bottleneck it is
// measuring.
//
// Not safe for concurrent use. Each receiving goroutine owns one and they are merged after the run;
// a shared atomic histogram would put every core on the same few cache lines at a million
// increments a second, which is the kind of contention that distorts the thing being measured.
type Histogram struct {
	counts [histBuckets]uint64
	count  uint64
	sum    float64
	min    uint64
	max    uint64
}

const (
	histSubBits  = 5
	histSubCount = 1 << histSubBits
	// 64 exponents cover every uint64, so no value is ever clamped.
	histBuckets = 64 * histSubCount
)

func histBucket(v uint64) int {
	if v < histSubCount {
		return int(v)
	}
	e := bits.Len64(v) - histSubBits // >= 1
	m := v >> (e - 1)                // in [32, 64)
	return e*histSubCount + int(m-histSubCount)
}

// histBounds is the half-open range [lower, lower+width) bucket i covers.
func histBounds(i int) (lower, width uint64) {
	if i < histSubCount {
		return uint64(i), 1
	}
	e := i / histSubCount
	m := uint64(i%histSubCount + histSubCount)
	return m << (e - 1), 1 << (e - 1)
}

// Record adds one observation. A negative duration -- possible only if the clock stepped backwards
// between send and receive -- is recorded as zero rather than wrapped into an enormous value.
func (h *Histogram) Record(d time.Duration) {
	v := uint64(0)
	if d > 0 {
		v = uint64(d)
	}
	h.counts[histBucket(v)]++
	if h.count == 0 || v < h.min {
		h.min = v
	}
	if v > h.max {
		h.max = v
	}
	h.count++
	h.sum += float64(v)
}

// Merge adds another histogram's observations into this one.
func (h *Histogram) Merge(other *Histogram) {
	if other == nil || other.count == 0 {
		return
	}
	for i, c := range other.counts {
		h.counts[i] += c
	}
	if h.count == 0 || other.min < h.min {
		h.min = other.min
	}
	if other.max > h.max {
		h.max = other.max
	}
	h.count += other.count
	h.sum += other.sum
}

// Count is the number of observations.
func (h *Histogram) Count() uint64 { return h.count }

// Quantile reports the q-th quantile (0 < q <= 1) as the midpoint of the bucket it falls in,
// clamped to the observed min and max so that p100 is the true maximum rather than a bucket edge.
func (h *Histogram) Quantile(q float64) time.Duration {
	if h.count == 0 {
		return 0
	}
	rank := uint64(math.Ceil(q * float64(h.count)))
	if rank < 1 {
		rank = 1
	}
	var seen uint64
	for i, c := range h.counts {
		seen += c
		if seen >= rank {
			lower, width := histBounds(i)
			mid := lower + width/2
			if mid < h.min {
				mid = h.min
			}
			if mid > h.max {
				mid = h.max
			}
			return time.Duration(mid)
		}
	}
	return time.Duration(h.max)
}

// Mean is the arithmetic mean, exact rather than bucketed.
func (h *Histogram) Mean() time.Duration {
	if h.count == 0 {
		return 0
	}
	return time.Duration(h.sum / float64(h.count))
}

// Max is the largest observation, exact.
func (h *Histogram) Max() time.Duration { return time.Duration(h.max) }

// Summary is a histogram reduced to the numbers a report prints.
type Summary struct {
	Count uint64        `json:"count"`
	Mean  time.Duration `json:"meanNs"`
	P50   time.Duration `json:"p50Ns"`
	P90   time.Duration `json:"p90Ns"`
	P99   time.Duration `json:"p99Ns"`
	P999  time.Duration `json:"p999Ns"`
	Max   time.Duration `json:"maxNs"`
}

// Summarize reduces a histogram.
func (h *Histogram) Summarize() Summary {
	return Summary{
		Count: h.count, Mean: h.Mean(),
		P50: h.Quantile(0.50), P90: h.Quantile(0.90), P99: h.Quantile(0.99), P999: h.Quantile(0.999),
		Max: h.Max(),
	}
}
