package registry

import (
	"bytes"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
)

// ---------------------------------------------------------------------------------------------
// A stand-in for GitHub's OIDC issuer: one RSA key, a JWKS endpoint, and a minter.
// ---------------------------------------------------------------------------------------------

var (
	oidcKeyOnce sync.Once
	oidcKey     *rsa.PrivateKey
	oidcOther   *rsa.PrivateKey
)

func oidcKeys(t *testing.T) (*rsa.PrivateKey, *rsa.PrivateKey) {
	t.Helper()
	oidcKeyOnce.Do(func() {
		var err error
		if oidcKey, err = rsa.GenerateKey(rand.Reader, 2048); err != nil {
			panic(err)
		}
		if oidcOther, err = rsa.GenerateKey(rand.Reader, 2048); err != nil {
			panic(err)
		}
	})
	return oidcKey, oidcOther
}

const (
	testKid      = "test-kid"
	testIssuer   = "https://token.actions.githubusercontent.com"
	testAudience = "cadre-registry"
	testRepo     = "DASHUIBOJI/gear-cadre-plugins"
	testWorkflow = ".github/workflows/plugins.yml"
)

type fakeIssuer struct {
	server *httptest.Server
	hits   atomic.Int32
	now    time.Time
}

func newFakeIssuer(t *testing.T) *fakeIssuer {
	t.Helper()
	key, _ := oidcKeys(t)
	issuer := &fakeIssuer{now: time.Date(2026, 9, 27, 12, 0, 0, 0, time.UTC)}
	jwks, _ := json.Marshal(map[string]any{"keys": []map[string]string{{
		"kty": "RSA", "kid": testKid, "use": "sig", "alg": "RS256",
		"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()),
		"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes()),
	}}})
	issuer.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		issuer.hits.Add(1)
		_, _ = w.Write(jwks)
	}))
	t.Cleanup(issuer.server.Close)
	return issuer
}

// claims is a valid run of the plugins workflow on main, as GitHub would mint it.
func (i *fakeIssuer) claims() map[string]any {
	return map[string]any{
		"iss":              testIssuer,
		"aud":              testAudience,
		"exp":              i.now.Add(5 * time.Minute).Unix(),
		"nbf":              i.now.Add(-time.Minute).Unix(),
		"iat":              i.now.Add(-time.Minute).Unix(),
		"repository":       testRepo,
		"ref":              "refs/heads/main",
		"workflow_ref":     testRepo + "/" + testWorkflow + "@refs/heads/main",
		"job_workflow_ref": testRepo + "/" + testWorkflow + "@refs/heads/main",
		"event_name":       "push",
	}
}

// mint signs claims under header (alg/kid default to RS256/testKid) with key.
func mint(t *testing.T, key *rsa.PrivateKey, header map[string]any, claims map[string]any) string {
	t.Helper()
	h := map[string]any{"alg": "RS256", "kid": testKid, "typ": "JWT"}
	for k, v := range header {
		if v == nil {
			delete(h, k)
		} else {
			h[k] = v
		}
	}
	headerRaw, _ := json.Marshal(h)
	claimsRaw, _ := json.Marshal(claims)
	return signRaw(t, key, headerRaw, claimsRaw)
}

func signRaw(t *testing.T, key *rsa.PrivateKey, headerRaw, claimsRaw []byte) string {
	t.Helper()
	input := base64.RawURLEncoding.EncodeToString(headerRaw) + "." + base64.RawURLEncoding.EncodeToString(claimsRaw)
	digest := sha256.Sum256([]byte(input))
	signature, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
	if err != nil {
		t.Fatalf("signing: %v", err)
	}
	return input + "." + base64.RawURLEncoding.EncodeToString(signature)
}

func (i *fakeIssuer) trusted(t *testing.T, mapping string) *TrustedPublishing {
	t.Helper()
	publishers, err := ParseTrustedPublishers(mapping)
	if err != nil {
		t.Fatalf("ParseTrustedPublishers(%q): %v", mapping, err)
	}
	return NewTrustedPublishing(TrustedPublishingConfig{
		Publishers: publishers,
		Audience:   testAudience,
		JWKSURL:    i.server.URL,
		Now:        func() time.Time { return i.now },
	})
}

// ---------------------------------------------------------------------------------------------
// The mapping's grammar
// ---------------------------------------------------------------------------------------------

func TestParseTrustedPublishersReadsBothSpellings(t *testing.T) {
	got, err := ParseTrustedPublishers(
		"cadre=DASHUIBOJI/gear-cadre-plugins@refs/heads/main,\n acme=Acme/plugins/.github/workflows/release.yaml@refs/tags/v1")
	if err != nil {
		t.Fatal(err)
	}
	want := []TrustedPublisher{
		{Publisher: "cadre", Repository: "DASHUIBOJI/gear-cadre-plugins", Ref: "refs/heads/main"},
		{Publisher: "acme", Repository: "Acme/plugins", Ref: "refs/tags/v1", Workflow: ".github/workflows/release.yaml"},
	}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	if none, err := ParseTrustedPublishers("  "); err != nil || len(none) != 0 {
		t.Fatalf("an empty mapping is %v, %v; want off", none, err)
	}
}

func TestParseTrustedPublishersRefusesAWideOrMalformedGrant(t *testing.T) {
	for _, entry := range []string{
		"cadre",                                         // no subject
		"Cadre=o/r@refs/heads/main",                     // not a publisher name
		"cadre=o/r",                                     // no ref
		"cadre=o/r@main",                                // not a full ref
		"cadre=o/r@refs/heads/*",                        // a wildcard
		"cadre=o@refs/heads/main",                       // no repo
		"cadre=../r@refs/heads/main",                    // a traversal segment
		"cadre=o/r/scripts/x.yml@refs/heads/main",       // a workflow outside .github/workflows
		"cadre=o/r/.github/workflows/x@refs/heads/main", // not a yaml file
		"cadre=o/r/.github/workflows/../x.yml@refs/heads/main",
	} {
		if got, err := ParseTrustedPublishers(entry); err == nil {
			t.Errorf("%q was accepted as %v", entry, got)
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------------------------

func TestTrustedPublishingVerifiesAGitHubToken(t *testing.T) {
	issuer := newFakeIssuer(t)
	trusted := issuer.trusted(t, "cadre="+testRepo+"@refs/heads/main")
	key, _ := oidcKeys(t)

	id, err := trusted.Verify(mint(t, key, nil, issuer.claims()))
	if err != nil {
		t.Fatalf("a valid token was refused: %v", err)
	}
	if id.Actor() != "github:"+testRepo+"@refs/heads/main" || !trusted.Authorizes(id, "cadre") {
		t.Fatalf("identity %+v (actor %q) is not authorized for cadre", id, id.Actor())
	}
	if trusted.Authorizes(id, "acme") {
		t.Error("an unmapped publisher was authorized")
	}
}

func TestTrustedPublishingRefusesEveryBadToken(t *testing.T) {
	issuer := newFakeIssuer(t)
	trusted := issuer.trusted(t, "cadre="+testRepo+"@refs/heads/main")
	key, other := oidcKeys(t)
	with := func(name string, value any) map[string]any {
		c := issuer.claims()
		if value == nil {
			delete(c, name)
		} else {
			c[name] = value
		}
		return c
	}
	cases := map[string]string{
		"signed by another key": mint(t, other, nil, issuer.claims()),
		"alg none":              mint(t, key, map[string]any{"alg": "none"}, issuer.claims()),
		"alg HS256":             mint(t, key, map[string]any{"alg": "HS256"}, issuer.claims()),
		"no kid":                mint(t, key, map[string]any{"kid": nil}, issuer.claims()),
		"an unknown kid":        mint(t, key, map[string]any{"kid": "rotated-away"}, issuer.claims()),
		"a crit header":         mint(t, key, map[string]any{"crit": []string{"b64"}}, issuer.claims()),
		"another issuer":        mint(t, key, nil, with("iss", "https://evil.example")),
		"another audience":      mint(t, key, nil, with("aud", "https://github.com/AlayaGear")),
		"no audience":           mint(t, key, nil, with("aud", nil)),
		"expired":               mint(t, key, nil, with("exp", issuer.now.Add(-2*time.Minute).Unix())),
		"no exp":                mint(t, key, nil, with("exp", nil)),
		"not yet valid":         mint(t, key, nil, with("nbf", issuer.now.Add(10*time.Minute).Unix())),
		"exp as a string":       mint(t, key, nil, with("exp", "9999999999")),
		"no repository":         mint(t, key, nil, with("repository", nil)),
		// pull_request_target runs on the base branch, so its ref is main: the event decides.
		"a pull_request_target run": mint(t, key, nil, with("event_name", "pull_request_target")),
		"a pull_request run":        mint(t, key, nil, with("event_name", "pull_request")),
		"a token over the size cap": mint(t, key, nil, with("padding", strings.Repeat("x", maxOIDCTokenBytes))),
		"two compact segments only": "a.b",
		// Header smuggling: encoding/json would keep the second `alg`.
		"a duplicate alg": signRaw(t, key, []byte(`{"alg":"none","alg":"RS256","kid":"test-kid"}`),
			mustJSON(t, issuer.claims())),
		// Claim smuggling: the second `ref` would read as main.
		"a duplicate ref": signRaw(t, key, []byte(`{"alg":"RS256","kid":"test-kid"}`),
			[]byte(strings.Replace(string(mustJSON(t, issuer.claims())), `"ref":"refs/heads/main"`,
				`"ref":"refs/heads/feature","ref":"refs/heads/main"`, 1))),
	}
	for name, token := range cases {
		t.Run(name, func(t *testing.T) {
			if id, err := trusted.Verify(token); err == nil {
				t.Fatalf("verified as %+v", id)
			}
		})
	}
	// A tampered payload under a valid signature.
	valid := mint(t, key, nil, issuer.claims())
	parts := strings.Split(valid, ".")
	forged := with("ref", "refs/heads/main")
	forged["repository"] = "Mallory/plugins"
	parts[1] = base64.RawURLEncoding.EncodeToString(mustJSON(t, forged))
	if id, err := trusted.Verify(strings.Join(parts, ".")); err == nil {
		t.Fatalf("a payload swapped under a valid signature verified as %+v", id)
	}
}

func TestTrustedPublishingMatchesRefsExactlyAndPinsTheWorkflow(t *testing.T) {
	issuer := newFakeIssuer(t)
	anyWorkflow := issuer.trusted(t, "cadre="+testRepo+"@refs/heads/main")
	pinned := issuer.trusted(t, "cadre="+testRepo+"/"+testWorkflow+"@refs/heads/main")
	// A run started directly from `workflow`: GitHub sets both claims to the same value.
	direct := func(repo, ref, workflow string) TrustedIdentity {
		claim := repo + "/" + workflow
		return TrustedIdentity{Repository: repo, Ref: ref, WorkflowRef: claim, JobWorkflowRef: claim}
	}
	main := "refs/heads/main"
	pinnedClaim := testRepo + "/" + testWorkflow + "@" + main

	for name, c := range map[string]struct {
		id              TrustedIdentity
		anyOK, pinnedOK bool
	}{
		"the plugins workflow on main":   {direct(testRepo, main, testWorkflow+"@"+main), true, true},
		"the repository in other case":   {direct("dashuiboji/Gear-Cadre-Plugins", main, testWorkflow+"@"+main), true, true},
		"a branch that starts with main": {direct(testRepo, "refs/heads/main-evil", testWorkflow+"@refs/heads/main-evil"), false, false},
		"a pull request's merge ref":     {direct(testRepo, "refs/pull/7/merge", testWorkflow+"@refs/pull/7/merge"), false, false},
		"another repository":             {direct("Mallory/gear-cadre-plugins", main, testWorkflow+"@"+main), false, false},
		"a repository sharing a prefix":  {direct(testRepo+"-fork", main, testWorkflow+"@"+main), false, false},
		"another workflow on main":       {direct(testRepo, main, ".github/workflows/other.yml@"+main), true, false},
		"the workflow from another ref":  {direct(testRepo, main, testWorkflow+"@refs/heads/feature"), true, false},
		"a workflow path in other case":  {direct(testRepo, main, ".github/workflows/PLUGINS.yml@"+main), true, false},
		"no workflow claim at all":       {TrustedIdentity{Repository: testRepo, Ref: main}, true, false},
		// Another workflow on main calling the pinned file as a reusable workflow: the job's claim
		// names the pinned file, the run's does not. Only the initiating workflow decides.
		"another workflow calling the pinned one": {TrustedIdentity{Repository: testRepo, Ref: main,
			WorkflowRef: testRepo + "/.github/workflows/other.yml@" + main, JobWorkflowRef: pinnedClaim}, true, false},
		// The pinned file calling a reusable workflow elsewhere: the run is right, the job is not.
		"the pinned workflow calling another": {TrustedIdentity{Repository: testRepo, Ref: main,
			WorkflowRef: pinnedClaim, JobWorkflowRef: "Mallory/actions/.github/workflows/x.yml@" + main}, true, false},
		"a run with no job workflow claim": {TrustedIdentity{Repository: testRepo, Ref: main, WorkflowRef: pinnedClaim}, true, true},
	} {
		t.Run(name, func(t *testing.T) {
			if got := anyWorkflow.Authorizes(c.id, "cadre"); got != c.anyOK {
				t.Errorf("repo@ref mapping: Authorizes = %v, want %v", got, c.anyOK)
			}
			if got := pinned.Authorizes(c.id, "cadre"); got != c.pinnedOK {
				t.Errorf("pinned-workflow mapping: Authorizes = %v, want %v", got, c.pinnedOK)
			}
		})
	}
}

// Unknown `kid`s are reachable before authentication, so a flood of them must cost at most one
// fetch per cooldown -- and a registry must boot without GitHub, fetching on first use.
func TestTrustedPublishingFetchesTheKeySetLazilyAndAtMostOncePerCooldown(t *testing.T) {
	issuer := newFakeIssuer(t)
	trusted := issuer.trusted(t, "cadre="+testRepo+"@refs/heads/main")
	if hits := issuer.hits.Load(); hits != 0 {
		t.Fatalf("construction fetched the key set %d times; it must wait for a token", hits)
	}
	key, _ := oidcKeys(t)
	for i := 0; i < 20; i++ {
		_, _ = trusted.Verify(mint(t, key, map[string]any{"kid": fmt.Sprintf("forged-%d", i)}, issuer.claims()))
	}
	if hits := issuer.hits.Load(); hits != 1 {
		t.Fatalf("twenty unknown kids cost %d fetches, want 1", hits)
	}
	if _, err := trusted.Verify(mint(t, key, nil, issuer.claims())); err != nil {
		t.Fatalf("the real kid, already fetched, was refused: %v", err)
	}
	if hits := issuer.hits.Load(); hits != 1 {
		t.Fatalf("a cached kid refetched: %d fetches", hits)
	}
}

// A failed fetch -- GitHub down, a redirect, an oversized document -- leaves the registry
// refusing tokens, and the next fetch after the cooldown recovers.
func TestTrustedPublishingRecoversFromAFailedFetchAfterTheCooldown(t *testing.T) {
	key, _ := oidcKeys(t)
	good := mustJSON(t, map[string]any{"keys": []map[string]string{{
		"kty": "RSA", "kid": testKid,
		"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()),
		"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes()),
	}}})
	for name, broken := range map[string]http.HandlerFunc{
		"a 503":      func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusServiceUnavailable) },
		"a redirect": func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/elsewhere", http.StatusFound) },
		"an oversize": func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write(bytes.Repeat([]byte(" "), maxOIDCJWKSBytes+1))
		},
	} {
		t.Run(name, func(t *testing.T) {
			var healthy atomic.Bool
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/elsewhere" || healthy.Load() {
					_, _ = w.Write(good)
					return
				}
				broken(w, r)
			}))
			defer server.Close()
			issuer := &fakeIssuer{now: time.Date(2026, 9, 27, 12, 0, 0, 0, time.UTC)}
			publishers, _ := ParseTrustedPublishers("cadre=" + testRepo + "@refs/heads/main")
			var reported atomic.Int32
			trusted := NewTrustedPublishing(TrustedPublishingConfig{
				Publishers: publishers, Audience: testAudience, JWKSURL: server.URL,
				Now:            func() time.Time { return issuer.now },
				OnRefreshError: func(error) { reported.Add(1) },
			})
			token := mint(t, key, nil, issuer.claims())
			if _, err := trusted.Verify(token); err == nil {
				t.Fatal("verified with no usable key set")
			}
			if reported.Load() != 1 {
				t.Errorf("the failed fetch was reported %d times, want 1", reported.Load())
			}
			healthy.Store(true)
			if _, err := trusted.Verify(token); err == nil {
				t.Fatal("refetched inside the cooldown")
			}
			issuer.now = issuer.now.Add(defaultOIDCJWKSCooldown)
			if _, err := trusted.Verify(mint(t, key, nil, issuer.claims())); err != nil {
				t.Fatalf("did not recover after the cooldown: %v", err)
			}
		})
	}
}

func TestParseRSAKeySetSkipsWeakAndForeignKeys(t *testing.T) {
	weak, err := rsa.GenerateKey(rand.Reader, 1024)
	if err != nil {
		t.Fatal(err)
	}
	strong, _ := oidcKeys(t)
	jwk := func(kid string, key *rsa.PrivateKey, extra map[string]string) map[string]string {
		out := map[string]string{"kty": "RSA", "kid": kid,
			"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()),
			"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes())}
		for k, v := range extra {
			out[k] = v
		}
		return out
	}
	body := mustJSON(t, map[string]any{"keys": []any{
		jwk("weak", weak, nil),
		jwk("enc", strong, map[string]string{"use": "enc"}),
		jwk("ps256", strong, map[string]string{"alg": "PS256"}),
		map[string]string{"kty": "EC", "kid": "ec", "crv": "P-256"},
		jwk("good", strong, nil),
	}})
	keys, err := parseRSAKeySet(body)
	if err != nil {
		t.Fatal(err)
	}
	if len(keys) != 1 || keys["good"] == nil {
		t.Fatalf("kept %v, want only the strong signing key", keys)
	}
}

func mustJSON(t *testing.T, value any) []byte {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

// ---------------------------------------------------------------------------------------------
// Through the routes (real Postgres)
// ---------------------------------------------------------------------------------------------

func openRoutesWithTrusted(t *testing.T, name string, trusted *TrustedPublishing) *routesFixture {
	t.Helper()
	routesFixtureSeq++
	store := openStoreWithIdentity(t, fmt.Sprintf("%s_%d", name, routesFixtureSeq))
	objects := newFakeObjectStore()
	f := &routesFixture{
		storeFixture: store,
		objects:      objects,
		publications: NewPublications(store.store, objects),
		now:          time.Date(2026, 9, 9, 12, 0, 0, 0, time.UTC),
	}
	f.server = httptest.NewServer(Routes(RoutesConfig{
		Store:        store.store,
		Publications: f.publications,
		Verifier:     tokenTextVerifier{},
		Trusted:      trusted,
		WriteLimit:   ratelimit.Policy{Max: 200, Window: time.Minute},
		Now:          func() time.Time { return f.now },
	}))
	t.Cleanup(f.server.Close)
	return f
}

func cadreArchive(t *testing.T, id, version string) []byte {
	t.Helper()
	return tarGz(t, packageFiles(t, manifestJSON(t, manifestFor(id, version, "Widgets", "A box", true))))
}

func TestRoutesAMappedWorkflowPublishesAndIsRecordedAsItself(t *testing.T) {
	issuer := newFakeIssuer(t)
	f := openRoutesWithTrusted(t, "registry_trusted_publish",
		issuer.trusted(t, "cadre="+testRepo+"/"+testWorkflow+"@refs/heads/main"))
	f.database.Writer.SetMaxOpenConns(1)
	f.database.Reader.SetMaxOpenConns(1)
	f.claim(t, "cadre", "user_admin")
	key, _ := oidcKeys(t)

	got := f.do(t, http.MethodPut, RoutePrefix+"/plugins/cadre.widgets/versions/1.0.0?platform=any",
		mint(t, key, nil, issuer.claims()), cadreArchive(t, "cadre.widgets", "1.0.0"), "application/gzip")
	if got.status != http.StatusCreated {
		t.Fatalf("a mapped workflow's publish answered %d, want 201: %s", got.status, got.text())
	}
	actor := "github:" + testRepo + "@refs/heads/main"
	if rows := f.count(t, "plugin_version", "published_by = $1", actor); rows != 1 {
		t.Errorf("plugin_version rows published by %q = %d, want 1", actor, rows)
	}
	// A person's publish is untouched by the second door.
	f.claim(t, "acme", "user_acme")
	person := f.do(t, http.MethodPut, RoutePrefix+"/plugins/acme.widgets/versions/1.0.0?platform=any",
		"user:user_acme", cadreArchive(t, "acme.widgets", "1.0.0"), "application/gzip")
	if person.status != http.StatusCreated {
		t.Errorf("a person's publish answered %d beside trusted publishing: %s", person.status, person.text())
	}
}

func TestRoutesErasedPublisherCannotPublishAndRetainsReleases(t *testing.T) {
	issuer := newFakeIssuer(t)
	f := openRoutesWithTrusted(t, "registry_erased_publisher",
		issuer.trusted(t, "cadre="+testRepo+"@refs/heads/main"))
	const owner = "user_owner"
	f.claim(t, "cadre", owner)
	f.seed(t, "cadre.widgets", "1.0.0", "Widgets", "A box", "any", owner, false)
	f.claim(t, "acme", "user_acme")
	f.seed(t, "acme.widgets", "1.0.0", "Widgets", "A box", "any", "user_acme", false)
	key, _ := oidcKeys(t)
	workflow := mint(t, key, nil, issuer.claims())
	workflowRelease := f.do(t, http.MethodPut, RoutePrefix+"/plugins/cadre.widgets/versions/1.1.0",
		workflow, cadreArchive(t, "cadre.widgets", "1.1.0"), "application/gzip")
	if workflowRelease.status != http.StatusCreated {
		t.Fatalf("workflow fixture publish answered %d: %s", workflowRelease.status, workflowRelease.text())
	}
	if _, err := f.database.Writer.ExecContext(f.ctx, `DELETE FROM public."User" WHERE "id" = $1`, owner); err != nil {
		t.Fatal(err)
	}
	if scrubbed, err := f.store.ScrubErasedAccounts(f.ctx, 10); err != nil || scrubbed != 2 {
		t.Fatalf("scrubbed %d rows, want the owner and human release: %v", scrubbed, err)
	}
	publisher, err := f.store.FindPublisher(f.ctx, "cadre")
	if err != nil || publisher.OwnerUserID != erasedAccount {
		t.Fatalf("publisher = %+v, want reserved namespace: %v", publisher, err)
	}
	humanVersion, err := f.store.FindVersion(f.ctx, "cadre.widgets", "1.0.0")
	if err != nil || humanVersion.PublishedBy != erasedAccount {
		t.Fatalf("human release actor = %q, want redacted: %v", humanVersion.PublishedBy, err)
	}
	workflowVersion, err := f.store.FindVersion(f.ctx, "cadre.widgets", "1.1.0")
	if err != nil || workflowVersion.PublishedBy != "github:"+testRepo+"@refs/heads/main" {
		t.Fatalf("workflow release actor = %q: %v", workflowVersion.PublishedBy, err)
	}
	activeVersion, err := f.store.FindVersion(f.ctx, "acme.widgets", "1.0.0")
	if err != nil || activeVersion.PublishedBy != "user_acme" {
		t.Fatalf("active account release actor = %q: %v", activeVersion.PublishedBy, err)
	}

	for _, candidate := range []struct{ name, token, version string }{
		{"workflow", workflow, "2.0.0"},
		{"person", "user:" + owner, "3.0.0"},
	} {
		t.Run(candidate.name, func(t *testing.T) {
			got := f.do(t, http.MethodPut, RoutePrefix+"/plugins/cadre.widgets/versions/"+candidate.version,
				candidate.token, cadreArchive(t, "cadre.widgets", candidate.version), "application/gzip")
			if got.status != http.StatusNotFound {
				t.Errorf("publish after erasure answered %d, want 404: %s", got.status, got.text())
			}
		})
	}
	if rows := f.count(t, "plugin_version", ""); rows != 3 {
		t.Errorf("got %d releases, want the three originals", rows)
	}
	if got := f.get(t, downloadURL("cadre.widgets", "1.0.0", "any")); got.status != http.StatusFound {
		t.Errorf("exact-version download answered %d, want 302: %s", got.status, got.text())
	}
	if _, err := f.store.ClaimPublisher(f.ctx, "cadre", "user_other"); !errors.Is(err, ErrPublisherTaken) {
		t.Errorf("claiming the erased user's namespace gave %v, want ErrPublisherTaken", err)
	}
	f.seedAdmin(t, "user_admin", true)
	if got := f.do(t, http.MethodDelete, RoutePrefix+"/plugins/cadre.widgets/versions/1.0.0",
		"user:user_admin", nil, ""); got.status != http.StatusOK {
		t.Errorf("admin yank answered %d, want 200: %s", got.status, got.text())
	}
}

type firstRead struct {
	io.Reader
	onRead func()
}

func (r *firstRead) Read(p []byte) (int, error) {
	if r.onRead != nil {
		action := r.onRead
		r.onRead = nil
		action()
	}
	return r.Reader.Read(p)
}

func TestRoutesPublishRechecksOwnerAfterUploadAdmission(t *testing.T) {
	issuer := newFakeIssuer(t)
	f := openRoutesWithTrusted(t, "registry_publisher_erased_during_upload",
		issuer.trusted(t, "cadre="+testRepo+"@refs/heads/main"))
	const owner = "user_owner"
	f.claim(t, "cadre", owner)
	key, _ := oidcKeys(t)
	erased := false
	body := &firstRead{
		Reader: bytes.NewReader(cadreArchive(t, "cadre.widgets", "1.0.0")),
		onRead: func() {
			if _, err := f.database.Writer.ExecContext(f.ctx, `DELETE FROM public."User" WHERE "id" = $1`, owner); err != nil {
				t.Fatal(err)
			}
			erased = true
		},
	}
	request := httptest.NewRequest(http.MethodPut, RoutePrefix+"/plugins/cadre.widgets/versions/1.0.0", body)
	request.Header.Set("Authorization", "Bearer "+mint(t, key, nil, issuer.claims()))
	request.Header.Set("Content-Type", "application/gzip")
	response := httptest.NewRecorder()
	f.server.Config.Handler.ServeHTTP(response, request)
	if !erased || response.Code != http.StatusNotFound {
		t.Fatalf("erased during upload = %v, status = %d, body = %s", erased, response.Code, response.Body)
	}
	if f.count(t, "plugin", "") != 0 || f.count(t, "plugin_version", "") != 0 || len(f.objects.keys()) != 0 {
		t.Error("an upload whose owner was erased left registry rows or objects")
	}
}

func TestRoutesAWorkflowIsRefusedLikeAStrangerOutsideItsGrant(t *testing.T) {
	issuer := newFakeIssuer(t)
	f := openRoutesWithTrusted(t, "registry_trusted_refusals",
		issuer.trusted(t, "cadre="+testRepo+"@refs/heads/main,ghost="+testRepo+"@refs/heads/main"))
	f.claim(t, "cadre", "user_admin")
	f.claim(t, "acme", "user_acme")
	key, _ := oidcKeys(t)
	put := func(id, token string) response {
		return f.do(t, http.MethodPut, RoutePrefix+"/plugins/"+id+"/versions/1.0.0?platform=any", token,
			cadreArchive(t, id, "1.0.0"), "application/gzip")
	}
	notYours := put("acme.widgets", "user:user_mallory")

	otherRepo := issuer.claims()
	otherRepo["repository"] = "Mallory/gear-cadre-plugins"
	otherRef := issuer.claims()
	otherRef["ref"] = "refs/heads/main-evil"
	for name, got := range map[string]response{
		"another repository":                    put("cadre.widgets", mint(t, key, nil, otherRepo)),
		"another ref":                           put("cadre.widgets", mint(t, key, nil, otherRef)),
		"a publisher it is not mapped to":       put("acme.widgets", mint(t, key, nil, issuer.claims())),
		"a mapped publisher nobody has claimed": put("ghost.widgets", mint(t, key, nil, issuer.claims())),
	} {
		t.Run(name, func(t *testing.T) {
			if got.status != notYours.status || !bytes.Equal(got.body, notYours.body) {
				t.Fatalf("answered %d %s; a stranger's refusal is %d %s", got.status, got.text(),
					notYours.status, notYours.text())
			}
		})
	}
	if rows := f.count(t, "plugin_version", ""); rows != 0 {
		t.Errorf("refused publishes left %d plugin_version rows", rows)
	}
}

func TestRoutesAnUnverifiableWorkflowTokenGetsTheUserGates401(t *testing.T) {
	issuer := newFakeIssuer(t)
	f := openRoutesWithTrusted(t, "registry_trusted_401", issuer.trusted(t, "cadre="+testRepo+"@refs/heads/main"))
	f.claim(t, "cadre", "user_admin")
	_, other := oidcKeys(t)
	path := RoutePrefix + "/plugins/cadre.widgets/versions/1.0.0?platform=any"
	archive := cadreArchive(t, "cadre.widgets", "1.0.0")

	userGate := f.do(t, http.MethodPut, path, "user:", archive, "application/gzip") // a token the user gate rejects
	forged := f.do(t, http.MethodPut, path, mint(t, other, nil, issuer.claims()), archive, "application/gzip")
	if forged.status != http.StatusUnauthorized || userGate.status != http.StatusUnauthorized {
		t.Fatalf("statuses %d (forged) and %d (user gate), want 401 both", forged.status, userGate.status)
	}
	if !bytes.Equal(forged.body, userGate.body) || forged.headers.Get("Content-Type") != userGate.headers.Get("Content-Type") {
		t.Fatalf("the two 401s differ:\n  forged workflow token: %s\n  user gate:             %s",
			forged.text(), userGate.text())
	}
}

// Publish is the whole of what a workflow may do. Yank and unpublish belong to people.
func TestRoutesAWorkflowTokenCannotYankOrUnpublish(t *testing.T) {
	issuer := newFakeIssuer(t)
	f := openRoutesWithTrusted(t, "registry_trusted_withdraw", issuer.trusted(t, "cadre="+testRepo+"@refs/heads/main"))
	f.claim(t, "cadre", "user_admin")
	f.seed(t, "cadre.widgets", "1.0.0", "Widgets", "A box", "any", "user_admin", true)
	key, _ := oidcKeys(t)
	token := mint(t, key, nil, issuer.claims())

	for name, got := range map[string]response{
		"yank":      f.do(t, http.MethodDelete, RoutePrefix+"/plugins/cadre.widgets/versions/1.0.0", token, nil, ""),
		"unpublish": f.do(t, http.MethodDelete, RoutePrefix+"/plugins/cadre.widgets", token, nil, ""),
		"claim":     f.do(t, http.MethodPost, RoutePrefix+"/publishers", token, []byte(`{"name":"evil"}`), "application/json"),
		"mine":      f.do(t, http.MethodGet, RoutePrefix+"/publishers/mine", token, nil, ""),
	} {
		t.Run(name, func(t *testing.T) {
			if got.status != http.StatusUnauthorized {
				t.Fatalf("a workflow token on %s answered %d, want 401: %s", name, got.status, got.text())
			}
		})
	}
	if rows := f.count(t, "plugin_version", "yanked_at IS NULL"); rows != 1 {
		t.Errorf("the seeded version is no longer live (%d live rows)", rows)
	}
}

// With no mapping configured, an RS256 token is just a token cadre-api did not sign.
func TestRoutesWithoutAMappingAWorkflowTokenIsRefused(t *testing.T) {
	issuer := newFakeIssuer(t)
	f := openRoutesWithTrusted(t, "registry_trusted_off", nil)
	f.claim(t, "cadre", "user_admin")
	key, _ := oidcKeys(t)
	got := f.do(t, http.MethodPut, RoutePrefix+"/plugins/cadre.widgets/versions/1.0.0?platform=any",
		mint(t, key, nil, issuer.claims()), cadreArchive(t, "cadre.widgets", "1.0.0"), "application/gzip")
	if got.status != http.StatusUnauthorized {
		t.Fatalf("answered %d, want 401: %s", got.status, got.text())
	}
	if NewTrustedPublishing(TrustedPublishingConfig{}) != nil {
		t.Error("an empty mapping built a verifier; trusted publishing must be off")
	}
}
