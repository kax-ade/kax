package accounts

import (
	"context"
	"errors"
	"fmt"

	"github.com/AlayaGear/gear-cadre/services/api/internal/cuid"
)

/*
`CADRE_BOOTSTRAP_ADMIN_PUBKEY`: the first admin, seeded on the boot path.

# Why this is here at all

It is the relay's `bootstrapAdmin` (`store-prisma.ts`), and it is an identity write. Before this
slice it existed only on the relay's boot path, which made it the *worst-shaped* write in the
system after §10.1's fence landed: a refusal did not fail a request, it failed `buildApp`, which
failed the process. A supported cutover therefore left the relay unable to start.

`app.ts` now tolerates that refusal. But tolerating it is only half an answer, because the
capability has to exist *somewhere* after the flip — a relay that logs "cadre-api will seed the
admin" while `cadre-api` cannot is a worse lie than the crash. So this is the other half: the
same seed, from the service that holds the generation, reading the same variable so one .env
configures both and the behaviour does not depend on which one happens to boot first.

# The rule is unchanged, and it is what makes running both safe

**Only while the users table is empty.** Both services check `count(*) = 0` inside the write's
own transaction, so "both are deployed and both have the variable set" is not a hazard: whichever
one is entitled to write seeds, and the other finds a non-empty table and does nothing. There is
no ordering to get right.

# Concurrency: what is closed, what is not, and why SERIALIZABLE would not close it

`count(*) = 0` followed by an INSERT is the textbook phantom, and the relay's version runs at
SERIALIZABLE with a retry loop because of it. This one runs at the writer's default READ
COMMITTED. Two races, and they have different answers:

**Two bootstraps (this service and the relay, or two replicas of either) — closed, and not by the
isolation level.** Both insert a `Device` holding *the same public key*, and
`Device_publicKey_key` is a plain unique index with no partial predicate. The loser blocks on it,
then raises 23505, which aborts its transaction and takes its half-written `User` with it, since
the two inserts are one transaction. The outcome set is {one admin} and never {two admins} or {an
admin with no device}. Reported as {@link ErrBootstrapRaced} rather than as a failure, because it
is not one: the state the caller wanted is the state the database is in.

**A bootstrap racing an ordinary `POST /auth/register` — open, and open in the relay too.** A
bootstrap that has counted zero while a registration commits still inserts its admin, so a
database that gained its first account milliseconds earlier gets a second one. Raised in review as
a divergence from the relay's SERIALIZABLE implementation; it is not, and the correction is
**measured** rather than reasoned about (PostgreSQL 17.10): a SERIALIZABLE transaction that reads
`count(*)`, waits for a plain `INSERT` in another transaction to commit, then inserts and commits,
**commits successfully** and leaves two rows. No 40001. Postgres's SSI needs a cycle of
read-write antidependencies, and an INSERT-only transaction contributes none — so the relay's
isolation level buys nothing here either, and copying it would be cargo cult.

The window is small and its outcome is benign, which is why it is documented rather than closed:
the seed runs before this process listens, so it cannot race its *own* register route; the racing
request would have to reach a second, already-serving replica inside the same few milliseconds;
and the account that results holds the key an operator configured, i.e. the admin they asked for.
Closing it properly needs a mutual-exclusion primitive the schema does not have (an advisory lock,
or a uniqueness constraint on "is an admin"), and the failure that would replace it — a deployment
that ends up with *no* admin because a registration beat the seed — is worse than the one it
removes.
*/

// ErrBootstrapRaced reports that another process seeded the first admin while this one was
// trying to. The admin exists and holds the configured key; nothing needs doing.
//
// Separate from a silent success because the two are different facts and a boot log that
// conflated them would make "which replica seeded this deployment" unanswerable.
var ErrBootstrapRaced = errors.New("accounts: another process seeded the first admin concurrently")

// BootstrapOutcome is what a bootstrap attempt did, for one boot-time log line.
//
// A closed vocabulary rather than a bool and an error, because four distinct things can happen
// and three of them are normal. An operator reading a boot line needs to tell "this deployment
// now has an admin" from "this deployment already had one" from "this process is not the writer
// and did nothing".
type BootstrapOutcome string

const (
	// BootstrapSeeded — the users table was empty and this process created the admin.
	BootstrapSeeded BootstrapOutcome = "seeded"
	// BootstrapAlreadyPresent — an account already existed, so nothing was written. The steady
	// state of every deployment after its first boot.
	BootstrapAlreadyPresent BootstrapOutcome = "already present"
	// BootstrapNotWriter — this process has no write path, so nothing was written and nothing
	// is wrong. It used to be the *expected* answer before the identity cutover, when a writer
	// generation could refuse the seed; the only way to reach it now is a caller that passed a
	// nil Writer, which is every test that builds the routes without a database.
	BootstrapNotWriter BootstrapOutcome = "not the writer"
	// BootstrapRaced — another process seeded it first. See ErrBootstrapRaced.
	BootstrapRaced BootstrapOutcome = "raced"
)

// BootstrapFirstAdmin runs one bootstrap attempt.
//
// Returns the outcome and, when it seeded, the new user's id. An error means the attempt failed
// for a reason that is **not** one of the four outcomes — a dead connection, a failed commit, a
// constraint nobody expected — and a caller on a boot path should treat that as a reason not to
// start, exactly as the relay does.
//
// Note what is deliberately *not* an error: BootstrapNotWriter. A deployment with no write path
// configured has not failed to seed; it was never going to.
func BootstrapFirstAdmin(ctx context.Context, writer *Writer, publicKey, displayName string) (BootstrapOutcome, string, error) {
	if writer == nil {
		// The caller has no write path configured at all.
		return BootstrapNotWriter, "", nil
	}

	var userID string
	err := writer.Do(ctx, func(ctx context.Context, session *Session) error {
		id, err := session.BootstrapAdmin(ctx, publicKey, displayName)
		userID = id
		return err
	})
	switch {
	case err == nil && userID == "":
		return BootstrapAlreadyPresent, "", nil
	case err == nil:
		return BootstrapSeeded, userID, nil
	case errors.Is(err, ErrBootstrapRaced):
		return BootstrapRaced, "", nil
	default:
		return "", "", err
	}
}

// BootstrapAdmin creates the first admin account and enrols the configured key as its device, or
// reports that an account already exists by returning an empty id.
//
// `store-prisma.ts`'s `bootstrapAdmin`, statement for statement:
//
//	count the users -> non-zero? do nothing
//	                -> zero? insert a User with isAdmin true, then a Device for the key
//
// The `User` row carries **no email and no password hash**, which is the relay's row and is worth
// naming: this account authenticates by signature through `/auth/challenge` + `/auth/verify` and
// has no password to log in with. `email` is nullable and `User_email_key` is a plain unique
// index, so any number of key-only accounts coexist — but only one is ever created here.
//
// The device is `kind: "desktop"`, `name: "legacy"`, hard-coded on both sides. Inventing a better
// name here would give the two services different rows for the same flow, which is the one thing
// a reproduction may not do.
func (s *Session) BootstrapAdmin(ctx context.Context, publicKey, displayName string) (string, error) {
	// `count(*)`, not `EXISTS`, matching the relay's `tx.user.count()`. The table is empty in the
	// only case that writes, so the plan is not the interesting part; being the same predicate is.
	var users int
	if err := s.tx.QueryRowContext(ctx, `SELECT count(*) FROM public."User"`).Scan(&users); err != nil {
		return "", fmt.Errorf("accounts: counting users before the bootstrap: %w", err)
	}
	if users != 0 {
		return "", nil
	}

	userID, err := cuid.New()
	if err != nil {
		return "", fmt.Errorf("accounts: minting the bootstrap admin's user id: %w", err)
	}
	deviceID, err := cuid.New()
	if err != nil {
		return "", fmt.Errorf("accounts: minting the bootstrap admin's device id: %w", err)
	}

	if _, err := s.tx.ExecContext(ctx,
		`INSERT INTO public."User" ("id", "displayName", "isAdmin") VALUES ($1, $2, true)`,
		userID, displayName); err != nil {
		return "", fmt.Errorf("accounts: creating the bootstrap admin: %w", err)
	}
	// Deliberately **not** `ON CONFLICT DO NOTHING`, which is what CreateDevice uses. There the
	// route wants the transaction to survive so it can re-read the winner and answer; here the
	// conflict *is* the answer -- another process seeded the same key -- and letting the
	// constraint abort the transaction is what guarantees this one's `User` row goes with it.
	if _, err := s.tx.ExecContext(ctx,
		`INSERT INTO public."Device" ("id", "userId", "publicKey", "kind", "name")
		 VALUES ($1, $2, $3, 'desktop', 'legacy')`,
		deviceID, userID, publicKey); err != nil {
		if isUniqueViolation(err, "Device_publicKey_key") {
			return "", ErrBootstrapRaced
		}
		if isUniqueViolation(err, PrincipalKeyDisjointConstraint) {
			// #871: the configured admin key is a machine's. Seeding it as a device would make
			// that machine's signature authenticate as the admin, so it is refused outright.
			return "", ErrPublicKeyIsMachine
		}
		return "", fmt.Errorf("accounts: enrolling the bootstrap admin's device: %w", err)
	}
	return userID, nil
}
