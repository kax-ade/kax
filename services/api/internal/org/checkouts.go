package org

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/cuid"
)

// checkoutDaemonProjectIndex is the partial unique index migration 00006 creates:
// one checkout per `daemonProjectId`, over the rows where it is not NULL.
//
// Named here because the store maps a violation of *this* index onto CheckoutHeldError, and a
// 23505 from any other index on the table must keep arriving as a 500. See isUniqueViolation.
const checkoutDaemonProjectIndex = "ProjectCheckout_daemonProjectId_key"

// ErrCheckoutFolderHeld reports that another checkout already names this daemon project -- which,
// since the daemon registers one project per `(machine, path)`, means another project already
// holds this folder on this machine.
//
// A sentinel to match against; the answer a caller wants also carries *which* project holds it, so
// the value returned is a *CheckoutHeldError and this is what its Is reports.
var ErrCheckoutFolderHeld = errors.New("org: that folder is already a checkout of another project")

// CheckoutHeldError is ErrCheckoutFolderHeld plus the identity of the holder, when the caller may
// be told it.
//
// # Why the holder is named at all
//
// The client's answer to this collision is an offer to *move* the folder -- confirm, delete the old
// checkout, create the new one (`packages/client/src/components/addFolder.ts`). It cannot make that
// offer from a bare refusal: it needs the project to name in the prompt and the checkout id to
// delete. Carrying both on the refusal is what keeps that one round trip.
//
// # Why it is sometimes not named
//
// The holding checkout can belong to a project in **another workspace**: the machine's workspace
// may have changed since that row was written, and nothing rewrites it. Naming it would tell a
// member of one tenant that a project in another exists, which is precisely the enumeration the
// uniform 401 elsewhere on this surface exists to prevent. So the identity is filled in only when
// the holder's project shares a workspace with the project the caller asked for -- and in that case
// it discloses nothing new, because `GET /checkouts` already lists every checkout in every
// workspace the caller belongs to.
//
// A caller who cannot be told cannot perform the move either: deleting the holding checkout needs
// write access to a project they cannot see.
type CheckoutHeldError struct {
	// DaemonProjectID is the value that collided. Always set: the caller supplied it.
	DaemonProjectID string
	// CheckoutID, ProjectID and ProjectName describe the holder, or are empty. Named reports which.
	CheckoutID  string
	ProjectID   string
	ProjectName string
}

// Named reports whether the holder may be disclosed to the caller.
func (e *CheckoutHeldError) Named() bool { return e.ProjectID != "" }

func (e *CheckoutHeldError) Error() string {
	if e.Named() {
		return fmt.Sprintf("%s: daemon project %q is checkout %q of project %q",
			ErrCheckoutFolderHeld.Error(), e.DaemonProjectID, e.CheckoutID, e.ProjectID)
	}
	return fmt.Sprintf("%s: daemon project %q, held outside this workspace",
		ErrCheckoutFolderHeld.Error(), e.DaemonProjectID)
}

// Is makes `errors.Is(err, ErrCheckoutFolderHeld)` the way this is matched, so a caller that only
// wants the outcome does not have to know the type carries detail.
func (e *CheckoutHeldError) Is(target error) bool { return target == ErrCheckoutFolderHeld }

// Checkout is a row of `public."ProjectCheckout"`: one machine's working copy of one project.
type Checkout struct {
	ID        string
	ProjectID string
	MachineID string
	Path      string
	// DaemonProjectID is NULL until the daemon reports which of its own projects it mapped this
	// checkout onto. Nullable rather than empty-string because "not reported yet" and "reported as
	// empty" are different states and only one of them is a bug.
	DaemonProjectID sql.NullString
	CreatedAt       time.Time
}

// UserCheckout is one row of `GET /checkouts`: a checkout with the two fields the response needs
// from its project, joined rather than fetched per row.
type UserCheckout struct {
	Checkout    Checkout
	ProjectName string
	WorkspaceID string
}

// NewCheckout is one checkout to create.
type NewCheckout struct {
	ProjectID string
	MachineID string
	Path      string
	// DaemonProjectID is optional; the empty string stores NULL, matching the relay's spread of an
	// absent `daemonProjectId`.
	//
	// Raised in review as a divergence, because Prisma would store an explicitly supplied `""` as
	// `""` where this stores NULL. It is unreachable: `CheckoutCreateRequest.daemonProjectId` is
	// `z.string().min(1).optional()` (`packages/protocol/src/relay.ts:986`), so `""` is refused
	// 400 before any store is called, and the only two states a caller can express are the two
	// this field can carry. Recorded rather than fixed, because a `*string` here would add a
	// tri-state to model a value the schema forbids.
	DaemonProjectID string
}

const checkoutColumns = `"id", "projectId", "machineId", "path", "daemonProjectId", "createdAt"`

func scanCheckout(row interface{ Scan(...any) error }) (Checkout, error) {
	var checkout Checkout
	err := row.Scan(&checkout.ID, &checkout.ProjectID, &checkout.MachineID, &checkout.Path,
		&checkout.DaemonProjectID, &checkout.CreatedAt)
	return checkout, err
}

// --- reads ----------------------------------------------------------------------------------

// FindCheckout reads one checkout by id.
func (r *Repository) FindCheckout(ctx context.Context, checkoutID string) (Checkout, error) {
	checkout, err := scanCheckout(r.reader.QueryRowContext(ctx,
		`SELECT `+checkoutColumns+` FROM public."ProjectCheckout" WHERE "id" = $1`, checkoutID))
	if errors.Is(err, sql.ErrNoRows) {
		return Checkout{}, fmt.Errorf("%w: no checkout %q", ErrNotFound, checkoutID)
	}
	if err != nil {
		return Checkout{}, fmt.Errorf("org: reading a checkout: %w", err)
	}
	return checkout, nil
}

// FindCheckout reads one checkout **on the write transaction**.
//
// `DELETE /checkouts/{id}` resolves its authorization from the checkout's `projectId`, so this read
// is the request's own statement of what it is about to delete. Reading it on another connection
// would let the row be re-pointed at a different project between the check and the delete, which is
// the same class of race the project-member reads take `FOR UPDATE` for -- except that here the
// DELETE itself is guarded by id, so a lock buys nothing the atomic `DELETE ... RETURNING` does not
// already provide.
func (s *Session) FindCheckout(ctx context.Context, checkoutID string) (Checkout, error) {
	checkout, err := scanCheckout(s.tx.QueryRowContext(ctx,
		`SELECT `+checkoutColumns+` FROM public."ProjectCheckout" WHERE "id" = $1`, checkoutID))
	if errors.Is(err, sql.ErrNoRows) {
		return Checkout{}, fmt.Errorf("%w: no checkout %q", ErrNotFound, checkoutID)
	}
	if err != nil {
		return Checkout{}, fmt.Errorf("org: reading a checkout: %w", err)
	}
	return checkout, nil
}

// ListCheckoutsForProject lists a project's checkouts, oldest first.
func (r *Repository) ListCheckoutsForProject(ctx context.Context, projectID string) ([]Checkout, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT `+checkoutColumns+` FROM public."ProjectCheckout"
		  WHERE "projectId" = $1 ORDER BY "createdAt" ASC`, projectID)
	if err != nil {
		return nil, fmt.Errorf("org: listing a project's checkouts: %w", err)
	}
	var out []Checkout
	for rows.Next() {
		checkout, err := scanCheckout(rows)
		if err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("org: reading a checkout: %w", err)
		}
		out = append(out, checkout)
	}
	if err := closeRows(rows); err != nil {
		return nil, fmt.Errorf("org: listing a project's checkouts: %w", err)
	}
	return out, nil
}

// ListCheckoutsForUser lists every checkout in every workspace the user belongs to.
//
// The membership join is the authorization, not a filter applied afterwards: this is the whole of
// `GET /checkouts`'s scoping (`store-prisma.ts:1871`), and a version that listed checkouts and
// then filtered in Go would be one forgotten `continue` away from serving another tenant's paths.
// One query for all of it, including the project name and workspace the response carries.
func (r *Repository) ListCheckoutsForUser(ctx context.Context, userID string) ([]UserCheckout, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT `+prefixed("c", checkoutColumns)+`, p."name", p."workspaceId"
		   FROM public."ProjectCheckout" c
		   JOIN public."WorkspaceProject" p ON p."id" = c."projectId"
		   JOIN public."WorkspaceMember" m
		     ON m."workspaceId" = p."workspaceId" AND m."userId" = $1
		  ORDER BY c."createdAt" ASC`, userID)
	if err != nil {
		return nil, fmt.Errorf("org: listing a user's checkouts: %w", err)
	}
	var out []UserCheckout
	for rows.Next() {
		var row UserCheckout
		if err := rows.Scan(&row.Checkout.ID, &row.Checkout.ProjectID, &row.Checkout.MachineID,
			&row.Checkout.Path, &row.Checkout.DaemonProjectID, &row.Checkout.CreatedAt,
			&row.ProjectName, &row.WorkspaceID); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("org: reading a checkout: %w", err)
		}
		out = append(out, row)
	}
	if err := closeRows(rows); err != nil {
		return nil, fmt.Errorf("org: listing a user's checkouts: %w", err)
	}
	return out, nil
}

// --- writes ---------------------------------------------------------------------------------

// CreateCheckout inserts a checkout, **refusing unless the machine and the project agree on a
// workspace**.
//
// # This containment is the reason this package exists as its own slice
//
// `createCheckout` (`store-prisma.ts:1848`) inserts whatever it is handed. The rule -- "the
// machine must be in the project's workspace" -- lives at `app.ts:1253`, in the handler, and the
// authorization matrix §B.3 "Twelfth" names it one of three store methods that look complete and
// are not. Attaching a checkout to a machine in another workspace is how a session started on
// that machine becomes visible to the wrong tenant.
//
// So the predicate is in the INSERT, in the same statement, which also makes it atomic against a
// concurrent `setMachineWorkspace`: a read-then-insert could be moved out from under by the
// workspace changing between the check and the write.
//
// # `JOIN ... ON m."workspaceId" = p."workspaceId"` is doing the NULL work
//
// A machine in **no** workspace has `workspaceId IS NULL`, and SQL's `NULL = NULL` is not true, so
// the join finds nothing and the insert is refused. That is the case a Go-side comparison of two
// nullable strings gets wrong -- two absent values compare equal in Go, so a loose machine would
// attach to any project whose workspace was also somehow absent. The relay's
// `machine.workspaceId !== project.workspaceId` gets it right by accident, since `undefined` never
// equals a string.
//
// Returns ErrScopeMismatch when the pairing cannot be proven -- which covers a machine in another
// workspace, a machine in none, a machine that does not exist, and a project that does not exist.
// One answer for four causes, deliberately: the caller has already been proven a writer on the
// project, so distinguishing them costs a round trip and tells a prober which ids are real.
//
// # And ErrCheckoutFolderHeld when another project already holds the folder
//
// Migration 00006 puts a partial unique index on `daemonProjectId`, which is the one-folder-one-
// project rule made enforceable (#368). `ON CONFLICT ... DO NOTHING` rather than letting the
// constraint fire, for the reason accounts.CreateDevice sets out at length: a raised 23505 aborts
// the transaction, so nothing further can be read on it -- and reading is exactly what this needs
// to do next, because the useful refusal names the holder. `DO NOTHING` waits for a concurrent
// inserter to finish, inserts nothing, returns no row, and leaves the transaction usable.
//
// The conflict target is named (`("daemonProjectId") WHERE ... IS NOT NULL`, which is how Postgres
// infers a partial index) rather than left bare, so a violation of some *other* unique index on
// this table still surfaces as an error instead of being silently swallowed as "already held".
func (s *Session) CreateCheckout(ctx context.Context, checkout NewCheckout) (Checkout, error) {
	id, err := cuid.New()
	if err != nil {
		return Checkout{}, fmt.Errorf("org: minting a checkout id: %w", err)
	}
	var daemonProjectID any
	if checkout.DaemonProjectID != "" {
		daemonProjectID = checkout.DaemonProjectID
	}
	created, err := scanCheckout(s.tx.QueryRowContext(ctx,
		`INSERT INTO public."ProjectCheckout" ("id", "projectId", "machineId", "path", "daemonProjectId")
		 SELECT $1, p."id", m."id", $4, $5
		   FROM public."WorkspaceProject" p
		   JOIN public."Machine" m ON m."workspaceId" = p."workspaceId"
		  WHERE p."id" = $2 AND m."id" = $3
		 ON CONFLICT ("daemonProjectId") WHERE "daemonProjectId" IS NOT NULL DO NOTHING
		 RETURNING `+checkoutColumns,
		id, checkout.ProjectID, checkout.MachineID, checkout.Path, daemonProjectID))
	if errors.Is(err, sql.ErrNoRows) {
		// Two causes now reach here and they answer differently, so which one it was has to be
		// asked rather than assumed.
		return Checkout{}, s.explainUninsertedCheckout(ctx, checkout)
	}
	if err != nil {
		// Defence in depth, the shape CreateMachine uses: if the conflict target is ever narrowed
		// or the index renamed out from under the clause above, a raised violation still arrives as
		// the answer the route promises rather than as a 500. It cannot carry the holder -- the
		// transaction is aborted by the time this runs and no further read is possible on it.
		if isUniqueViolation(err, checkoutDaemonProjectIndex) {
			return Checkout{}, &CheckoutHeldError{DaemonProjectID: checkout.DaemonProjectID}
		}
		return Checkout{}, fmt.Errorf("org: creating a checkout: %w", err)
	}
	return created, nil
}

// explainUninsertedCheckout says why CreateCheckout's INSERT returned no row.
//
// Only two things can produce that: the `SELECT` found no `(project, machine)` pair sharing a
// workspace, or `ON CONFLICT DO NOTHING` skipped the row. A checkout with no `daemonProjectId`
// cannot hit the second -- the index does not cover NULLs -- so that case needs no query at all.
//
// # Ordering: look for a holder first, ErrScopeMismatch second
//
// Not the other way around. `DO NOTHING` skips on a conflict with a row that *committed* while this
// transaction was open, and under READ COMMITTED the following statement takes a fresh snapshot and
// sees it -- so "a holder exists" is the more specific and better-evidenced finding of the two, and
// worth preferring when both hold.
//
// The scope re-read is a *classification* of a failure, not part of the write's predicate: the
// INSERT still carries the containment in its own statement, so nothing here weakens the atomicity
// CreateCheckout's doc comment claims. If the pairing were invalidated concurrently between the two
// statements the only consequence is which refusal is reported, because nothing was written either
// way.
func (s *Session) explainUninsertedCheckout(ctx context.Context, checkout NewCheckout) error {
	scopeMismatch := fmt.Errorf("%w: machine %q is not in project %q's workspace",
		ErrScopeMismatch, checkout.MachineID, checkout.ProjectID)
	if checkout.DaemonProjectID == "" {
		return scopeMismatch
	}

	held := &CheckoutHeldError{DaemonProjectID: checkout.DaemonProjectID}
	// One statement for both halves: does a checkout name this daemon project, and is its project
	// in the same workspace as the one the caller asked for. `sameWorkspace` is computed in SQL
	// because both `workspaceId` columns are NOT NULL there and a Go comparison of the two would be
	// the shape that reads two absent values as equal -- see this method's neighbour above.
	var holderID, holderProject, holderName string
	var sameWorkspace bool
	err := s.tx.QueryRowContext(ctx,
		`SELECT held."id", held."projectId", holder."name",
		        (holder."workspaceId" = asked."workspaceId") AS same_workspace
		   FROM public."ProjectCheckout" held
		   JOIN public."WorkspaceProject" holder ON holder."id" = held."projectId"
		   JOIN public."WorkspaceProject" asked ON asked."id" = $2
		  WHERE held."daemonProjectId" = $1`,
		checkout.DaemonProjectID, checkout.ProjectID,
	).Scan(&holderID, &holderProject, &holderName, &sameWorkspace)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		// Nothing holds it and it was not inserted, so the pairing is what refused it. (A holder
		// inserted by a transaction that has not committed is invisible here and lands in this
		// branch; it cannot, because `DO NOTHING` waited for that transaction to finish before
		// skipping.)
		return scopeMismatch
	case err != nil:
		return fmt.Errorf("org: reading the checkout that holds a daemon project: %w", err)
	}
	if sameWorkspace {
		held.CheckoutID, held.ProjectID, held.ProjectName = holderID, holderProject, holderName
	}
	return held
}

// DeleteCheckout removes a checkout and returns the row as it was.
//
// The row rather than a boolean because the route emits an `org checkout.deleted` event naming the
// project it belonged to, and by then the row is gone. `DELETE ... RETURNING` makes the read and
// the delete one statement, where `store-prisma.ts:1899` is a find inside a transaction followed
// by a delete.
//
// Reports ErrNotFound when there is no such checkout, which is the route's 401.
func (s *Session) DeleteCheckout(ctx context.Context, checkoutID string) (Checkout, error) {
	deleted, err := scanCheckout(s.tx.QueryRowContext(ctx,
		`DELETE FROM public."ProjectCheckout" WHERE "id" = $1 RETURNING `+checkoutColumns, checkoutID))
	if errors.Is(err, sql.ErrNoRows) {
		return Checkout{}, fmt.Errorf("%w: no checkout %q", ErrNotFound, checkoutID)
	}
	if err != nil {
		return Checkout{}, fmt.Errorf("org: deleting a checkout: %w", err)
	}
	return deleted, nil
}

// SetCheckoutDaemonProjectID records which of the daemon's own projects this checkout maps onto.
//
// The second writer of `daemonProjectId`, and so the second way to breach migration 00006's index:
// pointing this checkout at a daemon project another checkout already names is the same collision
// CreateCheckout answers, arrived at by UPDATE. Mapped to the same sentinel rather than left to
// become a 500 -- the two writers of one column reporting one violation two ways is how a route
// wired up later inherits a bug that was already fixed next door.
//
// Unnamed, unlike CreateCheckout's: a raised 23505 aborts the transaction, so no holder can be read
// afterwards. There is no `ON CONFLICT` here to keep it alive, because no route reaches this method
// today and inventing the recovery path for a caller that does not exist would be guessing at what
// it wants.
func (s *Session) SetCheckoutDaemonProjectID(ctx context.Context, checkoutID, daemonProjectID string) (Checkout, error) {
	updated, err := scanCheckout(s.tx.QueryRowContext(ctx,
		`UPDATE public."ProjectCheckout" SET "daemonProjectId" = $2 WHERE "id" = $1
		 RETURNING `+checkoutColumns, checkoutID, daemonProjectID))
	if errors.Is(err, sql.ErrNoRows) {
		return Checkout{}, fmt.Errorf("%w: no checkout %q", ErrNotFound, checkoutID)
	}
	if err != nil {
		if isUniqueViolation(err, checkoutDaemonProjectIndex) {
			return Checkout{}, &CheckoutHeldError{DaemonProjectID: daemonProjectID}
		}
		return Checkout{}, fmt.Errorf("org: setting a checkout's daemon project id: %w", err)
	}
	return updated, nil
}
