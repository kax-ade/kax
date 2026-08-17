package accounts

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"time"
)

// ErrAltchaReplayed reports that a proof of work has already been spent.
//
// Separate from ErrNotFound and from a generic failure because the route turns it into a
// distinct answer: the client's remedy is to take a fresh challenge and solve it again, which
// is neither "your details are wrong" nor "try later".
var ErrAltchaReplayed = fmt.Errorf("accounts: that altcha solution has already been used")

// ConsumeAltchaSolution spends a proof of work, and is the whole of what makes one single-use.
//
// internal/altcha is stateless on purpose -- checking a signature and a hash twice gives the
// same answer both times -- so an unrecorded solution is one an attacker can resubmit until it
// expires. Ten minutes of free registrations is the attack the proof of work exists to price,
// which makes this table the load-bearing half of the mechanism rather than bookkeeping around
// it.
//
// # It runs inside the register transaction, and that is the point
//
// The caller is already inside Writer.Do. So the solution is spent and the account is created
// atomically: a registration that fails for any later reason -- a taken email, a mail send
// that never happens because the row never commits -- does not burn the user's work, and two
// simultaneous submissions of one solution cannot both proceed, because the second blocks on
// the first's uncommitted primary key and then finds it.
//
// # Two orderings that are load-bearing
//
// **The DELETE precedes the INSERT.** A 23505 aborts the transaction and nothing further may
// run on it, so cleanup placed after the insert would be skipped on exactly the replay path
// that proves this works -- and, worse, would look like it was running.
//
// **The caller calls this before hashing the password.** argon2 at the relay's parameters is
// ~19 MiB of memory-hard work per attempt (internal/password), and the entire purpose of a
// proof of work on this route is that an attacker pays before this process does. Verifying and
// spending first is what orders those two costs correctly.
func (s *Session) ConsumeAltchaSolution(ctx context.Context, salt string, expiresAt, now time.Time) error {
	// Expired rows first: see above for why this cannot move below the insert. It is also
	// why this method takes `now` rather than reading the clock -- one instant decides both
	// what is stale and what the new row's lifetime is.
	//
	// `FOR UPDATE SKIP LOCKED`, and bounded, because the naive `DELETE ... WHERE expiresAt <=
	// $1` makes every concurrent registration try to delete the same rows: the second one
	// blocks on the first's locks and waits for a transaction that is still running argon2 and
	// creating a user. That turns a burst of expiries into a queue on the register endpoint --
	// a lock convoy in front of the route this table exists to protect. Skipping locked rows
	// means a transaction cleans whatever nobody else is already cleaning and never waits.
	//
	// The limit is a second bound on the same idea: cleanup is a side errand, and no single
	// registration should pay for an unbounded backlog. Whatever is left is collected by the
	// next one.
	if _, err := s.tx.ExecContext(ctx,
		`DELETE FROM public."AltchaSolution"
		  WHERE "saltHash" IN (
		    SELECT "saltHash" FROM public."AltchaSolution"
		     WHERE "expiresAt" <= $1
		     LIMIT 200
		     FOR UPDATE SKIP LOCKED
		  )`, now.UTC()); err != nil {
		return fmt.Errorf("accounts: clearing expired altcha solutions: %w", err)
	}

	sum := sha256.Sum256([]byte(salt))
	if _, err := s.tx.ExecContext(ctx,
		`INSERT INTO public."AltchaSolution" ("saltHash", "expiresAt") VALUES ($1, $2)`,
		hex.EncodeToString(sum[:]), expiresAt.UTC()); err != nil {
		// By constraint name rather than by SQLSTATE alone. This transaction goes on to
		// insert a `User`, whose email has its own unique index, and mapping every 23505 in
		// the request onto "replayed" would tell a user with a taken address to go and solve
		// another puzzle.
		if isUniqueViolation(err, "AltchaSolution_pkey") {
			return ErrAltchaReplayed
		}
		return fmt.Errorf("accounts: recording an altcha solution: %w", err)
	}
	return nil
}
