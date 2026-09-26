package server

import (
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// The client floor is a promise about which builds may sign in, and raising it is a security
// decision rather than a build detail. 0.2.16 is the first build whose local daemon requires its
// loopback token and checks Origin (#746); 0.2.17 is the first whose daemon enforces the machine
// share role on relay commands (#867); 0.2.18 is the first that sends device-key proof (#871,
// #903). A floor below it lets a relay that requires the proof hand older builds a failed sign-in
// instead of an "update" message, and admits builds a sharee can drive past their role. Lowering
// it again needs a reason that outweighs that, so this pins it rather than letting a revert slip
// through as a one-character diff.
func TestMinClientVersionAdmitsNoBuildWithoutKeyProof(t *testing.T) {
	const floor = "0.2.18"
	// The client lets every build in when the floor is not three bare numbers (compareVersions in
	// packages/client/src/relay/version.ts fails open), so a mistyped floor is a disabled gate.
	if !regexp.MustCompile(`^\d+\.\d+\.\d+$`).MatchString(MinClientVersion) {
		t.Fatalf("MinClientVersion = %q is not MAJOR.MINOR.PATCH; the client would ignore it", MinClientVersion)
	}
	if compareVersions(MinClientVersion, floor) < 0 {
		t.Fatalf("MinClientVersion = %s, below %s, the first build that sends device-key proof", MinClientVersion, floor)
	}
}

// The same three-part numeric compare the client applies (packages/client/src/relay/version.ts),
// so the test reads the floor the way a client does rather than as a string.
func compareVersions(a, b string) int {
	pa, pb := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < 3; i++ {
		x, _ := strconv.Atoi(pa[i])
		y, _ := strconv.Atoi(pb[i])
		if x != y {
			if x < y {
				return -1
			}
			return 1
		}
	}
	return 0
}
