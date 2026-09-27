package loadgen

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/relay"
)

// SizeWeight is one entry of the frame-size mix: frames whose `ciphertext` is Bytes long, drawn
// with relative probability Weight.
type SizeWeight struct {
	Bytes  int
	Weight int
}

// DefaultSizes is the machine->session frame mix a run uses unless told otherwise.
//
// **An assumption, not telemetry**, and labelled as one wherever a number derived from it is
// reported. There is no production traffic to sample yet. The shape is what the daemon's traffic
// looks like from reading it: most frames are streaming agent events (a token delta, a status
// change -- hundreds of bytes once sealed and base64'd), a quarter are larger tool outputs, and a
// few are bulk -- a file read or a diff, which cadre-fs chunks at 1 MiB but which is usually far
// smaller.
var DefaultSizes = []SizeWeight{{Bytes: 512, Weight: 70}, {Bytes: 4096, Weight: 25}, {Bytes: 65536, Weight: 5}}

// ParseSizes reads a mix spelled `bytes:weight,bytes:weight`, e.g. `512:70,4096:25,65536:5`. A bare
// `bytes` is weight 1.
func ParseSizes(spec string) ([]SizeWeight, error) {
	var sizes []SizeWeight
	for _, part := range strings.Split(spec, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		bytesPart, weightPart, hasWeight := strings.Cut(part, ":")
		size, err := strconv.Atoi(bytesPart)
		if err != nil || size < 1 {
			return nil, fmt.Errorf("frame size %q is not a positive byte count", bytesPart)
		}
		weight := 1
		if hasWeight {
			weight, err = strconv.Atoi(weightPart)
			if err != nil || weight < 1 {
				return nil, fmt.Errorf("frame weight %q is not a positive integer", weightPart)
			}
		}
		sizes = append(sizes, SizeWeight{Bytes: size, Weight: weight})
	}
	if len(sizes) == 0 {
		return nil, errors.New("no frame sizes given")
	}
	return sizes, nil
}

// FormatSizes is ParseSizes' inverse, for reports.
func FormatSizes(sizes []SizeWeight) string {
	parts := make([]string, 0, len(sizes))
	for _, s := range sizes {
		parts = append(parts, fmt.Sprintf("%d:%d", s.Bytes, s.Weight))
	}
	return strings.Join(parts, ",")
}

// Scenario is one load shape.
type Scenario struct {
	// Machines is how many machine uplinks connect.
	Machines int `json:"machines"`
	// SessionsPerMachine is how many sessions each machine streams into.
	SessionsPerMachine int `json:"sessionsPerMachine"`
	// ViewersPerSession is how many distinct users join each session room. Each is its own
	// connection and its own user (a share on the machine), which is the multi-human case the
	// fan-out exists for.
	ViewersPerSession int `json:"viewersPerSession"`
	// Outsiders are users connected to the relay who join nothing. They must receive no frame.
	Outsiders int `json:"outsiders"`
	// FrameRate is machine->session frames per second, per session.
	FrameRate float64 `json:"frameRatePerSession"`
	// Sizes is the machine->session ciphertext-size mix.
	Sizes []SizeWeight `json:"-"`
	// UpstreamRate is viewer->machine frames per second, per viewer (typing, approvals). Zero
	// disables the upstream direction.
	UpstreamRate float64 `json:"upstreamRatePerViewer"`
	// UpstreamBytes is the ciphertext size of an upstream frame.
	UpstreamBytes int `json:"upstreamBytes"`
	// Warmup is sent but not measured: it lets the relay's queues, the Go scheduler and the TCP
	// windows reach a steady state before anything is counted.
	Warmup time.Duration `json:"warmupNs"`
	// Duration is the measured window.
	Duration time.Duration `json:"durationNs"`
	// Drain is how long receivers keep counting after the senders stop, so frames in flight at the
	// end of the window are delivered rather than reported as lost.
	Drain time.Duration `json:"drainNs"`
	// DialConcurrency bounds how many handshakes are in flight at once. macOS's default listen
	// backlog is 128, so an unbounded storm measures SYN drops rather than the relay.
	DialConcurrency int `json:"dialConcurrency"`
	// Seed makes the size draws and send phases reproducible.
	Seed int64 `json:"seed"`
	// MachineOffset shifts every id this scenario spells -- machines, their sessions and viewers,
	// outsiders -- by that many machines, so that several harness processes can drive disjoint
	// halves of one relay (prepared with the union). A single process is one Go runtime, one GC
	// and one netpoller, and at the top of the range the question is whether *that* is the limit.
	MachineOffset int `json:"machineOffset,omitempty"`
}

// SizesLabel is the size mix as text, for the JSON report.
func (s Scenario) SizesLabel() string { return FormatSizes(s.Sizes) }

// Sessions is the total session count.
func (s Scenario) Sessions() int { return s.Machines * s.SessionsPerMachine }

// Viewers is the total viewer-connection count.
func (s Scenario) Viewers() int { return s.Sessions() * s.ViewersPerSession }

// Connections is every socket the run opens.
func (s Scenario) Connections() int { return s.Machines + s.Viewers() + s.Outsiders }

// Validate refuses a scenario that cannot be run as written.
func (s Scenario) Validate() error {
	var problems []string
	if s.Machines < 1 {
		problems = append(problems, "machines must be at least 1")
	}
	if s.SessionsPerMachine < 1 {
		problems = append(problems, "sessions per machine must be at least 1")
	}
	if s.ViewersPerSession < 0 || s.Outsiders < 0 {
		problems = append(problems, "viewers and outsiders cannot be negative")
	}
	if s.FrameRate <= 0 {
		problems = append(problems, "frame rate must be positive")
	}
	if s.UpstreamRate < 0 {
		problems = append(problems, "upstream rate cannot be negative")
	}
	if len(s.Sizes) == 0 {
		problems = append(problems, "the frame-size mix is empty")
	}
	for _, size := range s.Sizes {
		// The envelope around the ciphertext is a few hundred bytes; a ciphertext at the ceiling
		// would be refused by the relay with 1009, which is a protocol limit and not a load result.
		if size.Bytes > relay.MaxMessageBytes-1024 {
			problems = append(problems, fmt.Sprintf("frame size %d leaves no room under the relay's %d-byte ceiling", size.Bytes, relay.MaxMessageBytes))
		}
	}
	if s.UpstreamRate > 0 && s.UpstreamBytes < 1 {
		problems = append(problems, "upstream bytes must be positive when upstream rate is")
	}
	if s.Duration <= 0 {
		problems = append(problems, "duration must be positive")
	}
	if s.Warmup < 0 || s.Drain < 0 {
		problems = append(problems, "warmup and drain cannot be negative")
	}
	if s.MachineOffset < 0 {
		problems = append(problems, "machine offset cannot be negative")
	}
	if s.DialConcurrency < 1 {
		problems = append(problems, "dial concurrency must be at least 1")
	}
	if len(problems) > 0 {
		return errors.New("loadgen: " + strings.Join(problems, "; "))
	}
	return nil
}

// The id spellings. Prefixed so a fixture document is recognisably the harness's, and fixed-width
// so they sort in index order in a relay log.
func machineID(m int) string                { return fmt.Sprintf("lg-m%05d", m) }
func ownerID(m int) string                  { return fmt.Sprintf("lg-owner%05d", m) }
func sessionID(m, s int) string             { return fmt.Sprintf("lg-s%05d-%03d", m, s) }
func viewerID(m, s, v int) string           { return fmt.Sprintf("lg-v%05d-%03d-%04d", m, s, v) }
func outsiderID(o int) string               { return fmt.Sprintf("lg-out%05d", o) }
func sessionIndex(s Scenario, m, j int) int { return m*s.SessionsPerMachine + j }

// The spellings with the scenario's offset applied. Indices inside a run stay local (0-based); only
// the ids the relay sees are shifted.
func (s Scenario) machineName(m int) string      { return machineID(m + s.MachineOffset) }
func (s Scenario) ownerName(m int) string        { return ownerID(m + s.MachineOffset) }
func (s Scenario) sessionName(m, j int) string   { return sessionID(m+s.MachineOffset, j) }
func (s Scenario) viewerName(m, j, v int) string { return viewerID(m+s.MachineOffset, j, v) }
func (s Scenario) outsiderName(o int) string     { return outsiderID(o + s.MachineOffset) }

// Fixture is the authorization document a relay under this scenario needs: each machine owned by a
// user who never connects, shared, with one `observer` share per viewer. Outsiders exist as users
// and are granted nothing.
//
// Sharing rather than ownership, because that is the lattice path the fan-out rooms were
// decomposed for (`share:<machineID>`) and the one a multi-human deployment exercises.
func (s Scenario) Fixture() relay.Fixture {
	fixture := relay.Fixture{}
	for m := 0; m < s.Machines; m++ {
		fixture.Machines = append(fixture.Machines, relay.FixtureMachine{
			ID: s.machineName(m), OwnerUserID: s.ownerName(m), Name: s.machineName(m), Shared: true,
		})
		fixture.Users = append(fixture.Users, relay.FixtureUser{ID: s.ownerName(m), DisplayName: s.ownerName(m)})
		for j := 0; j < s.SessionsPerMachine; j++ {
			fixture.Sessions = append(fixture.Sessions, relay.FixtureSession{
				ID: s.sessionName(m, j), MachineID: s.machineName(m), State: "running", Status: "working",
			})
			for v := 0; v < s.ViewersPerSession; v++ {
				id := s.viewerName(m, j, v)
				fixture.Users = append(fixture.Users, relay.FixtureUser{ID: id, DisplayName: id})
				fixture.Shares = append(fixture.Shares, relay.FixtureShare{
					MachineID: s.machineName(m), UserID: id, Role: relay.ShareObserver,
				})
			}
		}
	}
	for o := 0; o < s.Outsiders; o++ {
		fixture.Users = append(fixture.Users, relay.FixtureUser{ID: s.outsiderName(o), DisplayName: s.outsiderName(o)})
	}
	return fixture
}
