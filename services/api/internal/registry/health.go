package registry

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/relay"
)

// `GET /health`, with internal/relay/health.go's posture rather than a fresh opinion. That file
// argues the design at length and every argument transfers, so what follows states only what is
// different here.
//
// # Liveness, not readiness
//
// 200 whenever the process can still serve HTTP; the dependencies' state goes in the body. Answering
// 503 while Postgres or the object store is unreachable hands a supervisor the authority to kill a service for
// a fault a restart cannot fix.
//
// # Two keys, and neither may be `disabled` on a real deployment
//
// `postgres` and `objectstore`. The relay's `redis: disabled` is a true statement about a supported
// single-node deployment; there is no supported registry deployment without a database or without a
// bucket, so `disabled` here means a probe was never wired -- a programming error -- and it
// degrades, the treatment `orgbus` gets on the relay and for the same reason.
//
// The vocabulary is *literally* the relay's (relay.DependencyStatus and its three constants) rather
// than a parallel set of the same three words, so a monitor written against one service reads the
// other and the two cannot drift into meaning different things by `down`.
//
// # The body is an allowlist of fixed tokens
//
// Unauthenticated -- a container healthcheck cannot hold a token -- so no versions, no hostnames,
// no latencies and **no error text**. A driver error quotes the connection string it failed to
// dial, and an object store's error document routinely echoes the presigned URL it refused, which
// carries `X-Amz-Credential`. The safest way not to depend on either redaction layer is to put no
// error in the body at all.

// HealthReport is the body. `status` is `ok` when both dependencies answered.
type HealthReport struct {
	Status string       `json:"status"`
	Checks HealthChecks `json:"checks"`
}

// HealthChecks is what was probed. Both keys are always present: unlike the relay's optional
// watchers, neither of these is a subsystem that ships dormant.
type HealthChecks struct {
	Postgres    relay.DependencyStatus `json:"postgres"`
	ObjectStore relay.DependencyStatus `json:"objectstore"`
}

// HealthConfig is what the reporter probes.
type HealthConfig struct {
	// Postgres is the cheapest round trip that proves the connection works -- db.DB.Ping. Nil is a
	// wiring bug rather than a deployment shape; see the file header.
	Postgres func(ctx context.Context) error
	// ObjectStore proves the bucket is reachable with these credentials. ObjectStoreProbe builds
	// the one this service uses.
	ObjectStore func(ctx context.Context) error
	// Now is the clock, injectable so the cache rule can be tested without sleeping.
	Now func() time.Time

	// ProbeTimeout bounds the database probe. Zero takes relay.DefaultProbeTimeout -- one second,
	// which is far above a healthy `SELECT 1` and far below any sane healthcheck timeout.
	ProbeTimeout time.Duration
	// ObjectStoreTimeout bounds the object store probe, and is deliberately its **own** budget
	// rather than the one above.
	//
	// The relay's single ProbeTimeout bounds a `SELECT 1` on a pooled local connection and a Redis
	// PING; one second is generous for both. This probe is an HTTPS round trip to an object store
	// that may be an AWS region away, over a connection that may need a TLS handshake first. Judged
	// against a database's budget it would report `down` for an object store that is merely
	// remote -- and because the reply is still 200, the only visible effect is a health body that
	// flaps `degraded` for a service that is working. Zero takes DefaultObjectStoreTimeout.
	ObjectStoreTimeout time.Duration
	CacheTTL           time.Duration
}

// DefaultObjectStoreTimeout bounds one object store probe.
//
// Three seconds: comfortably above a TLS handshake plus a LIST against a remote bucket, and still
// well inside a container healthcheck's timeout -- the two probes run in sequence, so this plus
// ProbeTimeout is the worst case for one uncached answer, and four seconds is a report that arrives
// rather than a healthcheck that times out and reads as a dead process.
const DefaultObjectStoreTimeout = 3 * time.Second

// unmeasured is what a caller gets when it abandons the very first probe: a report inside the
// allowlist that claims nothing.
//
// `disabled` rather than `down`, because nothing has been measured and `down` would be an
// assertion about a dependency this process has not yet asked. It degrades for the reason every
// `disabled` here degrades -- neither dependency is optional, so "not known to be up" must not read
// as healthy.
var unmeasured = HealthReport{
	Status: "degraded",
	Checks: HealthChecks{
		Postgres:    relay.DependencyDisabled,
		ObjectStore: relay.DependencyDisabled,
	},
}

// HealthReporter produces the body, behind a short TTL and a single-flight guard so concurrent
// requests share one round trip rather than each opening their own.
type HealthReporter struct {
	config HealthConfig

	mu       sync.Mutex
	cachedAt time.Time
	cached   HealthReport
	// inFlight is non-nil while a probe is running; a second caller waits on it rather than
	// starting another.
	inFlight chan struct{}
}

func NewHealthReporter(config HealthConfig) *HealthReporter {
	if config.Now == nil {
		config.Now = time.Now
	}
	if config.ProbeTimeout <= 0 {
		config.ProbeTimeout = relay.DefaultProbeTimeout
	}
	if config.ObjectStoreTimeout <= 0 {
		config.ObjectStoreTimeout = DefaultObjectStoreTimeout
	}
	if config.CacheTTL <= 0 {
		config.CacheTTL = relay.DefaultHealthCacheTTL
	}
	return &HealthReporter{config: config}
}

// Report is the current health, from cache when it is fresh enough.
//
// The loop, the single-flight channel and the "record on completion, not on entry" rule are
// relay.HealthReporter.Report's, which carries the argument for each.
func (h *HealthReporter) Report(ctx context.Context) HealthReport {
	for {
		h.mu.Lock()
		if !h.cachedAt.IsZero() && h.config.Now().Sub(h.cachedAt) < h.config.CacheTTL {
			report := h.cached
			h.mu.Unlock()
			return report
		}
		if h.inFlight != nil {
			waiting := h.inFlight
			h.mu.Unlock()
			select {
			case <-waiting:
				// Loop, and take the freshly cached answer.
			case <-ctx.Done():
				// The caller gave up. Do not start a second probe on the way out.
				h.mu.Lock()
				report, measured := h.cached, !h.cachedAt.IsZero()
				h.mu.Unlock()
				if !measured {
					// Nothing has ever been probed, so `h.cached` is the zero HealthReport -- an
					// empty `status` and two empty check strings, none of them in the allowlist
					// this route promises. Reachable only for a caller that hung up during the
					// very first probe, so the body goes nowhere; returned as a defined value
					// anyway, because "outside the vocabulary" is the one thing this body may
					// never be. Found by an independent review.
					return unmeasured
				}
				return report
			}
			continue
		}
		done := make(chan struct{})
		h.inFlight = done
		h.mu.Unlock()

		report := h.check(ctx)

		h.mu.Lock()
		// Recorded on completion, not on entry: a probe that took the full timeout should buy a
		// full TTL of quiet afterwards rather than be immediately re-run.
		h.cached = report
		h.cachedAt = h.config.Now()
		h.inFlight = nil
		h.mu.Unlock()
		close(done)
		return report
	}
}

func (h *HealthReporter) check(ctx context.Context) HealthReport {
	checks := HealthChecks{
		Postgres:    h.probe(ctx, h.config.Postgres, h.config.ProbeTimeout),
		ObjectStore: h.probe(ctx, h.config.ObjectStore, h.config.ObjectStoreTimeout),
	}
	report := HealthReport{Status: "ok", Checks: checks}
	if checks.Postgres != relay.DependencyUp || checks.ObjectStore != relay.DependencyUp {
		report.Status = "degraded"
	}
	return report
}

// probe runs one dependency check under the probe timeout. A nil check is `disabled`, which
// degrades -- see the file header.
func (h *HealthReporter) probe(ctx context.Context, check func(ctx context.Context) error, budget time.Duration) relay.DependencyStatus {
	if check == nil {
		return relay.DependencyDisabled
	}
	// context.WithoutCancel so a caller that hangs up mid-probe does not make the *cached* answer
	// depend on one client's patience: the result is shared by every subsequent request for a TTL,
	// and a probe cancelled by an impatient monitor would publish `down` for a healthy database.
	probeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), budget)
	defer cancel()
	if err := check(probeCtx); err != nil {
		// Deliberately swallowed. The reason is a diagnostic for the operator's own logs and never
		// for this body -- see the file header.
		return relay.DependencyDown
	}
	return relay.DependencyUp
}

// ServeHTTP answers `GET /health`. 405 for a method other than GET or HEAD, which is the one thing
// that is not a health verdict.
func (h *HealthReporter) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	body, err := json.Marshal(h.Report(r.Context()))
	if err != nil {
		// Unreachable: the report is three strings from a closed vocabulary. A 200 with an empty
		// body would be a lie, so this is the one path that is not 200.
		http.Error(w, "", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	// No caching by anything in front of this: a proxy holding a health answer is a monitor reading
	// a state the process may have left.
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
}

// HealthPath is where the reporter is mounted. The relay's spelling, so one healthcheck stanza
// serves every service in the deployment.
const HealthPath = relay.HealthPath

// ExemptPaths are the paths no rate-limit bucket applies to.
//
// Only `/health`, and for the reason relay.ExemptPaths gives for its own entry: a container
// healthcheck polls on a fixed interval from a fixed address, and a limiter that refused it would
// report the service dead for being alive. The route's own cache is what bounds the cost instead --
// see the TTL on NewHealthReporter.
//
// §4.3's ten routes are deliberately **not** here. They are rate-limited, publish especially.
var ExemptPaths = []string{HealthPath}

// GooseTableName is the version table `migrations/registry` is recorded in.
//
// Distinct from db.GooseTableName, which is `cadre-api`'s, and the distinctness is not optional:
// db.MigrateFS's doc explains that two sets sharing one table would each read the other's applied
// versions as their own, so the second to run would skip its own migrations and report success.
// The two tables also live in different schemas here, which is a second reason they cannot collide
// and not a reason to reuse the name -- a deployment that ever pointed both services at one schema
// would then have the failure that has no symptom.
const GooseTableName = "goose_db_version_registry"

// healthProbePrefix is the key prefix the object store probe lists under.
//
// Chosen so **no object this service writes can match it**: every key is
// `plugins/<id>/<version>/…` (§4.1), and a plugin id cannot begin with a dot. The answer is
// therefore an empty page whatever the registry holds, so the probe costs one round trip rather
// than a page of a thousand keys -- which matters because `/health` is unauthenticated and this
// prefix is what keeps an anonymous caller from turning a request into a bucket listing.
const healthProbePrefix = ".cadre-registry-health-probe/"

// ObjectStoreProbe builds `/health`'s object store check: one signed LIST against the bucket.
//
// # Why a LIST and not a presign
//
// The plan offered "a HeadBucket-equivalent or a presign round-trip". Minting a presigned URL is
// pure arithmetic -- no socket is opened -- so it would report `up` for an object store that is
// switched off, a bucket that does not exist and credentials that were revoked this morning. This
// is the cheapest call on relay.S3ArchiveStorage that actually goes to the wire, and going to the
// wire is the whole content of the check: it proves the endpoint resolves and answers, that these
// credentials are accepted, that the bucket exists, and that the SigV4 signature *this binary*
// produces verifies at *this* object store.
//
// # Why not HeadBucket
//
// It would be the more obvious probe and it is not reachable: the S3 signer's presignPath is
// unexported and its two exported entry points address a key (PresignGet/PresignPut) or the bucket
// as a listing (ListObjects). Adding a bucket-level HEAD would mean widening the relay's signer for
// a health check, where ListObjects under an impossible prefix is already exactly one round trip
// with an empty answer. Stated rather than left as an apparent oversight.
func ObjectStoreProbe(store relay.ArchiveObjectLister) func(ctx context.Context) error {
	return func(ctx context.Context) error {
		_, err := store.ListObjects(ctx, healthProbePrefix, "")
		return err
	}
}
