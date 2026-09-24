package loadgen

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ProcSample is one reading of a process's cumulative CPU time and current resident set.
type ProcSample struct {
	At         time.Time `json:"at"`
	CPUSeconds float64   `json:"cpuSeconds"`
	RSSBytes   uint64    `json:"rssBytes"`
}

// SampleProcess reads a process's CPU time and RSS.
//
// `/proc` on Linux, which is exact to the clock tick, and `ps` elsewhere -- which on macOS reports
// CPU time to the hundredth of a second and RSS in KiB. Either is far finer than a multi-second
// measurement window needs. A process this cannot read is an error rather than a zero, because a
// zero would print as "the relay used no memory".
func SampleProcess(pid int) (ProcSample, error) {
	now := time.Now()
	if runtime.GOOS == "linux" {
		return sampleProc(pid, now)
	}
	return samplePS(pid, now)
}

func sampleProc(pid int, now time.Time) (ProcSample, error) {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return ProcSample{}, err
	}
	// The command name is parenthesised and may contain spaces; every field after it is plain.
	end := bytes.LastIndexByte(raw, ')')
	if end < 0 {
		return ProcSample{}, errors.New("loadgen: unreadable /proc stat")
	}
	fields := strings.Fields(string(raw[end+1:]))
	// fields[0] is field 3 (state), so utime (14) is fields[11], stime (15) fields[12], rss (24)
	// fields[21].
	if len(fields) < 22 {
		return ProcSample{}, errors.New("loadgen: short /proc stat")
	}
	utime, err1 := strconv.ParseFloat(fields[11], 64)
	stime, err2 := strconv.ParseFloat(fields[12], 64)
	pages, err3 := strconv.ParseUint(fields[21], 10, 64)
	if err := errors.Join(err1, err2, err3); err != nil {
		return ProcSample{}, err
	}
	// USER_HZ is 100 on every Linux this will run on; it is not exposed without cgo.
	const userHZ = 100
	return ProcSample{
		At: now, CPUSeconds: (utime + stime) / userHZ, RSSBytes: pages * uint64(os.Getpagesize()),
	}, nil
}

func samplePS(pid int, now time.Time) (ProcSample, error) {
	out, err := exec.Command("ps", "-o", "rss=,time=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return ProcSample{}, fmt.Errorf("loadgen: ps -p %d: %w", pid, err)
	}
	fields := strings.Fields(string(out))
	if len(fields) != 2 {
		return ProcSample{}, fmt.Errorf("loadgen: unexpected ps output %q", out)
	}
	rssKiB, err := strconv.ParseUint(fields[0], 10, 64)
	if err != nil {
		return ProcSample{}, fmt.Errorf("loadgen: ps rss %q: %w", fields[0], err)
	}
	cpu, err := parseCPUTime(fields[1])
	if err != nil {
		return ProcSample{}, err
	}
	return ProcSample{At: now, CPUSeconds: cpu, RSSBytes: rssKiB * 1024}, nil
}

// parseCPUTime reads `ps`'s cumulative time: `[[dd-]hh:]mm:ss[.ss]`.
func parseCPUTime(value string) (float64, error) {
	days := 0.0
	if d, rest, ok := strings.Cut(value, "-"); ok {
		parsed, err := strconv.ParseFloat(d, 64)
		if err != nil {
			return 0, fmt.Errorf("loadgen: ps time %q: %w", value, err)
		}
		days, value = parsed, rest
	}
	parts := strings.Split(value, ":")
	total := 0.0
	for _, part := range parts {
		parsed, err := strconv.ParseFloat(part, 64)
		if err != nil {
			return 0, fmt.Errorf("loadgen: ps time %q: %w", value, err)
		}
		total = total*60 + parsed
	}
	return days*86400 + total, nil
}

// LoadAverage is the host's 1/5/15-minute load average as text, or "unknown".
//
// Recorded at the start and end of every run because the harness shares its host with the relay and
// with whatever else the host is doing. A load average above the core count means both processes
// were queueing for CPU, and a run taken then measures the host rather than the relay: during this
// harness's first sweeps a relay capped at one core failed while using a third of it.
func LoadAverage() string {
	if runtime.GOOS == "linux" {
		if raw, err := os.ReadFile("/proc/loadavg"); err == nil {
			if fields := strings.Fields(string(raw)); len(fields) >= 3 {
				return strings.Join(fields[:3], " ")
			}
		}
		return "unknown"
	}
	out, err := exec.Command("sysctl", "-n", "vm.loadavg").Output()
	if err != nil {
		return "unknown"
	}
	return strings.Trim(strings.TrimSpace(string(out)), "{} ")
}

// Sampler polls one process on an interval and keeps every reading.
type Sampler struct {
	pid      int
	interval time.Duration

	mu      sync.Mutex
	samples []ProcSample
	err     error
}

// NewSampler polls pid every interval until ctx ends.
func NewSampler(ctx context.Context, pid int, interval time.Duration) *Sampler {
	s := &Sampler{pid: pid, interval: interval}
	s.take()
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				s.take()
			}
		}
	}()
	return s
}

func (s *Sampler) take() ProcSample {
	sample, err := SampleProcess(s.pid)
	s.mu.Lock()
	defer s.mu.Unlock()
	if err != nil {
		s.err = err
		return ProcSample{}
	}
	s.samples = append(s.samples, sample)
	return sample
}

// Now takes a reading immediately, outside the schedule, and returns it. Used at phase boundaries
// so a window's CPU delta starts and ends exactly where the window does.
func (s *Sampler) Now() (ProcSample, error) {
	sample, err := SampleProcess(s.pid)
	if err != nil {
		return ProcSample{}, err
	}
	s.mu.Lock()
	s.samples = append(s.samples, sample)
	s.mu.Unlock()
	return sample, nil
}

// PeakRSS is the largest resident set seen in [from, to].
func (s *Sampler) PeakRSS(from, to time.Time) uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	var peak uint64
	for _, sample := range s.samples {
		if sample.At.Before(from) || sample.At.After(to) {
			continue
		}
		if sample.RSSBytes > peak {
			peak = sample.RSSBytes
		}
	}
	return peak
}

// Err is the last sampling failure, if any.
func (s *Sampler) Err() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.err
}
