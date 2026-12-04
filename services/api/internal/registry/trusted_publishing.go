package registry

// Trusted publishing: a GitHub Actions workflow publishes under a publisher namespace with the
// short-lived OIDC token GitHub mints for that run, and no registry credential is stored anywhere.
//
// # Why this exists
//
// The official plugins are built and published by CI in DASHUIBOJI/gear-cadre-plugins. The only
// other way to publish is a person's CADRE account, and `cadre plugin publish` signs in with that
// account's whole key pair -- the same secret key that decrypts the person's end-to-end-encrypted
// data. Storing it as a repository secret would hand every workflow in the repository that key.
// Trusted publishing is the scheme PyPI and npm use for the same problem: the registry is told
// which repository, ref and (optionally) workflow file may publish under a namespace, and it
// verifies GitHub's signature on a token that says so.
//
// # What such a token may do
//
// Publish, and nothing else. It is admitted on `PUT /plugins/{id}/versions/{version}` only; every
// other write route stands behind `auth.RequireUserFrom`, whose verifier pins EdDSA and cadre-api's
// issuer, so a GitHub token there is an ordinary 401. Yanking and unpublishing stay with the
// publisher's owner and administrators, who are people.
//
// # What is verified, and against what
//
//   - The signature: RS256 only. The header's `alg` is compared to that one algorithm and never
//     selects a verifier, so `none`, HS256-with-the-public-key and every other confusion is a
//     refusal rather than a code path. The key is found by `kid` in GitHub's published JWKS and must
//     be an RSA key of at least 2048 bits.
//   - `iss`, exactly GitHubOIDCIssuer; `aud`, containing this registry's configured audience; `exp`
//     required and in the future; `nbf`, when present, not in the future. A minute of skew either
//     way, because GitHub's clock and this host's are not the same clock.
//   - `repository` and `ref`, against CADRE_REGISTRY_TRUSTED_PUBLISHERS. The ref is compared
//     exactly, so `refs/heads/main-evil` is not `refs/heads/main`, and a pull request's run -- whose
//     ref is `refs/pull/N/merge` -- never matches a branch mapping. The repository is compared
//     without regard to case, because GitHub does: two repositories whose names differ only in case
//     cannot exist, and the claim carries whatever casing the repository has today.
//   - The workflow file, when the mapping names one: `workflow_ref` -- the workflow the run was
//     started from -- must be exactly `<owner>/<repo>/<path>@<ref>`, and so must `job_workflow_ref`
//     when the token carries it. `job_workflow_ref` alone is not enough: for a job that calls a
//     reusable workflow it names the *called* file, so any other workflow on the same ref could call
//     a pinned file that declares `workflow_call` and pass. Requiring the initiating workflow too
//     narrows the grant to "this file, run directly", which is what stops a second workflow added to
//     the repository from publishing.
//   - `event_name`: a run triggered by `pull_request` or `pull_request_target` is refused whatever
//     its ref. `pull_request_target` runs on the base branch -- its `ref` *is* `refs/heads/main` --
//     so an exact ref match alone would admit it, and that event exists to run on behalf of a pull
//     request from somebody else.
//
// The key set is fetched lazily, on the first token that needs it, rather than at boot: a registry
// that could not start because GitHub was unreachable would take down every anonymous read for a
// feature only CI uses. The fetch is otherwise held to internal/auth.RemoteKeySet's rules -- a
// bounded body, a timeout, no redirects, and at most one fetch per cooldown however many unknown
// `kid`s arrive -- and for the same reason: the path is reachable before authentication.

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	// EnvTrustedPublishers maps publisher namespaces to the GitHub workflows allowed to publish
	// under them. Unset means trusted publishing is off and the publish route admits only people.
	EnvTrustedPublishers = "CADRE_REGISTRY_TRUSTED_PUBLISHERS"
	// EnvOIDCAudience is the `aud` a trusted-publishing token must carry.
	EnvOIDCAudience = "CADRE_REGISTRY_OIDC_AUDIENCE"

	// DefaultOIDCAudience is what `cadre plugin publish --github-oidc` requests by default. A
	// deployment that wants tokens minted for it alone sets a value of its own (its URL, say) on
	// both sides.
	DefaultOIDCAudience = "cadre-registry"

	// GitHubOIDCIssuer is the `iss` of every GitHub Actions OIDC token, and the origin its key set
	// is published under.
	GitHubOIDCIssuer = "https://token.actions.githubusercontent.com"

	oidcSigningAlgorithm = "RS256"
	oidcClockSkew        = time.Minute
	minRSABits           = 2048

	defaultOIDCJWKSTimeout  = 3 * time.Second
	defaultOIDCJWKSCooldown = 30 * time.Second
	defaultOIDCJWKSCacheTTL = 300 * time.Second
	maxOIDCJWKSBytes        = 64 << 10
	maxOIDCTokenBytes       = 16 << 10
)

// TrustedPublisher is one CADRE_REGISTRY_TRUSTED_PUBLISHERS entry.
type TrustedPublisher struct {
	// Publisher is the registry namespace -- the half of a plugin id before the dot.
	Publisher string
	// Repository is `owner/repo`.
	Repository string
	// Ref is the full git ref the run must be on, e.g. `refs/heads/main`.
	Ref string
	// Workflow is the workflow file's path in the repository, e.g. `.github/workflows/plugins.yml`.
	// Empty admits any workflow on Ref.
	Workflow string
}

func (t TrustedPublisher) String() string {
	subject := t.Repository
	if t.Workflow != "" {
		subject += "/" + t.Workflow
	}
	return t.Publisher + "=" + subject + "@" + t.Ref
}

var (
	// githubName is one owner or repository name: GitHub's own alphabet, and not `.` or `..`.
	githubName = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,100}$`)
	// workflowPath is a path under `.github/workflows/`, which is the only place GitHub reads a
	// workflow from. No `..` segment and no `@`, the separator the claim puts after the path.
	workflowPath = regexp.MustCompile(`^\.github/workflows/[A-Za-z0-9_./-]+\.ya?ml$`)
)

// ParseTrustedPublishers reads CADRE_REGISTRY_TRUSTED_PUBLISHERS: entries separated by commas or
// whitespace, each one of
//
//	<publisher>=<owner>/<repo>@<ref>
//	<publisher>=<owner>/<repo>/<workflow path>@<ref>
//
// The second spelling is the claim GitHub puts in `job_workflow_ref`, which is why it is used
// rather than a separate field: an operator can copy it from a run's token without translating it.
// No wildcards: a ref pattern is exactly the kind of grant that turns out wider than it was meant.
func ParseTrustedPublishers(raw string) ([]TrustedPublisher, error) {
	var out []TrustedPublisher
	for _, entry := range strings.FieldsFunc(raw, func(r rune) bool { return r == ',' || r == ' ' || r == '\n' || r == '\t' }) {
		publisher, subject, found := strings.Cut(entry, "=")
		if !found || !validPublisherName(publisher) {
			return nil, fmt.Errorf("%q: the part before '=' must be a publisher name", entry)
		}
		path, ref, found := strings.Cut(subject, "@")
		if !found || !strings.HasPrefix(ref, "refs/") || strings.ContainsAny(ref, "*?@ ") {
			return nil, fmt.Errorf("%q: the subject must end in @<full git ref>, e.g. @refs/heads/main", entry)
		}
		segments := strings.SplitN(path, "/", 3)
		if len(segments) < 2 || !githubName.MatchString(segments[0]) || !githubName.MatchString(segments[1]) ||
			segments[0] == "." || segments[0] == ".." || segments[1] == "." || segments[1] == ".." {
			return nil, fmt.Errorf("%q: the subject must name <owner>/<repo>", entry)
		}
		trusted := TrustedPublisher{Publisher: publisher, Repository: segments[0] + "/" + segments[1], Ref: ref}
		if len(segments) == 3 {
			if !workflowPath.MatchString(segments[2]) || strings.Contains(segments[2], "..") {
				return nil, fmt.Errorf("%q: a workflow must be a .yml or .yaml file under .github/workflows/", entry)
			}
			trusted.Workflow = segments[2]
		}
		out = append(out, trusted)
	}
	return out, nil
}

// TrustedIdentity is what a verified token says about the run that holds it.
type TrustedIdentity struct {
	Repository string
	Ref        string
	// WorkflowRef is `workflow_ref`, the workflow the run started from; JobWorkflowRef is
	// `job_workflow_ref`, which differs from it only for a job calling a reusable workflow.
	WorkflowRef    string
	JobWorkflowRef string
}

// Actor is what a trusted publish records as `published_by`. Never a cadre-api user id, and the
// prefix makes that impossible to mistake for one.
func (id TrustedIdentity) Actor() string { return workflowActorPrefix + id.Repository + "@" + id.Ref }

const workflowActorPrefix = "github:"

// TrustedPublishingConfig is what NewTrustedPublishing needs.
type TrustedPublishingConfig struct {
	Publishers []TrustedPublisher
	// Audience is the `aud` a token must carry. Empty takes DefaultOIDCAudience.
	Audience string
	// Issuer and JWKSURL are seams for tests. Empty takes GitHub's.
	Issuer  string
	JWKSURL string
	// Client, Timeout, CacheTTL, Cooldown and Now are the key set's knobs; see
	// auth.RemoteKeySetOptions for what each bounds. Zero values take the deployed numbers.
	Client   *http.Client
	Timeout  time.Duration
	CacheTTL time.Duration
	Cooldown time.Duration
	Now      func() time.Time
	// OnRefreshError hears a failed key-set fetch, which is otherwise indistinguishable from an
	// unknown `kid`. Nil discards.
	OnRefreshError func(error)
}

// TrustedPublishing verifies GitHub Actions OIDC tokens and answers which namespaces they may
// publish under. Safe for concurrent use.
type TrustedPublishing struct {
	publishers []TrustedPublisher
	audience   string
	issuer     string
	keys       *rsaKeySet
	now        func() time.Time
}

// NewTrustedPublishing returns nil for an empty mapping: trusted publishing is off.
func NewTrustedPublishing(config TrustedPublishingConfig) *TrustedPublishing {
	if len(config.Publishers) == 0 {
		return nil
	}
	now := config.Now
	if now == nil {
		now = time.Now
	}
	issuer := orDefaultString(config.Issuer, GitHubOIDCIssuer)
	timeout := orDefaultDuration(config.Timeout, defaultOIDCJWKSTimeout)
	client := config.Client
	if client == nil {
		client = &http.Client{Timeout: timeout}
	}
	// Redirects refused, on a copy: the key set is a trust anchor, read only from the origin
	// configured. auth.NewRemoteKeySet explains the attack this closes.
	guarded := *client
	guarded.CheckRedirect = func(*http.Request, []*http.Request) error {
		return errors.New("the GitHub OIDC key set endpoint redirected")
	}
	return &TrustedPublishing{
		publishers: append([]TrustedPublisher(nil), config.Publishers...),
		audience:   orDefaultString(config.Audience, DefaultOIDCAudience),
		issuer:     issuer,
		now:        now,
		keys: &rsaKeySet{
			url:      orDefaultString(config.JWKSURL, issuer+"/.well-known/jwks"),
			client:   &guarded,
			timeout:  timeout,
			ttl:      orDefaultDuration(config.CacheTTL, defaultOIDCJWKSCacheTTL),
			cooldown: orDefaultDuration(config.Cooldown, defaultOIDCJWKSCooldown),
			now:      now,
			onError:  config.OnRefreshError,
		},
	}
}

// Audience is the `aud` this registry requires.
func (t *TrustedPublishing) Audience() string { return t.audience }

// Publishers is the mapping, for the boot log line.
func (t *TrustedPublishing) Publishers() []TrustedPublisher {
	return append([]TrustedPublisher(nil), t.publishers...)
}

// Claims reports whether a bearer token is one this type should verify rather than cadre-api's
// verifier: its header names RS256. Read without verifying, which is safe because both paths then
// verify in full -- this chooses the verifier, it never admits anything. cadre-api signs EdDSA, so
// no token of its own is diverted here.
func (t *TrustedPublishing) Claims(token string) bool {
	// Bounded before anything is decoded: this runs on every publish request, before any
	// signature has been checked.
	if len(token) > maxOIDCTokenBytes {
		return false
	}
	head, _, found := strings.Cut(token, ".")
	if !found {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(head)
	if err != nil {
		return false
	}
	header, err := strictObject(raw)
	if err != nil {
		return false
	}
	alg, _ := stringField(header, "alg")
	return alg == oidcSigningAlgorithm
}

// Verify checks a token's signature and registered claims, and returns the run it describes. It
// does not decide whether that run may publish anything; Authorizes does, per namespace.
func (t *TrustedPublishing) Verify(token string) (TrustedIdentity, error) {
	if len(token) > maxOIDCTokenBytes {
		return TrustedIdentity{}, errors.New("token too large")
	}
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return TrustedIdentity{}, errors.New("not a compact JWS")
	}
	headerRaw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return TrustedIdentity{}, errors.New("header is not base64url")
	}
	header, err := strictObject(headerRaw)
	if err != nil {
		return TrustedIdentity{}, fmt.Errorf("header: %w", err)
	}
	if alg, _ := stringField(header, "alg"); alg != oidcSigningAlgorithm {
		return TrustedIdentity{}, fmt.Errorf("alg %q is not %s", alg, oidcSigningAlgorithm)
	}
	if _, present := header["crit"]; present {
		// RFC 7515 §4.1.11: an extension this verifier does not understand must be refused.
		return TrustedIdentity{}, errors.New("crit header is not supported")
	}
	kid, ok := stringField(header, "kid")
	if !ok || kid == "" {
		return TrustedIdentity{}, errors.New("no kid")
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return TrustedIdentity{}, errors.New("signature is not base64url")
	}
	key, ok := t.keys.lookup(kid)
	if !ok {
		return TrustedIdentity{}, fmt.Errorf("no GitHub key with kid %q", kid)
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(key, crypto.SHA256, digest[:], signature); err != nil {
		return TrustedIdentity{}, errors.New("bad signature")
	}

	payloadRaw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return TrustedIdentity{}, errors.New("payload is not base64url")
	}
	claims, err := strictObject(payloadRaw)
	if err != nil {
		return TrustedIdentity{}, fmt.Errorf("payload: %w", err)
	}
	if iss, _ := stringField(claims, "iss"); iss != t.issuer {
		return TrustedIdentity{}, fmt.Errorf("iss %q is not %s", iss, t.issuer)
	}
	if !audienceContains(claims["aud"], t.audience) {
		return TrustedIdentity{}, fmt.Errorf("aud does not include %q", t.audience)
	}
	now := t.now()
	exp, ok := numericDate(claims["exp"])
	if !ok {
		return TrustedIdentity{}, errors.New("no exp")
	}
	if !now.Before(exp.Add(oidcClockSkew)) {
		return TrustedIdentity{}, errors.New("expired")
	}
	if raw, present := claims["nbf"]; present {
		nbf, ok := numericDate(raw)
		if !ok || now.Add(oidcClockSkew).Before(nbf) {
			return TrustedIdentity{}, errors.New("not yet valid")
		}
	}
	repository, _ := stringField(claims, "repository")
	ref, _ := stringField(claims, "ref")
	if repository == "" || ref == "" {
		return TrustedIdentity{}, errors.New("no repository or ref claim")
	}
	switch event, _ := stringField(claims, "event_name"); event {
	case "pull_request", "pull_request_target":
		return TrustedIdentity{}, fmt.Errorf("a %s run may not publish", event)
	}
	workflowRef, _ := stringField(claims, "workflow_ref")
	jobWorkflowRef, _ := stringField(claims, "job_workflow_ref")
	return TrustedIdentity{Repository: repository, Ref: ref, WorkflowRef: workflowRef,
		JobWorkflowRef: jobWorkflowRef}, nil
}

// Authorizes reports whether a verified run may publish under publisher: some mapping for that
// publisher names its repository and ref, and its workflow file when the mapping pins one.
func (t *TrustedPublishing) Authorizes(id TrustedIdentity, publisher string) bool {
	for _, trusted := range t.publishers {
		if trusted.Publisher != publisher || trusted.Ref != id.Ref || !strings.EqualFold(trusted.Repository, id.Repository) {
			continue
		}
		if trusted.Workflow == "" {
			return true
		}
		// The workflow the run started from must be the pinned file, and so must the job's own
		// workflow when the token names one (see the file header on reusable workflows).
		if trusted.namesWorkflow(id.WorkflowRef) && (id.JobWorkflowRef == "" || trusted.namesWorkflow(id.JobWorkflowRef)) {
			return true
		}
	}
	return false
}

// namesWorkflow reports whether a `workflow_ref`-shaped claim, `<owner>/<repo>/<path>@<ref>`, is
// this mapping's pinned file: the repository half case-insensitively, as GitHub compares it, and
// the rest -- path and ref -- exactly.
func (t TrustedPublisher) namesWorkflow(claim string) bool {
	prefix := len(t.Repository)
	return len(claim) > prefix && strings.EqualFold(claim[:prefix], t.Repository) &&
		claim[prefix:] == "/"+t.Workflow+"@"+t.Ref
}

// ---------------------------------------------------------------------------------------------
// Claims helpers
// ---------------------------------------------------------------------------------------------

// strictObject decodes one JSON object and refuses a duplicate member. encoding/json keeps the
// last of two equal keys; a verifier that did the same would read a different `alg` or `ref` than
// a verifier in another language reading the first -- the header-smuggling internal/auth's
// verifier refuses for the same reason.
func strictObject(raw []byte) (map[string]json.RawMessage, error) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	open, err := decoder.Token()
	if err != nil || open != json.Delim('{') {
		return nil, errors.New("not a JSON object")
	}
	out := map[string]json.RawMessage{}
	for decoder.More() {
		key, err := decoder.Token()
		if err != nil {
			return nil, errors.New("not a JSON object")
		}
		name, ok := key.(string)
		if !ok {
			return nil, errors.New("not a JSON object")
		}
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return nil, errors.New("not a JSON object")
		}
		if _, dup := out[name]; dup {
			return nil, fmt.Errorf("duplicate member %q", name)
		}
		out[name] = value
	}
	if _, err := decoder.Token(); err != nil {
		return nil, errors.New("not a JSON object")
	}
	if decoder.More() {
		return nil, errors.New("trailing data after the object")
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, errors.New("trailing data after the object")
	}
	return out, nil
}

func stringField(object map[string]json.RawMessage, name string) (string, bool) {
	raw, ok := object[name]
	if !ok {
		return "", false
	}
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		return "", false
	}
	return value, true
}

func audienceContains(raw json.RawMessage, want string) bool {
	if raw == nil {
		return false
	}
	var one string
	if json.Unmarshal(raw, &one) == nil {
		return one == want
	}
	var many []string
	if json.Unmarshal(raw, &many) != nil {
		return false
	}
	for _, aud := range many {
		if aud == want {
			return true
		}
	}
	return false
}

// numericDate reads a JWT NumericDate: a JSON number of seconds. Fractions are truncated.
func numericDate(raw json.RawMessage) (time.Time, bool) {
	// A JSON number and nothing else: decoding into json.Number would also accept the *string*
	// "9999999999", which RFC 7519 does not.
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || (trimmed[0] != '-' && (trimmed[0] < '0' || trimmed[0] > '9')) {
		return time.Time{}, false
	}
	var seconds json.Number
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if decoder.Decode(&seconds) != nil {
		return time.Time{}, false
	}
	value, err := seconds.Float64()
	if err != nil || value < 0 || value > 1e11 {
		return time.Time{}, false
	}
	return time.Unix(int64(value), 0), true
}

// ---------------------------------------------------------------------------------------------
// GitHub's key set
// ---------------------------------------------------------------------------------------------

// rsaKeySet is auth.RemoteKeySet's discipline for an RSA JWKS, minus the synchronous first fetch.
type rsaKeySet struct {
	url      string
	client   *http.Client
	timeout  time.Duration
	ttl      time.Duration
	cooldown time.Duration
	now      func() time.Time
	onError  func(error)

	stateMu   sync.RWMutex
	current   map[string]*rsa.PublicKey
	fetchedAt time.Time

	fetchMu     sync.Mutex
	lastAttempt time.Time
}

func (r *rsaKeySet) lookup(kid string) (*rsa.PublicKey, bool) {
	if key, ok := r.cached(kid); ok && !r.stale() {
		return key, true
	}
	r.refresh()
	return r.cached(kid)
}

func (r *rsaKeySet) cached(kid string) (*rsa.PublicKey, bool) {
	r.stateMu.RLock()
	defer r.stateMu.RUnlock()
	key, ok := r.current[kid]
	return key, ok
}

func (r *rsaKeySet) stale() bool {
	r.stateMu.RLock()
	defer r.stateMu.RUnlock()
	return r.current == nil || r.now().Sub(r.fetchedAt) >= r.ttl
}

// refresh fetches at most once per cooldown -- which also makes it single-flight -- and keeps the
// previous set when the fetch fails.
func (r *rsaKeySet) refresh() {
	r.fetchMu.Lock()
	defer r.fetchMu.Unlock()
	now := r.now()
	if !r.lastAttempt.IsZero() && now.Sub(r.lastAttempt) < r.cooldown {
		return
	}
	r.lastAttempt = now
	keys, err := r.fetch()
	if err != nil {
		if r.onError != nil {
			r.onError(err)
		}
		return
	}
	r.stateMu.Lock()
	r.current = keys
	r.fetchedAt = r.now()
	r.stateMu.Unlock()
}

func (r *rsaKeySet) fetch() (map[string]*rsa.PublicKey, error) {
	ctx, cancel := context.WithTimeout(context.Background(), r.timeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, r.url, nil)
	if err != nil {
		return nil, errors.New("registry: the GitHub OIDC key set URL is unusable")
	}
	request.Header.Set("accept", "application/json")
	response, err := r.client.Do(request)
	if err != nil {
		return nil, errors.New("registry: the GitHub OIDC key set could not be fetched")
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("registry: the GitHub OIDC key set endpoint answered %d", response.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxOIDCJWKSBytes+1))
	if err != nil {
		return nil, errors.New("registry: the GitHub OIDC key set body could not be read")
	}
	if len(body) > maxOIDCJWKSBytes {
		return nil, fmt.Errorf("registry: the GitHub OIDC key set is larger than %d bytes", maxOIDCJWKSBytes)
	}
	return parseRSAKeySet(body)
}

// parseRSAKeySet keeps every usable signing key and skips the rest: a key GitHub adds in a type
// this verifier does not read must not make the whole set unreadable.
func parseRSAKeySet(body []byte) (map[string]*rsa.PublicKey, error) {
	var document struct {
		Keys []struct {
			Kty string `json:"kty"`
			Kid string `json:"kid"`
			Use string `json:"use"`
			Alg string `json:"alg"`
			N   string `json:"n"`
			E   string `json:"e"`
		} `json:"keys"`
	}
	if err := json.Unmarshal(body, &document); err != nil {
		return nil, errors.New("registry: the GitHub OIDC key set is not a JWKS document")
	}
	keys := map[string]*rsa.PublicKey{}
	for _, jwk := range document.Keys {
		if jwk.Kty != "RSA" || jwk.Kid == "" || (jwk.Use != "" && jwk.Use != "sig") ||
			(jwk.Alg != "" && jwk.Alg != oidcSigningAlgorithm) {
			continue
		}
		n, errN := base64.RawURLEncoding.DecodeString(jwk.N)
		e, errE := base64.RawURLEncoding.DecodeString(jwk.E)
		if errN != nil || errE != nil || len(e) == 0 || len(e) > 4 {
			continue
		}
		modulus := new(big.Int).SetBytes(n)
		exponent := int(new(big.Int).SetBytes(e).Int64())
		if modulus.BitLen() < minRSABits || exponent < 3 || exponent%2 == 0 {
			continue
		}
		keys[jwk.Kid] = &rsa.PublicKey{N: modulus, E: exponent}
	}
	if len(keys) == 0 {
		return nil, errors.New("registry: the GitHub OIDC key set holds no usable RSA signing key")
	}
	return keys, nil
}

func orDefaultString(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

func orDefaultDuration(value, fallback time.Duration) time.Duration {
	if value <= 0 {
		return fallback
	}
	return value
}
