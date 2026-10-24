// Command cadre-loadgen is the Go relay's fan-out load harness (issue #160).
//
// It enrols N machines with S sessions each and M viewers per session, drives realistic frame
// sizes and rates in both directions, and reports delivery latency percentiles, throughput, loss,
// misrouting, and the relay process's CPU and resident memory. A sweep steps one dimension up until
// a run fails, and reports the step that failed and why.
//
// # Two ways to point it at a relay
//
//	cadre-loadgen run -relay-bin ./cadre-relay [flags]   # spawns a fresh relay per run (preferred)
//	cadre-loadgen prepare -dir D [flags]                 # writes fixture + JWKS + env for a relay you start
//	cadre-loadgen run -url ws://host:port/relay/v1 -relay-pid PID [flags]
//
// # The socket-cap run
//
//	cadre-loadgen sockets -relay-bin ./cadre-relay [flags]
//
// Checks the relay's connection caps (#747) rather than its fan-out: it holds unauthenticated
// sockets from one address until the per-address unauthenticated cap refuses, authenticated
// sockets from one address until the per-address cap refuses, and sockets from many addresses until
// the node cap refuses, with a witness session streaming throughout. internal/loadgen sockets.go
// says what each check means. It only spawns: it would be a socket flood against anything else.
//
// A spawned relay gets **only** the environment this command builds -- never the caller's -- so a
// `DATABASE_URL` or `CADRE_RELAY_REDIS_URL` in the shell cannot turn a load test into writes against
// a real database. It runs against a generated authorization fixture that trusts a harness-only
// issuer and audiences (internal/loadgen identity.go), so its tokens mean nothing to a real
// deployment and a real deployment's tokens mean nothing to it.
//
// **Never point `-url` at the hosted relay.** It would refuse every token (wrong issuer), so the
// run would measure nothing -- and it would still be a connection storm against production.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/loadgen"
	"github.com/AlayaGear/gear-cadre/services/api/internal/relay"
)

func main() {
	args := os.Args[1:]
	command := "run"
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		command, args = args[0], args[1:]
	}
	var err error
	switch command {
	case "run":
		err = runCommand(args)
	case "prepare":
		err = prepareCommand(args)
	case "sockets":
		err = socketsCommand(args)
	default:
		err = fmt.Errorf("unknown command %q (want run, prepare or sockets)", command)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "cadre-loadgen:", err)
		os.Exit(1)
	}
}

type flags struct {
	scenario   loadgen.Scenario
	thresholds loadgen.Thresholds
	sizes      string
}

func scenarioFlags(fs *flag.FlagSet) *flags {
	f := &flags{thresholds: loadgen.DefaultThresholds}
	s := &f.scenario
	fs.IntVar(&s.Machines, "machines", 10, "machine uplinks")
	fs.IntVar(&s.SessionsPerMachine, "sessions", 1, "sessions per machine")
	fs.IntVar(&s.ViewersPerSession, "viewers", 3, "viewers (distinct users) per session")
	fs.IntVar(&s.Outsiders, "outsiders", 10, "connected users that join nothing and must receive nothing")
	fs.Float64Var(&s.FrameRate, "rate", 10, "machine->session frames per second, per session")
	fs.StringVar(&f.sizes, "sizes", loadgen.FormatSizes(loadgen.DefaultSizes), "ciphertext size mix, bytes:weight,...")
	fs.Float64Var(&s.UpstreamRate, "upstream-rate", 0.5, "viewer->machine frames per second, per viewer (0 disables)")
	fs.IntVar(&s.UpstreamBytes, "upstream-bytes", 256, "ciphertext size of an upstream frame")
	fs.DurationVar(&s.Warmup, "warmup", 3*time.Second, "unmeasured traffic before the window")
	fs.DurationVar(&s.Duration, "duration", 15*time.Second, "measured window")
	fs.DurationVar(&s.Drain, "drain", 2*time.Second, "time receivers keep counting after senders stop")
	fs.IntVar(&s.DialConcurrency, "dial-concurrency", 64, "handshakes in flight at once")
	fs.Int64Var(&s.Seed, "seed", 1, "seed for size draws and send phases")
	fs.IntVar(&s.MachineOffset, "machine-offset", 0, "shift every id by this many machines, so several harness processes can drive disjoint parts of one prepared relay")
	fs.DurationVar(&f.thresholds.MaxP99, "max-p99", f.thresholds.MaxP99, "downstream p99 above which a run fails")
	fs.Float64Var(&f.thresholds.MaxLoss, "max-loss", f.thresholds.MaxLoss, "fraction of deliveries that may be missing")
	fs.Float64Var(&f.thresholds.MaxLateFraction, "max-late", f.thresholds.MaxLateFraction, "fraction of sends that may start over 100ms late")
	return f
}

func (f *flags) finish() error {
	sizes, err := loadgen.ParseSizes(f.sizes)
	if err != nil {
		return err
	}
	f.scenario.Sizes = sizes
	return f.scenario.Validate()
}

// ---- prepare ----

func prepareCommand(args []string) error {
	fs := flag.NewFlagSet("prepare", flag.ExitOnError)
	f := scenarioFlags(fs)
	dir := fs.String("dir", "", "directory to write fixture.json, jwks.json and relay.env into")
	addr := fs.String("addr", "127.0.0.1:8181", "listen address to put in relay.env")
	_ = fs.Parse(args)
	if *dir == "" {
		return errors.New("prepare needs -dir")
	}
	if err := f.finish(); err != nil {
		return err
	}
	identity, err := loadgen.NewIdentity()
	if err != nil {
		return err
	}
	env, err := writeRelayFiles(*dir, identity, f.scenario.Fixture(), *addr)
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(*dir, "relay.env"), []byte(strings.Join(env, "\n")+"\n"), 0o600); err != nil {
		return err
	}
	fmt.Printf("wrote %s/{fixture.json,jwks.json,relay.env}\n", *dir)
	fmt.Printf("start the relay with:  env -i PATH=\"$PATH\" $(cat %s/relay.env) ./cadre-relay\n", *dir)
	fmt.Printf("then run the same shape with:  cadre-loadgen run -url ws://%s%s -relay-pid <pid> <the same scenario flags>\n", *addr, relay.Path)
	return nil
}

// writeRelayFiles writes what a relay over this fixture needs and returns its environment.
func writeRelayFiles(dir string, identity *loadgen.Identity, document relay.Fixture, addr string) ([]string, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	fixture, err := json.Marshal(document)
	if err != nil {
		return nil, err
	}
	jwks, err := json.Marshal(identity.JWKS())
	if err != nil {
		return nil, err
	}
	fixturePath := filepath.Join(dir, "fixture.json")
	jwksPath := filepath.Join(dir, "jwks.json")
	if err := os.WriteFile(fixturePath, fixture, 0o600); err != nil {
		return nil, err
	}
	if err := os.WriteFile(jwksPath, jwks, 0o600); err != nil {
		return nil, err
	}
	return []string{
		relay.EnvAddr + "=" + addr,
		relay.EnvIssuer + "=" + loadgen.Issuer,
		relay.EnvUserAudience + "=" + loadgen.UserAudience,
		relay.EnvMachineAudience + "=" + loadgen.MachineAudience,
		relay.EnvJWKSFile + "=" + jwksPath,
		relay.EnvFixture + "=" + fixturePath,
	}, nil
}

// ---- run ----

func runCommand(args []string) error {
	fs := flag.NewFlagSet("run", flag.ExitOnError)
	f := scenarioFlags(fs)
	relayBin := fs.String("relay-bin", "", "cadre-relay binary to spawn, fresh, for every run")
	target := fs.String("url", "", "an already-running relay's /relay/v1 URL (started from `prepare`'s files)")
	relayPID := fs.Int("relay-pid", 0, "with -url: the relay's pid, so its CPU and RSS can be sampled")
	relayProcs := fs.Int("relay-gomaxprocs", 0, "with -relay-bin: cap the relay at N cores (GOMAXPROCS), standing in for an N-vCPU box; 0 leaves it uncapped")
	sweep := fs.String("sweep", "", "step one dimension until a run fails: machines=10,100,1000 | viewers=... | sessions=... | rate=... | outsiders=...")
	keepGoing := fs.Bool("keep-going", false, "with -sweep: run every step even after one fails")
	jsonOut := fs.String("json", "", "write every result as a JSON array to this file")
	quiet := fs.Bool("quiet", false, "no progress lines")
	allowRemote := fs.Bool("allow-remote", false, "with -url: permit a relay that is not on loopback")
	_ = fs.Parse(args)
	if err := f.finish(); err != nil {
		return err
	}
	if (*relayBin == "") == (*target == "") {
		return errors.New("give exactly one of -relay-bin (spawn a relay) or -url (target a running one)")
	}
	if *target != "" {
		if err := checkTarget(*target, *allowRemote); err != nil {
			return err
		}
		if *sweep != "" {
			// One long-lived relay across steps would carry heap from earlier steps into later
			// baselines, understating per-socket memory, and a step larger than the fixture it was
			// prepared with would fail every join. A sweep gets a fresh relay per step or none.
			return errors.New("-sweep needs -relay-bin, so that every step gets a fresh relay")
		}
	}
	identity, err := loadgen.NewIdentity()
	if err != nil {
		return err
	}
	logf := func(format string, args ...any) {
		if !*quiet {
			fmt.Fprintf(os.Stderr, "  %s "+format+"\n", append([]any{time.Now().Format("15:04:05")}, args...)...)
		}
	}

	steps := []loadgen.Scenario{f.scenario}
	sweepKey := ""
	if *sweep != "" {
		sweepKey, steps, err = expandSweep(*sweep, f.scenario)
		if err != nil {
			return err
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	printHost(os.Stdout)
	var results []*loadgen.Result
	// Written after every step, so a step that cannot run -- a relay that never became healthy --
	// does not take the steps before it with it.
	save := func() error {
		if *jsonOut == "" {
			return nil
		}
		encoded, err := json.MarshalIndent(results, "", "  ")
		if err != nil {
			return err
		}
		return os.WriteFile(*jsonOut, encoded, 0o644)
	}
	for i, scenario := range steps {
		if ctx.Err() != nil {
			break
		}
		if sweepKey != "" {
			logf("step %d/%d: %s", i+1, len(steps), describe(scenario))
		}
		result, err := runOne(ctx, *relayBin, *target, *relayPID, *relayProcs, identity, scenario, f.thresholds, logf)
		if err != nil {
			if saveErr := save(); saveErr != nil {
				logf("cannot write %s: %v", *jsonOut, saveErr)
			}
			return fmt.Errorf("step %d (%s): %w", i+1, describe(scenario), err)
		}
		results = append(results, result)
		if err := save(); err != nil {
			return err
		}
		result.WriteText(os.Stdout)
		fmt.Println()
		if !result.Passed && sweepKey != "" && !*keepGoing {
			logf("stopping the sweep: step %d failed", i+1)
			break
		}
	}

	if len(results) > 1 {
		fmt.Println("sweep summary (" + sweepKey + "):")
		loadgen.WriteSummaryHeader(os.Stdout)
		for _, r := range results {
			r.WriteSummaryRow(os.Stdout)
		}
		fmt.Println("* latency from each frame's scheduled send time, so a sender held back by the relay is not hidden.")
		lastPass, firstFail := -1, -1
		for i, r := range results {
			if r.Passed && firstFail < 0 {
				lastPass = i
			}
			if !r.Passed && firstFail < 0 {
				firstFail = i
			}
		}
		switch {
		case firstFail < 0:
			fmt.Println("no step failed: the failure point is beyond the largest step.")
		case lastPass < 0:
			fmt.Printf("the first step already failed: %s\n", strings.Join(results[firstFail].Failures, "; "))
		default:
			fmt.Printf("failure point: passed at %s, failed at %s (%s)\n", describe(results[lastPass].Scenario),
				describe(results[firstFail].Scenario), strings.Join(results[firstFail].Failures, "; "))
		}
		if firstFail >= 0 && len(results[firstFail].Caveats) > 0 {
			fmt.Printf("caveat: %s\n", strings.Join(results[firstFail].Caveats, "; "))
		}
	}
	return nil
}

// ---- sockets ----

func socketsCommand(args []string) error {
	fs := flag.NewFlagSet("sockets", flag.ExitOnError)
	var s loadgen.SocketCapScenario
	relayBin := fs.String("relay-bin", "", "cadre-relay binary to spawn, fresh, for the run")
	relayProcs := fs.Int("relay-gomaxprocs", 0, "cap the relay at N cores (GOMAXPROCS); 0 leaves it uncapped")
	fs.IntVar(&s.PendingPerClient, "pending-cap", 0, "set the relay's unauthenticated-sockets-per-address cap ("+relay.EnvMaxPendingSocketsPerIP+"); 0 runs its default")
	fs.IntVar(&s.PerClient, "per-address-cap", 0, "set the relay's sockets-per-address cap ("+relay.EnvMaxSocketsPerIP+"); 0 runs its default")
	fs.IntVar(&s.Total, "node-cap", 0, "set the relay's sockets-per-node cap ("+relay.EnvMaxSockets+"); 0 runs its default")
	fs.IntVar(&s.Extra, "extra", 16, "attempts past each cap, every one of which must be refused")
	fs.DurationVar(&s.Hold, "hold", 3*time.Second, "how long to hold the unauthenticated sockets before checking they are still open (under the relay's handshake deadline)")
	fs.IntVar(&s.DialConcurrency, "dial-concurrency", 64, "dials in flight at once")
	fs.Float64Var(&s.WitnessRate, "witness-rate", 20, "frames per second the witness machine streams to its viewer")
	jsonOut := fs.String("json", "", "write the result as JSON to this file")
	quiet := fs.Bool("quiet", false, "no progress lines")
	_ = fs.Parse(args)
	if *relayBin == "" {
		return errors.New("sockets needs -relay-bin: it spawns its own relay, and floods nothing else")
	}
	if err := s.Validate(); err != nil {
		return err
	}
	// Every harness socket is one ephemeral port on 127.0.0.1 towards one relay port, so the node
	// cap cannot be filled past the local port range. Running into it reads as connection errors in
	// the node phase -- and slows the witness by seconds -- which is the harness failing, not the
	// relay. macOS's default range is 16,384 ports, below the relay's 20,000 default.
	if ports, ok := ephemeralPorts(); ok && s.Limits().Total+1024 > ports {
		return fmt.Errorf("the node cap (%d) does not fit this host's %d ephemeral ports with room to spare; "+
			"pass -node-cap below %d, or run on a host with a wider range (Linux's default is 28,232)",
			s.Limits().Total, ports, ports-1024)
	}
	identity, err := loadgen.NewIdentity()
	if err != nil {
		return err
	}
	logf := func(format string, args ...any) {
		if !*quiet {
			fmt.Fprintf(os.Stderr, "  %s "+format+"\n", append([]any{time.Now().Format("15:04:05")}, args...)...)
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// One hop of X-Forwarded-For, as deploy/docker-compose.yml runs it behind Caddy: it is how one
	// loopback harness is many client addresses. The caps are passed only when set, so a default
	// run checks the relay's own defaults rather than the harness's copy of them.
	env := []string{relay.EnvTrustProxy + "=1"}
	for _, c := range []struct {
		name  string
		value int
	}{{relay.EnvMaxPendingSocketsPerIP, s.PendingPerClient}, {relay.EnvMaxSocketsPerIP, s.PerClient}, {relay.EnvMaxSockets, s.Total}} {
		if c.value > 0 {
			env = append(env, c.name+"="+strconv.Itoa(c.value))
		}
	}
	printHost(os.Stdout)
	spawned, err := spawnRelay(ctx, *relayBin, *relayProcs, identity, s.Fixture(), env)
	if err != nil {
		return err
	}
	defer spawned.stop()
	logf("relay pid %d on %s (log %s)", spawned.cmd.Process.Pid, spawned.url, spawned.logPath)
	// The relay states the caps it enforces on its startup line. The run's counts are only as good
	// as the harness's expectation of those caps, so the two are compared before anything is sent.
	stated, err := relayStatedCaps(spawned.logPath)
	if err != nil {
		return err
	}
	fmt.Printf("relay startup line: %s\n\n", stated.line)
	if want := s.Limits(); stated.limits != want || stated.trust != "1-hop" {
		return fmt.Errorf("the relay enforces %+v trusting %q, but the run expects %+v trusting one hop", stated.limits, stated.trust, want)
	}
	result, err := loadgen.SocketCapRun(ctx, loadgen.Target{URL: spawned.url, PID: spawned.cmd.Process.Pid}, identity, s, logf)
	if err != nil {
		return err
	}
	if *jsonOut != "" {
		encoded, err := json.MarshalIndent(result, "", "  ")
		if err != nil {
			return err
		}
		if err := os.WriteFile(*jsonOut, encoded, 0o644); err != nil {
			return err
		}
	}
	result.WriteText(os.Stdout)
	if !result.Passed {
		return fmt.Errorf("the socket-cap run failed: %s", strings.Join(result.Failures, "; "))
	}
	return nil
}

// ephemeralPorts is the size of this host's local port range, when it can be read.
func ephemeralPorts() (int, bool) {
	var first, last int
	if runtime.GOOS == "linux" {
		raw, err := os.ReadFile("/proc/sys/net/ipv4/ip_local_port_range")
		if err != nil {
			return 0, false
		}
		if _, err := fmt.Sscan(string(raw), &first, &last); err != nil {
			return 0, false
		}
	} else {
		out, err := exec.Command("sysctl", "-n", "net.inet.ip.portrange.first", "net.inet.ip.portrange.last").Output()
		if err != nil {
			return 0, false
		}
		if _, err := fmt.Sscan(string(out), &first, &last); err != nil {
			return 0, false
		}
	}
	if last < first {
		return 0, false
	}
	return last - first + 1, true
}

type statedCaps struct {
	limits relay.SocketLimits
	trust  string
	line   string
}

var statedCapsPattern = regexp.MustCompile(`sockets=pending-per-ip:(\d+),per-ip:(\d+),node:(\d+) trust-proxy=([^ )]+)`)

// relayStatedCaps reads the caps and trust posture off cadre-relay's `listening on` line.
func relayStatedCaps(logPath string) (statedCaps, error) {
	raw, err := os.ReadFile(logPath)
	if err != nil {
		return statedCaps{}, err
	}
	match := statedCapsPattern.FindStringSubmatch(string(raw))
	if match == nil {
		return statedCaps{}, fmt.Errorf("the relay's log states no socket caps (has its startup line changed?):\n%s", lastLines(string(raw), 10))
	}
	atoi := func(v string) int { n, _ := strconv.Atoi(v); return n }
	return statedCaps{
		limits: relay.SocketLimits{PendingPerClient: atoi(match[1]), PerClient: atoi(match[2]), Total: atoi(match[3])},
		trust:  match[4], line: match[0],
	}, nil
}

// checkTarget refuses a relay that is not on loopback unless told otherwise. The harness is a
// connection storm by design; pointing it at a shared relay by accident is the mistake this makes
// deliberate. (A real deployment would refuse the harness's tokens anyway -- different issuer and
// audiences -- so it would measure nothing, but it would still be the storm.)
func checkTarget(raw string, allowRemote bool) error {
	parsed, err := url.Parse(raw)
	if err != nil || (parsed.Scheme != "ws" && parsed.Scheme != "wss") || parsed.Host == "" {
		return fmt.Errorf("-url %q is not a ws:// or wss:// URL", raw)
	}
	if allowRemote {
		return nil
	}
	if isLoopback(raw) {
		return nil
	}
	return fmt.Errorf("-url %q is not on loopback; pass -allow-remote if you mean it (never the hosted relay)", raw)
}

func describe(s loadgen.Scenario) string {
	return fmt.Sprintf("machines=%d sessions=%d viewers=%d outsiders=%d rate=%g (%d sockets)",
		s.Machines, s.SessionsPerMachine, s.ViewersPerSession, s.Outsiders, s.FrameRate, s.Connections())
}

func expandSweep(spec string, base loadgen.Scenario) (string, []loadgen.Scenario, error) {
	key, values, ok := strings.Cut(spec, "=")
	if !ok {
		return "", nil, fmt.Errorf("-sweep %q is not of the form key=v1[,v2]", spec)
	}
	var steps []loadgen.Scenario
	for _, raw := range strings.Split(values, ",") {
		raw = strings.TrimSpace(raw)
		step := base
		if key == "rate" {
			v, err := strconv.ParseFloat(raw, 64)
			if err != nil {
				return "", nil, fmt.Errorf("-sweep rate value %q: %w", raw, err)
			}
			step.FrameRate = v
		} else {
			v, err := strconv.Atoi(raw)
			if err != nil {
				return "", nil, fmt.Errorf("-sweep %s value %q: %w", key, raw, err)
			}
			switch key {
			case "machines":
				step.Machines = v
			case "viewers":
				step.ViewersPerSession = v
			case "sessions":
				step.SessionsPerMachine = v
			case "outsiders":
				step.Outsiders = v
			default:
				return "", nil, fmt.Errorf("-sweep key %q is not one of machines, viewers, sessions, rate, outsiders", key)
			}
		}
		if err := step.Validate(); err != nil {
			return "", nil, err
		}
		steps = append(steps, step)
	}
	return key, steps, nil
}

func runOne(ctx context.Context, relayBin, target string, relayPID, relayProcs int, identity *loadgen.Identity, scenario loadgen.Scenario, thresholds loadgen.Thresholds, logf func(string, ...any)) (*loadgen.Result, error) {
	if target != "" {
		return loadgen.Run(ctx, loadgen.Target{URL: target, PID: relayPID, Remote: !isLoopback(target)}, identity, scenario, thresholds, logf)
	}
	spawned, err := spawnRelay(ctx, relayBin, relayProcs, identity, scenario.Fixture(), nil)
	if err != nil {
		return nil, err
	}
	defer spawned.stop()
	logf("relay pid %d on %s (log %s)", spawned.cmd.Process.Pid, spawned.url, spawned.logPath)
	result, err := loadgen.Run(ctx, loadgen.Target{URL: spawned.url, PID: spawned.cmd.Process.Pid}, identity, scenario, thresholds, logf)
	if result != nil && result.Relay != nil {
		result.Relay.GOMAXPROCS = relayProcs
	}
	return result, err
}

type spawnedRelay struct {
	cmd     *exec.Cmd
	url     string
	dir     string
	logPath string
	log     io.Closer
}

// spawnRelay starts a fresh relay on a free loopback port with a clean environment plus extraEnv,
// and waits for its health route.
func spawnRelay(ctx context.Context, bin string, procs int, identity *loadgen.Identity, fixture relay.Fixture, extraEnv []string) (*spawnedRelay, error) {
	dir, err := os.MkdirTemp("", "cadre-loadgen-")
	if err != nil {
		return nil, err
	}
	started := false
	defer func() {
		if !started {
			_ = os.RemoveAll(dir)
		}
	}()
	addr, err := freeLoopbackAddr()
	if err != nil {
		return nil, err
	}
	env, err := writeRelayFiles(dir, identity, fixture, addr)
	if err != nil {
		return nil, err
	}
	env = append(env, extraEnv...)
	// Only what the relay needs plus PATH and HOME -- never the caller's environment. See the
	// package doc: an inherited DATABASE_URL would switch the relay from the fixture to a real
	// database (and LoadConfig would refuse both being set, which is the lesser outcome).
	env = append(env, "PATH="+os.Getenv("PATH"), "HOME="+os.Getenv("HOME"))
	if procs > 0 {
		// A cap on the Go scheduler's parallelism, not a cgroup: threads blocked in syscalls do not
		// count against it, so this is a close stand-in for an N-vCPU box rather than an exact one.
		env = append(env, "GOMAXPROCS="+strconv.Itoa(procs))
	}
	if tmp := os.Getenv("TMPDIR"); tmp != "" {
		env = append(env, "TMPDIR="+tmp)
	}
	logPath := filepath.Join(dir, "relay.log")
	logFile, err := os.Create(logPath)
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(bin)
	cmd.Env = env
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	if err := cmd.Start(); err != nil {
		_ = logFile.Close()
		return nil, fmt.Errorf("start %s: %w", bin, err)
	}
	started = true // from here on s.stop owns the directory
	s := &spawnedRelay{cmd: cmd, url: "ws://" + addr + relay.Path, dir: dir, logPath: logPath, log: logFile}
	if err := waitHealthy(ctx, "http://"+addr+"/health", 20*time.Second); err != nil {
		tail, _ := os.ReadFile(logPath)
		s.stop()
		return nil, fmt.Errorf("the relay did not become healthy: %w\n%s", err, lastLines(string(tail), 20))
	}
	return s, nil
}

func (s *spawnedRelay) stop() {
	if s.cmd.Process != nil {
		_ = s.cmd.Process.Signal(syscall.SIGTERM)
		done := make(chan struct{})
		go func() { _ = s.cmd.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			_ = s.cmd.Process.Kill()
			<-done
		}
	}
	_ = s.log.Close()
	// The fixture, key set and log are regenerated every run; a failed start already printed the
	// log's tail.
	_ = os.RemoveAll(s.dir)
}

func freeLoopbackAddr() (string, error) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	defer listener.Close()
	return listener.Addr().String(), nil
}

func waitHealthy(ctx context.Context, url string, budget time.Duration) error {
	client := &http.Client{Timeout: time.Second, Transport: &http.Transport{Proxy: nil}}
	deadline := time.Now().Add(budget)
	var last error
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		resp, err := client.Get(url)
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return nil
			}
			last = fmt.Errorf("health answered %d", resp.StatusCode)
		} else {
			last = err
		}
		time.Sleep(100 * time.Millisecond)
	}
	return last
}

func lastLines(text string, n int) string {
	lines := strings.Split(strings.TrimRight(text, "\n"), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

// printHost records the machine the numbers were taken on, because a number without its machine
// is the arithmetic this harness exists to replace.
func printHost(w io.Writer) {
	host, _ := os.Hostname()
	model := ""
	if runtime.GOOS == "darwin" {
		if out, err := exec.Command("sysctl", "-n", "machdep.cpu.brand_string").Output(); err == nil {
			model = strings.TrimSpace(string(out))
		}
	} else if raw, err := os.ReadFile("/proc/cpuinfo"); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			if name, value, ok := strings.Cut(line, ":"); ok && strings.TrimSpace(name) == "model name" {
				model = strings.TrimSpace(value)
				break
			}
		}
	}
	fmt.Fprintf(w, "host %s: %s/%s, %d logical CPUs, %s, %s; load average %s\n\n", host, runtime.GOOS,
		runtime.GOARCH, runtime.NumCPU(), model, runtime.Version(), loadgen.LoadAverage())
}

func isLoopback(raw string) bool {
	parsed, err := url.Parse(raw)
	if err != nil {
		return false
	}
	host := parsed.Hostname()
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}
