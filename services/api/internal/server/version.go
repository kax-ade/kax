package server

import (
	"strconv"
	"strings"
)

// `GET /version`: the one question a client with nothing but a URL can ask.
//
// # Why this is not /health
//
// /health is deliberately excluded from both public Caddy matchers (deploy/caddy/Caddyfile)
// and deliberately carries no version string (health.go: "no versions, no hostnames"). Both
// of those are right and neither is being reversed here. They are right *for an ops probe*:
// the audience is a monitor on a private network, the question is "restart this process?",
// and a version would be reconnaissance handed to a caller with no reason to want it.
//
// This endpoint has a different audience asking a different question. A user typing a relay
// address into the sign-in dialog needs to know three things before they are asked for a
// password, and each has a different remedy:
//
//   - nothing answered            -> check the address, or the network
//   - something answered, not us  -> this is not a CADRE relay
//   - us, but too new             -> update this application
//
// Without a marker, the second and third are indistinguishable from the first, and the
// dialog can only say "something went wrong". `/.well-known/jwks.json` is public and would
// settle "is this CADRE", but it cannot answer the compatibility question at all.
//
// # What it deliberately does not say
//
// The same discipline health.go holds, for the same reason: no hostnames, no build
// metadata, no dependency status, no commit. A product marker and two version strings is
// the whole contract, and server_test.go fails on any field beyond those three -- so
// widening it is a deliberate edit rather than something that drifts in with a struct field.
//
// It is exempt from the rate limiter (see ExemptPaths). A first-run probe that answers 429
// is indistinguishable from an unreachable relay, and the remedy a user would infer from
// that -- retype the address -- is the wrong one. The endpoint reads no database and holds
// no cache, so a flood of it costs bandwidth rather than work.

const (
	// ProductName is the marker. It is the answer to "is the thing at this URL a CADRE
	// relay", and it is a constant rather than anything derived so that it cannot become
	// accidentally deployment-specific.
	ProductName = "cadre"

	// APIVersion is this service's own version, and MinClientVersion is the oldest client
	// build it will serve. Both are bumped by hand.
	//
	// Deriving them from build metadata was the alternative and is rejected on the same
	// ground as everything else this endpoint does not say: a commit hash or a build stamp
	// is more than a compatibility contract needs, and once it is in the response somebody
	// will depend on it. A hand-bumped constant also makes raising the client floor a
	// visible edit with a reason attached, which is the property that matters -- it is a
	// promise to every installed copy of the desktop app, not a build detail.
	//
	// MinClientVersion history:
	//   - 0.2.16 (2026-09-25): the first build whose local daemon requires its loopback token and
	//     checks Origin (#746). The desktop app checks this floor only at sign-in, so it refuses
	//     new sign-ins from older builds; signed-in clients are moved by the update feed, not by
	//     this. A relay serves it only after being rebuilt and redeployed -- see
	//     docs/releasing.md, "Relay compatibility".
	//   - 0.2.17 (2026-09-25): the first build whose daemon enforces the machine share role on
	//     commands arriving over the relay and scopes shared file roots (#867, #877).
	//   - 0.2.18 (2026-09-26): the first build that sends device-key proof (#871, #903), so a
	//     relay may set CADRE_API_REQUIRE_KEY_PROOF=true without failing older builds' sign-in
	//     rather than telling them to update.
	//   - 0.3.0 (2026-12-08): the first build that signs key-binding proofs over the
	//     `cadre-key-binding:v1:` transcript and challenges the local daemon before sending its
	//     loopback token (#995 §1, §2). Ends the bare-nonce binding compatibility window
	//     (LegacyKeyProofRefused is now true).
	APIVersion       = "0.1.0"
	MinClientVersion = "0.3.0"

	// KeyBindingProofSince is the first client build that signs key-binding proofs over the
	// `cadre-key-binding:v1:` transcript (#995 §2). While MinClientVersion is below it, the
	// binding routes also accept the bare-nonce form older builds send; raising the floor to it
	// ends that window (LegacyKeyProofRefused). See docs/releasing.md, "Pending floor raises".
	KeyBindingProofSince = "0.3.0"
)

// LegacyKeyProofRefused reports whether the floor has passed KeyBindingProofSince, so the
// binding routes refuse a bare-nonce proof. cadre-api sets AccountRoutes.RefuseLegacyKeyProof
// from it.
func LegacyKeyProofRefused() bool { return versionAtLeast(MinClientVersion, KeyBindingProofSince) }

// versionAtLeast compares two MAJOR.MINOR.PATCH strings numerically. A part that does not parse
// reads as zero, which keeps the window open rather than closing it by accident.
func versionAtLeast(a, b string) bool {
	pa, pb := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < 3; i++ {
		var x, y int
		if i < len(pa) {
			x, _ = strconv.Atoi(pa[i])
		}
		if i < len(pb) {
			y, _ = strconv.Atoi(pb[i])
		}
		if x != y {
			return x > y
		}
	}
	return true
}

// VersionReport is the response body. The field names are the client's contract; see
// packages/client/src/relay/version.ts.
type VersionReport struct {
	Product          string `json:"product"`
	APIVersion       string `json:"apiVersion"`
	MinClientVersion string `json:"minClientVersion"`
}

func versionReport() VersionReport {
	return VersionReport{
		Product:          ProductName,
		APIVersion:       APIVersion,
		MinClientVersion: MinClientVersion,
	}
}
