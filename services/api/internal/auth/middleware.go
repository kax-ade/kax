package auth

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/AlayaGear/gear-cadre/services/api/internal/observe"
)

// bearerPrefix is the credential presentation the relay states in app-helpers.ts
// (`header.startsWith("Bearer ")`), reproduced exactly -- case included.
//
// Case-sensitivity is a real decision rather than an oversight. RFC 7235 says the scheme token
// is case-insensitive, so being lenient would be *more* correct in the abstract; being lenient
// here would mean a request the relay refuses and `cadre-api` admits, i.e. the two halves of
// one origin disagreeing about whether a request carries a credential. Under §3.2 they sit
// behind one Caddy and clients cannot tell which answered.
const bearerPrefix = "Bearer "

// principalKey is the context key. An unexported struct type, so nothing outside this package
// can write a principal into a request context -- which is what makes "the handler saw a
// verified caller" a property rather than a hope.
type principalKey struct{}

// PrincipalFrom returns the verified caller, if the request came through RequireUser.
//
// There is deliberately no `MustPrincipal` that panics and no variant returning a zero
// Principal without the boolean: a handler that can silently proceed with an empty principal
// is a handler whose ownership checks compare against "".
func PrincipalFrom(ctx context.Context) (Principal, bool) {
	principal, ok := ctx.Value(principalKey{}).(Principal)
	return principal, ok
}

// TokenVerifier is the one operation RequireUserFrom needs.
//
// Stated as an interface for a single reason, and not so an alternative can be written: the Go
// relay holds its verifier behind an interface of its own (relay.Verifier, so a test can inject a
// clock), and its archive routes must stand behind *this* gate rather than a second one spelled
// alike. `*Verifier` is the only implementation that ships.
type TokenVerifier interface {
	Verify(ctx context.Context, token string) (Principal, error)
}

// RequireUser is the gate every product route stands behind.
//
// It does two things, and the second is §4.1's whole point:
//
//  1. Verifies the bearer token.
//  2. **Refuses `kind: "machine"`.** Machine tokens exist for the uplink. A route that had to
//     remember to check would eventually be written by someone who did not, and the failure --
//     a machine credential acting as its owner on a product route -- is a confused deputy that
//     no test for that route would think to write. So the check lives here, before the route,
//     and there is no middleware in this package that omits it.
//
// The status codes are 401 for a bad credential and 503 for an epoch floor that could not be
// read. See ErrFloorUnavailable for why those are not the same answer.
func (v *Verifier) RequireUser(next http.Handler) http.Handler {
	return RequireUserFrom(v, next)
}

// RequireUserFrom is RequireUser over any TokenVerifier. The whole of the gate lives here so the
// two services cannot drift apart on what a missing, malformed or machine credential answers.
func RequireUserFrom(v TokenVerifier, next http.Handler) http.Handler {
	return gate(v, true, next)
}

// RequireBearerFrom admits **either** kind of verified principal, and is `readBearerPrincipal`
// (`app-helpers.ts:10-22`) rather than `readUserPrincipal`.
//
// # Why the relaxed gate exists at all, given §4.1's rule
//
// Six of the relay's machine routes are read by a *daemon* holding a machine token: it asks
// `GET /machines/{id}/owner` for the key it boxes to, `GET /machines/{id}/shares` for who may talk
// to it, `GET /machines/{id}/fence` for its own lease, `GET /machines/{id}/sessions`,
// `GET /machines`, and `GET /ice-servers` for a TURN credential. Refusing a machine token on those
// is not hardening, it is the daemon not working -- and the migration spec §2 measured what that
// looks like: `forwarder.ts:409` treats a 401 from `/shares` as *"older relay: sharing simply stays
// off"*, so every share and key grant silently stops publishing with nothing in any log.
//
// The rule §4.1 states is that a route must not have to *remember* to check the kind, and that is
// preserved: this gate has a name that says what it admits, the kind is on the Principal every
// handler already reads, and the routes that must refuse a machine -- `GET /machines/{id}/keys`,
// both share writes, `POST /machines/{id}/key-grants` -- stand behind RequireUserFrom instead.
// Nothing here weakens what that gate does; it is a second, wider door with a different sign, not
// the same door left open.
//
// Everything else is identical: the same `Bearer ` parsing, the same 401 body for a missing or
// invalid credential, and the same 503 for a floor that could not be read.
func RequireBearerFrom(v TokenVerifier, next http.Handler) http.Handler {
	return gate(v, false, next)
}

// gate is the whole of both middlewares: verify, then optionally refuse a machine.
//
// One function so the two cannot drift on the parts that are not about kind -- which is where the
// consequential rules are. `usersOnly` is a bool rather than two copies for that reason.
func gate(v TokenVerifier, usersOnly bool, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token, ok := bearerToken(r)
		if !ok {
			// No token at all is not worth a verification attempt, and short-circuiting keeps
			// an unauthenticated flood off the floor store.
			writeUnauthorized(w)
			return
		}
		principal, err := v.Verify(r.Context(), token)
		if err != nil {
			if errors.Is(err, ErrFloorUnavailable) {
				// A 401 tells a client to discard its token and log in again. Answering that
				// during a Postgres outage would log out the fleet over something that fixes
				// itself; a 503 says "try again", which is true.
				writeJSONError(w, http.StatusServiceUnavailable, "service unavailable")
				return
			}
			writeUnauthorized(w)
			return
		}
		if usersOnly && !principal.IsUser() {
			// Same body and same status as an invalid token, deliberately: telling a machine
			// credential that it was understood but rejected by kind is information a
			// legitimate uplink does not need and an attacker with a stolen uplink token does.
			writeUnauthorized(w)
			return
		}
		// For the access line: which kind of principal this was, and (hashed at the point it is
		// logged) who. See internal/observe's privacy rule.
		observe.NotePrincipal(r.Context(), string(principal.Kind), principal.ID)
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), principalKey{}, principal)))
	})
}

// bearerToken extracts the credential. Returns false for anything that is not exactly
// `Bearer <non-empty>`.
func bearerToken(r *http.Request) (string, bool) {
	header := r.Header.Get("Authorization")
	if !strings.HasPrefix(header, bearerPrefix) {
		return "", false
	}
	// Trimmed, matching the relay's `.trim()`: a client that appends a newline should get the
	// same answer from both services.
	token := strings.TrimSpace(header[len(bearerPrefix):])
	if token == "" {
		return "", false
	}
	return token, true
}

// writeUnauthorized emits the relay's 401 body verbatim (app-helpers.ts `sendUnauthorized`).
//
// §3.2 puts both services behind one origin with no client change, so the error bodies are
// part of the contract a client already parses. It carries no reason: the rule that failed is
// in the wrapped error for a log, and a 401 that explains itself is a probing oracle.
func writeUnauthorized(w http.ResponseWriter) {
	writeJSONError(w, http.StatusUnauthorized, "unauthorized")
	// No `WWW-Authenticate`. RFC 7235 asks for one, and it is deliberately omitted: these are
	// XHR routes for a client that already holds a token, and the header makes a browser raise
	// a native credential dialog over a failed API call.
}

func writeJSONError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	// A fixed two-key object, so this cannot fail to marshal and needs no error path.
	_, _ = w.Write([]byte(`{"error":"` + message + `"}`))
}
