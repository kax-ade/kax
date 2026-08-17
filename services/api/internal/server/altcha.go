package server

// The proof-of-work gate on `POST /auth/register`.
//
// # Why registration needs one
//
// `POST /invites` is a 410 tombstone because user invites were replaced by open signup, so
// the only thing between an attacker and an unbounded number of accounts is the credential
// bucket that route shares with `/auth/login`. That bucket is sized for credential stuffing,
// not for account creation, and an attacker with a modest address pool spends nothing per
// account. A proof of work makes each one cost CPU time instead of one request.
//
// # What it is honestly worth
//
// A speed bump, not a wall, and the difference matters when deciding what else to build.
// SHA-256 is the cheapest thing there is to compute in bulk: a browser searching a
// million-wide space with SubtleCrypto spends a second or two, and an attacker with native
// code or a GPU spends a rounding error on the same search. The ratio is bad and cannot be
// fixed by turning the difficulty up, because the honest user is the one who feels it first
// -- that asymmetry is why ALTCHA v2 moved to memory-hard derivations.
//
// So what this buys is specific and limited: it ends casual scripted signup, the kind that
// posts a form in a loop, and it makes bulk registration a thing somebody has to decide to
// build rather than a thing that happens to an open endpoint. It is not a defence against a
// determined attacker and nothing here should be sized as though it were. The rate limiter is
// still the bound that matters; this is defence in depth behind it.
//
// # Why it is opt-in, and what that costs
//
// With ALTCHA_HMAC_KEY unset, the challenge route answers the same 501 as any route this
// service does not serve, and register asks for no proof. That means a deployment which never
// sets the key has no gate at all, and it means that during a rolling deploy -- or behind a
// load balancer with one misconfigured replica -- an attacker who retries reaches an instance
// that does not ask. Both are real and neither is hypothetical.
//
// The alternative is worse. A key this process invents when none is configured produces a
// gate that silently stops working across a restart (challenges signed by the old key stop
// verifying) and that never worked across two replicas (each signs with its own). That is a
// protection which looks present and is not, which is the one failure mode worse than a
// protection that is visibly absent. Making the key explicit makes the gate explicit.
//
// Operationally that means: set the key on every replica before relying on it, and expect the
// gate to be effective only once the slowest instance has it. deploy/.env.example says so.

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/accounts"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/altcha"
)

const (
	// altchaTTL is how long a challenge stays solvable. Long enough that a slow machine
	// solving in a background worker while its user types an email address is never racing a
	// clock, short enough that the single-use table is small and a farmed challenge is
	// worthless quickly.
	altchaTTL = 10 * time.Minute

	// altchaMaxNumber is the search space: upstream's default. The mean solution is half of
	// it. See the honesty note above for what this number does and does not buy -- it is
	// chosen to be tolerable for the user, because the attacker's cost is not what moves when
	// it changes.
	altchaMaxNumber = 1_000_000
)

// altchaChallenge serves `GET /auth/altcha/challenge`.
//
// Unauthenticated, necessarily: it is what a caller needs *before* it can create the account
// that would authenticate it.
func (h *accountHandlers) altchaChallenge(w http.ResponseWriter, _ *http.Request) {
	challenge, err := altcha.NewChallengeFor(h.routes.AltchaHMACKey, altchaMaxNumber, time.Now().Add(altchaTTL))
	if err != nil {
		// Only reachable through a key that internal/config already refused, or an entropy
		// failure. Fixed string, like every other 500 here.
		writeInternalError(w)
		return
	}

	// `no-store`, and this is not boilerplate. A challenge is single-use by design; a proxy or
	// a browser that served a cached one to a second caller would hand out a puzzle whose
	// solution is already spent, and that user's registration would fail with a replay error
	// they cannot act on. It must be a fresh challenge per request or the mechanism is broken
	// in a way that looks like a bug in the client.
	w.Header().Set("Cache-Control", "no-store, private")
	writeJSON(w, http.StatusOK, challenge)
}

// consumeAltcha is register's half of the gate: verify the proof, then spend it.
//
// It is a no-op when this deployment has no key, which is what makes the feature opt-in
// without the register handler needing to know that. See the package-level note above for why
// the default is off and what it costs.
func (h *accountWriteHandlers) consumeAltcha(
	ctx context.Context, session *accounts.Session, encoded string, now time.Time,
) error {
	key := h.routes.AltchaHMACKey
	if len(key) == 0 {
		// Nothing to check. Note that a *submitted* proof is ignored rather than refused: a
		// client that solved a challenge from a relay which has since had its key removed
		// should not be told its details are wrong.
		return nil
	}
	if encoded == "" {
		return errRouteAltchaRequired
	}

	solution, err := altcha.Verify(encoded, key, now)
	switch {
	case errors.Is(err, altcha.ErrExpired):
		// Distinct from "wrong", because the remedy is: take a fresh challenge. A user who
		// left the dialog open over lunch is in this branch and has done nothing incorrect.
		return errRouteAltchaExpired
	case err != nil:
		return errRouteAltchaInvalid
	}

	// The proof is good; now make it single-use. Everything about why this is here rather
	// than in internal/altcha, and why the DELETE precedes the INSERT, is in
	// internal/accounts/altcha.go.
	if err := session.ConsumeAltchaSolution(ctx, solution.Salt, solution.ExpiresAt, now); err != nil {
		if errors.Is(err, accounts.ErrAltchaReplayed) {
			return errRouteAltchaExpired
		}
		return err
	}
	return nil
}

// derefOr reads an optional member's value, or a zero when it was absent.
func derefOr(value *string, fallback string) string {
	if value == nil {
		return fallback
	}
	return *value
}
