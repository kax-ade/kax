package auth

import (
	"context"
	"errors"
	"net/http"
	"strings"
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
		if !principal.IsUser() {
			// Same body and same status as an invalid token, deliberately: telling a machine
			// credential that it was understood but rejected by kind is information a
			// legitimate uplink does not need and an attacker with a stolen uplink token does.
			writeUnauthorized(w)
			return
		}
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
