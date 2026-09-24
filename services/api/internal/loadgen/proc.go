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
// Recorded at the start and end of every run as context only. It is not the contention signal --
// HostCPUWindow is, for the reason given there -- but it is what an operator reading a report on a
// Linux box will reach for first, so it is printed beside it.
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

// HostCPUWindow measures the whole host's CPU over a window that starts now and lasts about d.
// The returned function blocks until the window is over and reports the fraction of CPU time that
// was idle across it.
//
// This, not the load average, is what says whether the relay could have been starved: on macOS the
// load average counts threads blocked in the kernel, and on the shared host these numbers were first
// taken on it sat between 17 and 40 while 50-80% of the CPU was idle. Idle CPU across the window is
// the direct question -- if there was spare CPU throughout, the relay was not queueing for it.
//
// `/proc/stat` on Linux; `iostat`'s second report on macOS, which is the average over its interval
// at whole-percent and whole-second resolution. On Linux the figure is host-wide: a relay throttled
// by a cgroup CPU quota can be starved while the host shows idle CPU, and this cannot see that.
func HostCPUWindow(d time.Duration) func() (idle float64, ok bool) {
	if runtime.GOOS == "linux" {
		start, okStart := readProcStat()
		return func() (float64, bool) {
			end, okEnd := readProcStat()
			if !okStart || !okEnd || end.total <= start.total {
				return 0, false
			}
			return float64(end.idle-start.idle) / float64(end.total-start.total), true
		}
	}
	seconds := int(d.Round(time.Second) / time.Second)
	if seconds < 1 {
		seconds = 1
	}
	type answer struct {
		idle float64
		ok   bool
	}
	result := make(chan answer, 1)
	go func() {
		// Bounded, so a wedged iostat costs a missing figure rather than a hung run.
		ctx, cancel := context.WithTimeout(context.Background(), d+15*time.Second)
		defer cancel()
		out, err := exec.CommandContext(ctx, "iostat", "-n", "0", "-w", strconv.Itoa(seconds), "-c", "2").Output()
		if err != nil {
			result <- answer{}
			return
		}
		lines := strings.Split(strings.TrimSpace(string(out)), "\n")
		fields := strings.Fields(lines[len(lines)-1])
		if len(fields) < 3 {
			result <- answer{}
			return
		}
		idle, err := strconv.ParseFloat(fields[2], 64)
		result <- answer{idle: idle / 100, ok: err == nil}
	}()
	return func() (float64, bool) {
		a := <-result
		return a.idle, a.ok
	}
}

type procStat struct{ idle, total uint64 }

func readProcStat() (procStat, bool) {
	raw, err := os.ReadFile("/proc/stat")
	if err != nil {
		return procStat{}, false
	}
	line, _, _ := strings.Cut(string(raw), "\n")
	fields := strings.Fields(line)
	if len(fields) < 5 || fields[0] != "cpu" {
		return procStat{}, false
	}
	var stat procStat
	// user nice system idle iowait irq softirq steal. guest and guest_nice follow, and are already
	// counted inside user and nice, so summing them would count guest time twice.
	if len(fields) > 9 {
		fields = fields[:9]
	}
	for i, field := range fields[1:] {
		v, err := strconv.ParseUint(field, 10, 64)
		if err != nil {
			return procStat{}, false
		}
		stat.total += v
		if i == 3 || i == 4 { // idle, iowait
			stat.idle += v
		}
	}
	return stat, true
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
