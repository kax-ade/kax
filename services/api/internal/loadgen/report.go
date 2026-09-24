package loadgen

import (
	"fmt"
	"io"
	"sort"
	"strings"
	"time"
)

// WriteText prints one result for a human.
func (r *Result) WriteText(w io.Writer) {
	s := r.Scenario
	verdict := "PASS"
	if !r.Passed {
		verdict = "FAIL"
	}
	fmt.Fprintf(w, "== %s  machines=%d sessions/machine=%d viewers/session=%d outsiders=%d  (%d sockets)\n",
		verdict, s.Machines, s.SessionsPerMachine, s.ViewersPerSession, s.Outsiders, s.Connections())
	fmt.Fprintf(w, "   traffic: %.3g frames/s/session, sizes %s; upstream %.3g frames/s/viewer x %dB; window %s after %s warmup\n",
		s.FrameRate, r.SizeMix, s.UpstreamRate, s.UpstreamBytes, s.Duration, s.Warmup)
	if r.HostIdle >= 0 {
		fmt.Fprintf(w, "   host: %.0f%% idle across the window, other processes %.1f cores; load %s -> %s (%d logical CPUs)\n",
			100*r.HostIdle, r.OtherCores, r.HostLoadStart, r.HostLoadEnd, r.HostCPUs)
	} else {
		fmt.Fprintf(w, "   host: idle not measured; load %s -> %s (%d logical CPUs)\n", r.HostLoadStart, r.HostLoadEnd, r.HostCPUs)
	}
	c := r.Connect
	fmt.Fprintf(w, "   connect: %d/%d in %s  handshake p50 %s p99 %s  join p50 %s p99 %s\n",
		c.Succeeded, c.Attempted, round(c.Duration), round(c.Handshake.P50), round(c.Handshake.P99),
		round(c.Join.P50), round(c.Join.P99))
	writeFlow(w, "downstream", r.Downstream)
	if r.Upstream.FramesSent > 0 {
		writeFlow(w, "upstream  ", r.Upstream)
	}
	fmt.Fprintf(w, "   correctness: misrouted %d, outsider frames %d, surplus %d; disconnects %d; send errors %d; control msgs %d\n",
		r.Misrouted, r.OutsiderFrames, r.Surplus, r.Disconnects, r.SendErrors, r.ControlMessages)
	fmt.Fprintf(w, "   schedule: send lag p50 %s p99 %s max %s; %d late (>%s) of %d; %d due and never sent\n",
		round(r.SendLag.P50), round(r.SendLag.P99), round(r.SendLag.Max), r.LateSends, LateAfter, r.SendLag.Count, r.Unsent)
	writeProc(w, "relay  ", r.Relay)
	writeProc(w, "harness", r.Harness)
	for _, sample := range r.Connect.ErrorSamples {
		fmt.Fprintf(w, "   connect error: %s\n", sample)
	}
	if len(r.ControlByType) > 0 {
		keys := make([]string, 0, len(r.ControlByType))
		for k := range r.ControlByType {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		parts := make([]string, 0, len(keys))
		for _, k := range keys {
			parts = append(parts, fmt.Sprintf("%s %d", k, r.ControlByType[k]))
		}
		fmt.Fprintf(w, "   control: %s\n", strings.Join(parts, ", "))
	}
	if len(r.DisconnectTimeline) > 0 {
		seconds := make([]int, 0, len(r.DisconnectTimeline))
		for sec := range r.DisconnectTimeline {
			seconds = append(seconds, sec)
		}
		sort.Ints(seconds)
		parts := make([]string, 0, len(seconds))
		for _, sec := range seconds {
			parts = append(parts, fmt.Sprintf("%+ds:%d", sec, r.DisconnectTimeline[sec]))
		}
		fmt.Fprintf(w, "   disconnects by second from traffic start: %s (machines %d, viewers %d, outsiders %d)\n",
			strings.Join(parts, " "), r.DisconnectsByKind["machine"], r.DisconnectsByKind["viewer"], r.DisconnectsByKind["outsider"])
	}
	for _, sample := range r.DisconnectSamples {
		fmt.Fprintf(w, "   disconnect: %s\n", sample)
	}
	for _, failure := range r.Failures {
		fmt.Fprintf(w, "   FAILED %s\n", failure)
	}
	for _, caveat := range r.Caveats {
		fmt.Fprintf(w, "   CAVEAT %s\n", caveat)
	}
}

func writeFlow(w io.Writer, name string, f FlowResult) {
	l := f.Latency
	fmt.Fprintf(w, "   %s: %s frames/s -> %s deliveries/s (%s/s); loss %.4f%% (%d/%d)\n",
		name, si(f.FramesPerSec), si(f.DeliveriesPerSec), bytesSI(f.BytesPerSec), 100*f.LossRatio,
		f.Shortfall, f.Expected)
	pad := strings.Repeat(" ", len(name))
	fmt.Fprintf(w, "   %s  latency from send     p50 %s p90 %s p99 %s p99.9 %s max %s\n",
		pad, round(l.P50), round(l.P90), round(l.P99), round(l.P999), round(l.Max))
	d := f.ScheduledLatency
	fmt.Fprintf(w, "   %s  latency from schedule p50 %s p90 %s p99 %s p99.9 %s max %s\n",
		pad, round(d.P50), round(d.P90), round(d.P99), round(d.P999), round(d.Max))
}

func writeProc(w io.Writer, name string, p *ProcResult) {
	if p == nil {
		fmt.Fprintf(w, "   %s: not observed (no pid)\n", name)
		return
	}
	if p.Note != "" && p.BaselineRSS == 0 {
		fmt.Fprintf(w, "   %s: %s\n", name, p.Note)
		return
	}
	capped := ""
	if p.GOMAXPROCS > 0 {
		capped = fmt.Sprintf(" of %d", p.GOMAXPROCS)
	}
	fmt.Fprintf(w, "   %s: cpu %.2f%s cores (%.2f us/delivery); rss %s idle -> %s connected (%s/socket) -> %s peak\n",
		name, p.CPUCores, capped, p.CPUMicrosPerDelivery, bytesSI(float64(p.BaselineRSS)), bytesSI(float64(p.ConnectedRSS)),
		bytesSI(p.PerConnectionBytes), bytesSI(float64(p.PeakRSS)))
}

// WriteSummaryRow prints one row of a sweep table.
func WriteSummaryHeader(w io.Writer) {
	fmt.Fprintln(w, "| machines | viewers/session | sockets | frames/s | deliveries/s | MB/s | p50* | p99* | p99.9* | loss | relay cpu (cores) | relay us/delivery | relay rss | per socket | host idle / others | verdict |")
	fmt.Fprintln(w, "|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|")
}

func (r *Result) WriteSummaryRow(w io.Writer) {
	s := r.Scenario
	d := r.Downstream
	cpu, per, rss, sock := "-", "-", "-", "-"
	if r.Relay != nil && r.Relay.BaselineRSS > 0 {
		cpu = fmt.Sprintf("%.2f", r.Relay.CPUCores)
		if r.Relay.GOMAXPROCS > 0 {
			cpu += fmt.Sprintf(" / %d", r.Relay.GOMAXPROCS)
		}
		per = fmt.Sprintf("%.1f", r.Relay.CPUMicrosPerDelivery)
		rss = bytesSI(float64(r.Relay.PeakRSS))
		sock = bytesSI(r.Relay.PerConnectionBytes)
	}
	verdict := "pass"
	if !r.Passed {
		verdict = "FAIL: " + strings.Join(r.Failures, "; ")
	}
	if r.HostContended {
		verdict += " (host contended)"
	}
	fmt.Fprintf(w, "| %d | %d | %d | %s | %s | %.1f | %s | %s | %s | %.3f%% | %s | %s | %s | %s | %s | %s |\n",
		s.Machines, s.ViewersPerSession, s.Connections(), si(d.FramesPerSec), si(d.DeliveriesPerSec),
		d.BytesPerSec/1e6, round(d.ScheduledLatency.P50), round(d.ScheduledLatency.P99), round(d.ScheduledLatency.P999),
		100*d.LossRatio, cpu, per, rss, sock, hostCell(r), verdict)
}

func round(d time.Duration) string {
	switch {
	case d == 0:
		return "0"
	case d < time.Millisecond:
		return d.Round(time.Microsecond).String()
	case d < time.Second:
		return d.Round(10 * time.Microsecond).String()
	default:
		return d.Round(time.Millisecond).String()
	}
}

func si(v float64) string {
	switch {
	case v >= 1e6:
		return fmt.Sprintf("%.2fM", v/1e6)
	case v >= 1e3:
		return fmt.Sprintf("%.1fk", v/1e3)
	default:
		return fmt.Sprintf("%.0f", v)
	}
}

func bytesSI(v float64) string {
	switch {
	case v >= 1<<30:
		return fmt.Sprintf("%.2f GiB", v/(1<<30))
	case v >= 1<<20:
		return fmt.Sprintf("%.1f MiB", v/(1<<20))
	case v >= 1<<10:
		return fmt.Sprintf("%.1f KiB", v/(1<<10))
	default:
		return fmt.Sprintf("%.0f B", v)
	}
}

func hostCell(r *Result) string {
	if r.HostIdle < 0 {
		return "-"
	}
	return fmt.Sprintf("%.0f%% / %.1f cores", 100*r.HostIdle, r.OtherCores)
}
