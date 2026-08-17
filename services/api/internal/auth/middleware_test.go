package auth

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/tokens"
)

/*
The middleware is where §4.1's "by default" lives.

> Reject `kind: "machine"` on product routes **by default** rather than per-route. §4.1 is
> explicit: machine tokens exist for the uplink, and relying on each route to remember is how
> a confused deputy lands.

So the tests below are not only about the happy path. TestNoRouteCanSkipTheKindCheck is the
structural one: it asserts there is no exported way to get a principal onto a request without
the kind check having run, which is what makes "by default" a property of the package rather
than a habit of whoever writes the next route.
*/

// bearer builds a valid user token for the unit-test key.
func bearerFor(t *testing.T, kind, subject, audience string) string {
	t.Helper()
	key, jwks, _ := testKey(t)
	claims := validClaims()
	claims["kind"] = kind
	claims["sub"] = subject
	claims["aud"] = audience
	return signToken(t, key, validHeader(jwks), claims)
}

// echoPrincipal is the protected handler: it reports the principal the middleware resolved,
// so a test can tell "the request reached the route" from "the route saw the right caller".
func echoPrincipal(t *testing.T) http.Handler {
	t.Helper()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		principal, ok := PrincipalFrom(r.Context())
		if !ok {
			t.Error("a guarded handler ran with no principal in its context")
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{
			"kind": string(principal.Kind), "id": principal.ID,
		})
	})
}

func TestRequireUserAdmitsAUserToken(t *testing.T) {
	guarded := newTestVerifier(t, nil).RequireUser(echoPrincipal(t))

	request := httptest.NewRequest(http.MethodGet, "/protected", nil)
	request.Header.Set("Authorization", "Bearer "+bearerFor(t, "user", testSubject, testUserAud))
	recorder := httptest.NewRecorder()
	guarded.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status %d, want 200: %s", recorder.Code, recorder.Body.String())
	}
	var body map[string]string
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	if body["kind"] != "user" || body["id"] != testSubject {
		t.Errorf("handler saw %+v", body)
	}
}

// TestRequireUserRejectsAMachineToken is the confused-deputy case. The credential is valid --
// it is the uplink's real token -- and it must still not reach a product route.
func TestRequireUserRejectsAMachineToken(t *testing.T) {
	reached := false
	guarded := newTestVerifier(t, nil).RequireUser(
		http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached = true }))

	request := httptest.NewRequest(http.MethodGet, "/protected", nil)
	request.Header.Set("Authorization", "Bearer "+bearerFor(t, "machine", testMachSub, testMachAud))
	recorder := httptest.NewRecorder()
	guarded.ServeHTTP(recorder, request)

	if reached {
		t.Error("a machine token reached a product route")
	}
	assertUnauthorized(t, recorder)
}

// TestRequireUserRejectsBadCredentials covers how the credential is *presented*, which is the
// relay's `readBearerPrincipal` contract: exactly `Bearer <token>`, case-sensitive scheme.
func TestRequireUserRejectsBadCredentials(t *testing.T) {
	valid := bearerFor(t, "user", testSubject, testUserAud)
	cases := []struct {
		name   string
		rule   string
		header string
		set    bool
	}{
		{"absent", "no credential is not a credential", "", false},
		{"empty", "an empty header is not a bearer token", "", true},
		{"no-scheme", "a bare token without the scheme is not the contract the relay states", valid, true},
		{"wrong-scheme", "Basic is not Bearer", "Basic " + valid, true},
		{"lowercase-scheme", "the relay matches `Bearer ` exactly; accepting `bearer ` here would " +
			"make the two services disagree about what a request even carries", "bearer " + valid, true},
		{"scheme-only", "`Bearer` with nothing after it", "Bearer", true},
		{"empty-token", "`Bearer ` with an empty token", "Bearer ", true},
		{"whitespace-token", "a token of spaces is an empty token", "Bearer    ", true},
		{"garbage", "not a JWS at all", "Bearer not-a-token", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reached := false
			guarded := newTestVerifier(t, nil).RequireUser(
				http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached = true }))
			request := httptest.NewRequest(http.MethodGet, "/protected", nil)
			if tc.set {
				request.Header.Set("Authorization", tc.header)
			}
			recorder := httptest.NewRecorder()
			guarded.ServeHTTP(recorder, request)
			if reached {
				t.Fatalf("the route ran: %s", tc.rule)
			}
			assertUnauthorized(t, recorder)
		})
	}
}

// TestUnauthorizedBodyMatchesTheRelay: clients already parse `{"error":"unauthorized"}` from
// the relay (app-helpers.ts sendUnauthorized), and §3.2 moves these routes behind the same
// origin with no client change. A different body would be a client change.
func TestUnauthorizedBodyMatchesTheRelay(t *testing.T) {
	guarded := newTestVerifier(t, nil).RequireUser(http.NotFoundHandler())
	recorder := httptest.NewRecorder()
	guarded.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/protected", nil))

	var body map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatalf("the 401 body is not JSON: %q", recorder.Body.String())
	}
	if !reflect.DeepEqual(body, map[string]any{"error": "unauthorized"}) {
		t.Errorf("401 body %v, want {\"error\":\"unauthorized\"}", body)
	}
	if got := recorder.Header().Get("Content-Type"); !strings.HasPrefix(got, "application/json") {
		t.Errorf("Content-Type %q", got)
	}
	// No WWW-Authenticate challenge: these are API routes for a client that already holds a
	// token, and the header makes a browser pop a basic-auth dialog on an XHR.
	if got := recorder.Header().Get("WWW-Authenticate"); got != "" {
		t.Errorf("WWW-Authenticate %q on an API 401", got)
	}
}

// TestUnreadableFloorIsNotA401 keeps the two failure classes apart at the HTTP boundary. A
// 401 tells a client to discard its token and log in again; answering that during a Postgres
// outage would log the whole fleet out over an outage that resolves itself.
func TestUnreadableFloorIsNotA401(t *testing.T) {
	reached := false
	guarded := newTestVerifier(t, brokenFloor{}).RequireUser(
		http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached = true }))

	request := httptest.NewRequest(http.MethodGet, "/protected", nil)
	request.Header.Set("Authorization", "Bearer "+bearerFor(t, "user", testSubject, testUserAud))
	recorder := httptest.NewRecorder()
	guarded.ServeHTTP(recorder, request)

	if reached {
		t.Fatal("the route ran with an unverifiable epoch floor")
	}
	if recorder.Code != http.StatusServiceUnavailable {
		t.Errorf("status %d, want 503; a floor that cannot be read is an availability failure, not a bad token",
			recorder.Code)
	}
}

// TestPrincipalFromEmptyContext: the accessor must not invent a principal. A handler that
// somehow runs unguarded has to be able to tell.
func TestPrincipalFromEmptyContext(t *testing.T) {
	if _, ok := PrincipalFrom(context.Background()); ok {
		t.Error("PrincipalFrom invented a principal for an unguarded request")
	}
}

// TestNoRouteCanSkipTheKindCheck is the structural half of "by default".
//
// Reflection over the exported method set, in the spirit of internal/identity's no-write-path
// assertion: if a `RequireAny`/`RequirePrincipal` (or an exported context injector) ever
// appears, a route can hold a machine token without ever asking, and §4.1's guarantee becomes
// a convention. Adding one should require deleting this test and saying why.
func TestNoRouteCanSkipTheKindCheck(t *testing.T) {
	allowed := map[string]bool{"RequireUser": true, "Verify": true}
	verifierType := reflect.TypeOf(&Verifier{})
	for i := 0; i < verifierType.NumMethod(); i++ {
		name := verifierType.Method(i).Name
		if !allowed[name] {
			t.Errorf("Verifier.%s is exported but is not one of the two entry points; a middleware "+
				"that does not check `kind` is how a machine token reaches a product route (§4.1)", name)
		}
	}
}

// assertUnauthorized is the shape every rejection must take.
func assertUnauthorized(t *testing.T, recorder *httptest.ResponseRecorder) {
	t.Helper()
	if recorder.Code != http.StatusUnauthorized {
		t.Errorf("status %d, want 401: %s", recorder.Code, recorder.Body.String())
	}
	if strings.Contains(recorder.Body.String(), "Bearer") ||
		strings.Contains(recorder.Body.String(), "eyJ") {
		t.Errorf("the 401 body echoes the credential: %q", recorder.Body.String())
	}
}

var _ = tokens.KindUser // keep the import honest when cases are edited
