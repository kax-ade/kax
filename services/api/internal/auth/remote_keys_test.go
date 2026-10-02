package auth

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// keyFromSeed builds a published key set from a sentence, matching testKey's convention in
// verify_test.go. Two different sentences stand in for two rotation generations.
func keyFromSeed(t *testing.T, sentence string) tokens.JWKS {
	t.Helper()
	seed := sha256.Sum256([]byte(sentence))
	signer, err := tokens.NewSignerFromSeed(seed[:])
	if err != nil {
		t.Fatalf("signer: %v", err)
	}
	return signer.JWKS()
}

func mustMarshal(t *testing.T, jwks tokens.JWKS) []byte {
	t.Helper()
	body, err := json.Marshal(jwks)
	if err != nil {
		t.Fatalf("marshal jwks: %v", err)
	}
	return body
}

// jwksServer serves a body the test can swap, and counts the requests it answered. The swap is
// what a signing-key rotation looks like from the relay's side.
type jwksServer struct {
	server   *httptest.Server
	body     atomic.Pointer[[]byte]
	status   atomic.Int32
	requests atomic.Int32
}

func newJWKSServer(t *testing.T, initial []byte) *jwksServer {
	t.Helper()
	fake := &jwksServer{}
	fake.body.Store(&initial)
	fake.status.Store(http.StatusOK)
	fake.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		fake.requests.Add(1)
		status := int(fake.status.Load())
		w.Header().Set("content-type", "application/json")
		w.WriteHeader(status)
		if status == http.StatusOK {
			_, _ = w.Write(*fake.body.Load())
		}
	}))
	t.Cleanup(fake.server.Close)
	return fake
}

func (f *jwksServer) serve(body []byte) { f.body.Store(&body) }

// testClock is a hand-advanced clock, so the cooldown and TTL rules are tested without a test
// that sleeps for thirty seconds.
type testClock struct{ nanos atomic.Int64 }

func newTestClock() *testClock {
	clock := &testClock{}
	clock.nanos.Store(time.Unix(testNowUnix, 0).UnixNano())
	return clock
}

func (c *testClock) now() time.Time          { return time.Unix(0, c.nanos.Load()).UTC() }
func (c *testClock) advance(d time.Duration) { c.nanos.Add(int64(d)) }

func newRemoteForTest(t *testing.T, url string, clock *testClock) *RemoteKeySet {
	t.Helper()
	remote, err := NewRemoteKeySet(context.Background(), RemoteKeySetOptions{
		URL: url,
		Now: clock.now,
	})
	if err != nil {
		t.Fatalf("NewRemoteKeySet: %v", err)
	}
	return remote
}

// The key set is fetched once at construction, so a relay that cannot reach the endpoint fails
// to start rather than answering 401 to every token until someone reads the logs.
func TestRemoteKeySetFetchesAtConstruction(t *testing.T) {
	t.Parallel()
	jwks := keyFromSeed(t, "remote key set unit seed v1")
	fake := newJWKSServer(t, mustMarshal(t, jwks))

	remote := newRemoteForTest(t, fake.server.URL, newTestClock())

	if _, ok := remote.lookup(jwks.Keys[0].Kid); !ok {
		t.Fatalf("the published kid did not resolve after construction")
	}
	if got := fake.requests.Load(); got != 1 {
		t.Errorf("requests = %d, want exactly 1 at construction", got)
	}
}

// Fail fast, matching internal/db's stated position: a supervisor restarting a container that
// cannot reach its dependency is the right backoff, and it is visible in the restart count.
func TestRemoteKeySetRefusesAnUnreachableEndpointAtBoot(t *testing.T) {
	t.Parallel()
	// **Port 0, because nothing is listening on it and nothing can be.** A bind of port 0 does
	// not listen on port 0: it asks the kernel for a free port and is handed a real one, so no
	// listener ever exists on 0 and a concurrent test cannot acquire it. The obvious
	// way to write "unreachable" is to stand a server up, take its URL and Close it -- and that
	// is what made this test flaky. Close releases the port, and the next bind(:0) in the package
	// can be handed it: on Linux the ephemeral allocator picks a random free port
	// (net.ipv4.ip_local_port_range) rather than the next one along, so "the port just freed" is
	// an ordinary candidate. This package runs eleven t.Parallel() tests and eight of them serve
	// a *valid* key set from keyFromSeed, so a sibling that drew the released port would answer
	// this fetch, NewRemoteKeySet would succeed, and the failure would read as a broken boot path
	// (the `PLAINTEXT-JWKS` risk) that never happened. Seen once in 148 CI runs of main's
	// `go (database-backed)` job, for cf571b76.
	//
	// Reserving a port and releasing it does not fix that -- it narrows the window without
	// closing it, because the port is reusable from the moment it is released, and a later bind
	// can still take it before the dial. Port 0 removes the window rather than narrowing it,
	// while the failure still lands where the product should fail -- the dial, and so `fetch`'s
	// transport branch. `net.Listen("tcp", ":0")` is unusable here for the same reason it is the
	// bug: whatever port it returns is a real, reusable one. CI runs on self-hosted Linux, where
	// the allocator is the random one described above rather than macOS's cursor.
	url := "http://127.0.0.1:0/"

	_, err := NewRemoteKeySet(context.Background(), RemoteKeySetOptions{URL: url, Now: newTestClock().now})
	if err == nil {
		t.Fatalf("NewRemoteKeySet succeeded against an endpoint nothing is listening on, want a refusal")
	}
	// What makes this a test of the *dial* rather than of some later refusal is the endpoint: a
	// port nothing can listen on cannot answer, so the connection is the only thing that can
	// fail. The assertion below corroborates that rather than proving it -- "could not be
	// fetched" covers any non-redirect `client.Do` failure, cancellation included -- but it is
	// what keeps the two halves apart, a dial that failed from a document that was rejected.
	if !strings.Contains(err.Error(), "could not be fetched") {
		t.Errorf("error = %v, want the endpoint refused at the transport", err)
	}
	if strings.Contains(err.Error(), url) || strings.Contains(err.Error(), "127.0.0.1:0") {
		t.Errorf("the error quotes the endpoint (%q), which the transport error must not carry", err)
	}
}

// The capability this whole type exists to restore: rotating CADRE_API_SIGNING_KEY is picked up
// without recreating the relay container. An unknown kid is what a rotation looks like here.
func TestRemoteKeySetPicksUpARotatedKeyWithoutARestart(t *testing.T) {
	t.Parallel()
	first := keyFromSeed(t, "remote key set unit seed v1")
	second := keyFromSeed(t, "remote key set unit seed v2 rotated")
	fake := newJWKSServer(t, mustMarshal(t, first))
	clock := newTestClock()
	remote := newRemoteForTest(t, fake.server.URL, clock)

	fake.serve(mustMarshal(t, second))
	clock.advance(defaultJWKSCooldown + time.Second)

	if _, ok := remote.lookup(second.Keys[0].Kid); !ok {
		t.Fatalf("the rotated kid did not resolve, so a rotation would need a restart")
	}
}

// A forged kid must not cost one outbound request each: that turns any unauthenticated peer
// into a request amplifier against cadre-api, on the socket handshake path.
func TestRemoteKeySetDoesNotFetchOncePerUnknownKid(t *testing.T) {
	t.Parallel()
	jwks := keyFromSeed(t, "remote key set unit seed v1")
	fake := newJWKSServer(t, mustMarshal(t, jwks))
	remote := newRemoteForTest(t, fake.server.URL, newTestClock())

	afterBoot := fake.requests.Load()
	for i := range 20 {
		remote.lookup(fmt.Sprintf("forged-kid-%d", i))
	}

	if extra := fake.requests.Load() - afterBoot; extra > 1 {
		t.Errorf("20 forged kids caused %d fetches, want at most 1 inside the cooldown", extra)
	}
}

// The failure mode the TypeScript resolver had to work around, ported as a regression test: an
// endpoint that answers 200 and then never finishes the body. A deadline on the response alone
// does not cover it, and this sits on the handshake path, so a stall here parks every handshake
// queued behind it.
func TestRemoteKeySetGivesUpOnAStalledBody(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	stalled := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("content-type", "application/json")
		w.WriteHeader(http.StatusOK)
		if flusher, ok := w.(http.Flusher); ok {
			_, _ = w.Write([]byte(`{"keys":[`)) // a valid prefix, never completed
			flusher.Flush()
		}
		<-release
	}))
	// Registration order is load-bearing: t.Cleanup runs LIFO, and Server.Close waits for
	// outstanding handlers -- so the handler has to be released *before* Close runs, which
	// means registering the release last. Getting this backwards hangs the test run rather
	// than failing it, which is the same "seen from the other side" note the TypeScript
	// regression test carried about closeAllConnections.
	t.Cleanup(stalled.Close)
	t.Cleanup(func() { close(release) })

	started := time.Now()
	_, err := NewRemoteKeySet(context.Background(), RemoteKeySetOptions{
		URL:     stalled.URL,
		Timeout: 150 * time.Millisecond,
		Now:     newTestClock().now,
	})
	elapsed := time.Since(started)

	if err == nil {
		t.Fatalf("a stalled body was accepted, want the fetch abandoned")
	}
	if elapsed > 5*time.Second {
		t.Errorf("the fetch took %s, want it bounded by the timeout", elapsed)
	}
}

// An unbounded read of a document written by the peer is an unbounded allocation driven by the
// peer -- the same rule archive_s3.go's DeleteObject applies to error bodies. The TypeScript
// resolver accepted this residual because it could not reach jose's fetch; here it is free.
func TestRemoteKeySetRefusesAnOversizedDocument(t *testing.T) {
	t.Parallel()
	jwks := keyFromSeed(t, "remote key set unit seed v1")
	fake := newJWKSServer(t, mustMarshal(t, jwks))
	remote := newRemoteForTest(t, fake.server.URL, newTestClock())

	// Deliberately **valid** JSON that would parse into a usable key set if it were read to the
	// end: one good key plus a padding member the decoder ignores. An oversized *malformed*
	// body proves nothing -- it is refused by the JSON parser whether or not a ceiling exists,
	// so a test built on one passes with the ceiling deleted. (Measured: it did.)
	padded := fmt.Sprintf(`{"keys":%s,"padding":%q}`,
		mustMarshalKeys(t, jwks), strings.Repeat("x", maxJWKSBytes))
	if len(padded) <= maxJWKSBytes {
		t.Fatalf("the padded document is %d bytes, which does not exceed the ceiling", len(padded))
	}
	fake.serve([]byte(padded))

	_, err := remote.fetch(context.Background())
	if err == nil {
		t.Fatalf("an oversized document was accepted, so the body is read unbounded")
	}
	// The message is asserted, not just the failure: without the explicit ceiling the
	// LimitReader still truncates and the error becomes a JSON parse error, which refuses the
	// document for a reason that would send an operator hunting the wrong defect.
	if !strings.Contains(err.Error(), "larger than") {
		t.Errorf("error = %v, want it to name the size ceiling", err)
	}
}

// The ceiling above refuses a document once it has been read; this is the half that matters when
// the peer is hostile rather than merely wrong. An endpoint that streams forever must be
// abandoned *at* the ceiling, not read to exhaustion and then measured -- the latter allocates
// whatever the peer chooses to send, bounded only by the request timeout.
func TestRemoteKeySetAbandonsAnEndlessBodyAtTheCeiling(t *testing.T) {
	t.Parallel()
	jwks := keyFromSeed(t, "remote key set unit seed v1")
	fake := newJWKSServer(t, mustMarshal(t, jwks))
	remote := newRemoteForTest(t, fake.server.URL, newTestClock())

	endless := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		chunk := []byte(strings.Repeat("x", 4096))
		for {
			// Stops when the client hangs up, so the server closes rather than the test
			// hanging on an outstanding handler.
			if r.Context().Err() != nil {
				return
			}
			if _, err := w.Write(chunk); err != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
	}))
	t.Cleanup(endless.Close)
	remote.url = endless.URL

	started := time.Now()
	_, err := remote.fetch(context.Background())
	elapsed := time.Since(started)

	if err == nil {
		t.Fatalf("an endless body was accepted")
	}
	if !strings.Contains(err.Error(), "larger than") {
		t.Errorf("error = %v, want the ceiling to fire rather than the request timeout", err)
	}
	// Without the LimitReader the read runs until the 3s client timeout instead of stopping at
	// 64 KiB, so the elapsed time is what distinguishes "bounded" from "eventually gave up".
	if elapsed > time.Second {
		t.Errorf("the fetch took %s, want it abandoned at the ceiling", elapsed)
	}
}

func mustMarshalKeys(t *testing.T, jwks tokens.JWKS) string {
	t.Helper()
	keys, err := json.Marshal(jwks.Keys)
	if err != nil {
		t.Fatalf("marshal keys: %v", err)
	}
	return string(keys)
}

// A refresh that fails must not disarm the relay: the keys already held are still the keys
// cadre-api published, and dropping them would turn a blip at the endpoint into a total outage.
func TestRemoteKeySetKeepsServingWhenARefreshFails(t *testing.T) {
	t.Parallel()
	jwks := keyFromSeed(t, "remote key set unit seed v1")
	fake := newJWKSServer(t, mustMarshal(t, jwks))
	clock := newTestClock()
	remote := newRemoteForTest(t, fake.server.URL, clock)

	fake.status.Store(http.StatusInternalServerError)
	clock.advance(defaultJWKSCacheTTL + time.Second)

	if _, ok := remote.lookup(jwks.Keys[0].Kid); !ok {
		t.Fatalf("a 500 from the endpoint dropped a key set that was already valid")
	}
}

// A Verifier reads its keys through the sealed KeySource interface, so a remote set is a drop-in
// for the in-process one and every claim rule in verify.go applies unchanged.
func TestVerifierAcceptsARemoteKeySet(t *testing.T) {
	t.Parallel()
	seed := sha256.Sum256([]byte("cadre-api verifier unit test seed v1"))
	signer, err := tokens.NewSignerFromSeed(seed[:])
	if err != nil {
		t.Fatalf("signer: %v", err)
	}
	fake := newJWKSServer(t, mustMarshal(t, signer.JWKS()))
	remote := newRemoteForTest(t, fake.server.URL, newTestClock())

	verifier, err := NewVerifier(VerifierConfig{
		Keys:            remote,
		Issuer:          testIssuer,
		UserAudience:    testUserAud,
		MachineAudience: testMachAud,
		Now:             testNow,
	})
	if err != nil {
		t.Fatalf("NewVerifier over a remote key set: %v", err)
	}

	key, jwks, _ := testKey(t)
	token := signToken(t, key, validHeader(jwks), map[string]any{
		"iss": testIssuer, "aud": testUserAud, "sub": testSubject,
		"kind": testKindUser, "exp": testExpUnix, "iat": testNowUnix,
	})
	if _, err := verifier.Verify(context.Background(), token); err != nil {
		t.Fatalf("Verify against a remote key set: %v", err)
	}
}

// A redirect can move the key set off the scheme and host the configuration approved, and only
// the configured URL is validated -- so an https endpoint redirecting to plaintext would hand an
// on-path attacker the document that decides which signatures this relay believes.
func TestRemoteKeySetRefusesARedirect(t *testing.T) {
	t.Parallel()
	jwks := keyFromSeed(t, "remote key set unit seed v1")
	real := newJWKSServer(t, mustMarshal(t, jwks))

	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, real.server.URL, http.StatusFound)
	}))
	t.Cleanup(redirector.Close)

	_, err := NewRemoteKeySet(context.Background(), RemoteKeySetOptions{
		URL: redirector.URL, Now: newTestClock().now,
	})
	if err == nil {
		t.Fatalf("a redirected key set endpoint was followed, want it refused")
	}
	if !strings.Contains(err.Error(), "redirect") {
		t.Errorf("error = %v, want it to name the redirect", err)
	}
}

// A refresh that fails leaves the working keys installed -- and must say so. Without this the
// only symptom of a broken JWKS endpoint is an ordinary unknown-`kid` 401, which points at the
// token rather than at the endpoint, while /health stays green.
func TestRemoteKeySetReportsAFailedRefresh(t *testing.T) {
	t.Parallel()
	jwks := keyFromSeed(t, "remote key set unit seed v1")
	fake := newJWKSServer(t, mustMarshal(t, jwks))
	clock := newTestClock()

	var reported []error
	remote, err := NewRemoteKeySet(context.Background(), RemoteKeySetOptions{
		URL: fake.server.URL, Now: clock.now,
		OnRefreshError: func(err error) { reported = append(reported, err) },
	})
	if err != nil {
		t.Fatalf("NewRemoteKeySet: %v", err)
	}

	fake.status.Store(http.StatusInternalServerError)
	clock.advance(defaultJWKSCooldown + time.Second)
	remote.lookup("a-kid-that-forces-a-refresh")

	if len(reported) != 1 {
		t.Fatalf("reported %d refresh failures, want exactly 1", len(reported))
	}
	if !strings.Contains(reported[0].Error(), "500") {
		t.Errorf("reported error = %v, want it to name the status", reported[0])
	}
	// And the keys that were already good are still serving.
	if _, ok := remote.lookup(jwks.Keys[0].Kid); !ok {
		t.Errorf("a failed refresh discarded the working key set")
	}
}
