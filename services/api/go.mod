module github.com/AlayaGear/gear-cadre/services/api

// A floor, not a pin, and it is the migration runner's floor rather than this module's - which is
// a price paid on purpose, not an accident to apologise for.
//
// Through spec 2b this was `go 1.21` with no `require` block at all: `crypto/ed25519`,
// `encoding/json`, `encoding/base64` and `net/http` covered EdDSA JWT signing and the two
// routes, so the floor was "every supported Go" and claiming more would have made an older
// toolchain download a new one for no gain. Spec 3 added persistence, and
// `github.com/pressly/goose/v3` declared `go 1.25.7` in its own go.mod - so the floor is
// raised *by the dependency*, not by anything written here. goose v3.28.0 moved its own floor to
// `go 1.26.0` (as did golang.org/x/crypto from v0.56, and the current x/image, sys, text and
// sync), so the line below
// followed it in the dependabot bump of 2026-09-25 (#773); Go 1.25 had left upstream support
// with the 1.27 release by then, and the `toolchain` line was already 1.26.
//
// goose was **ratified** as the migration tool on 2026-08-18 (#155, and the reasoning is in
// spec 2026-08-14-go-services-migration-architecture.md §10.1.3) with this floor named as its
// known cost. So the paragraph above is a record of what the dependency costs, not a defence
// of an unexamined choice: the bill is that building this module needs a Go newer than its own
// code needs, and that the floor moves when goose's does.
//
// The version this module is *built* with is the `toolchain` line below, and it is the single
// declaration of it in the repository. Every `actions/setup-go` in `ci.yml` reads it through
// `go-version-file`; the one that does not, `go-toolchain-drift.yml`, is the job whose subject is a
// newer Go than this line. `deploy/*.Dockerfile` cannot read it -- the official `golang:` images
// set `GOTOOLCHAIN=local`, so a container builds with the image's own Go -- which is why those
// base images repeat the major.minor by hand. `go` and `toolchain` are deliberately not equal: the
// floor answers "what may build this", the toolchain answers "what does", and collapsing them
// would move the floor every time a patch release landed. #736 is what the drift cost: three
// declarations that disagreed, and a test that passed on one of them and failed on another.
//
// The toolchain line has a price of its own. Under the default `GOTOOLCHAIN=auto`, a contributor
// whose Go is at least the 1.26.0 floor but older than the line has the line's Go fetched on their
// first `go` command here, which fails offline or with `GOPROXY=off`. `GOTOOLCHAIN=local` opts
// out and builds with their own Go, since the floor is still satisfied. A Go newer than the line
// is used as-is.
//
// Still no JOSE library, now on both sides of the seam: internal/tokens signs one algorithm
// and internal/auth verifies that same one. The signing argument is on `signRaw`; the
// verifying argument - the harder of the two, since a verifier's inputs are an attacker's -
// is in internal/auth's package doc, together with the conditions that would overturn it. The
// two direct dependencies below are the driver and the migration runner, and internal/db explains
// why
// `database/sql` through pgx's stdlib shim was chosen over `pgxpool` (goose needs a *sql.DB,
// and two pools against one database is worse than one).
//
// The third direct dependency is the Go relay's WebSocket implementation
// (`github.com/coder/websocket`, the maintained continuation of `nhooyr.io/websocket`). Taken
// rather than hand-rolled for the reason internal/auth gives for *not* hand-rolling in the one
// place it does: RFC 6455 framing, masking, fragment reassembly, the close handshake and the
// permessage-deflate negotiation are a protocol, not a parser, and a bug in any of them is
// reachable by an unauthenticated peer. It has **no dependencies of its own** -- the `require`
// block below grew by exactly one line -- and it is the only third-party code on the relay's
// connection path. `gorilla/websocket` is the alternative; this one was chosen for the
// context-aware API (a handshake deadline is a context, not a SetReadDeadline dance) and for
// `SetReadLimit`, which enforces the protocol's 1 MiB ceiling and answers close 1009 itself.
go 1.26.0

// Bump together with the `golang:1.xx-alpine` base in deploy/cadre-api.Dockerfile and
// deploy/cadre-relay.Dockerfile (same major.minor; the image floats the patch).
toolchain go1.26.10

require (
	filippo.io/edwards25519 v1.2.0
	github.com/coder/websocket v1.8.15
	github.com/jackc/pgx/v5 v5.12.0
	github.com/pressly/goose/v3 v3.29.0
	github.com/redis/go-redis/v9 v9.23.0
	github.com/santhosh-tekuri/jsonschema/v6 v6.0.3
	golang.org/x/crypto v0.58.0
	golang.org/x/image v0.47.0
)

require (
	github.com/cespare/xxhash/v2 v2.3.0 // indirect
	github.com/jackc/pgpassfile v1.0.0 // indirect
	github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761 // indirect
	github.com/jackc/puddle/v2 v2.2.3 // indirect
	github.com/mfridman/interpolate v0.0.2 // indirect
	github.com/sethvargo/go-retry v0.5.0 // indirect
	go.uber.org/atomic v1.12.0 // indirect
	go.uber.org/multierr v1.11.0 // indirect
	golang.org/x/sync v0.24.0 // indirect
	golang.org/x/sys v0.49.0 // indirect
	golang.org/x/text v0.43.0 // indirect
)
