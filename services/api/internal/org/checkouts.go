package org

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/cuid"
)

// checkoutDaemonProjectIndex is the partial unique index migration 00006 creates:
// one checkout per `daemonProjectId`, over the rows where it is not NULL.
//
// Named here because the store maps a violation of *this* index onto CheckoutHeldError, and a
// 23505 from any other index on the table must keep arriving as a 500. See isUniqueViolation.
const checkoutDaemonProjectIndex = "ProjectCheckout_daemonProjectId_workspaceId_key"

// checkoutPathWorkspaceIndex is the per-workspace path unique index migration 00027 creates
// (#203 §C): one checkout per `("machineId", "path", "workspaceId")`.
const checkoutPathWorkspaceIndex = "ProjectCheckout_machineId_path_workspaceId_key"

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
//
// # The refusal itself still says "something holds this", and that is deliberate
//
// Codex review called this an existence oracle: a caller who gets the bare conflict has learnt that
// *some* checkout names that `daemonProjectId`, outside their own workspace. True, and kept, for
// three reasons.
//
//   - **The key is unguessable.** A `daemonProjectId` is a cuid minted by a daemon, so probing it
//     means guessing a 25-character id. That is not the shape of the oracles §C-8 conceals, where a
//     prober plausibly holds ids collected from another context.
//   - **The caller already reads that machine.** The route requires `canRead` on the machine whose
//     daemon minted the id, and the id names a folder on that machine. The fact disclosed is about a
//     folder on a machine they can see, not about another tenant's project.
//   - **Every quieter answer is a false one.** There is no truthful cheaper reply: 200 would claim a
//     write that did not happen, `400 machine not in this workspace` would deny containment that
//     holds, and a uniform 401 would conceal from a caller already proven a writer -- and would
//     leave someone whose own machine holds the folder with no way to find out why.
//
// If cross-tenant *existence* of a checkout ever becomes confidential in its own right, this is the
// paragraph to revisit, and the fix is at the route rather than here.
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
	subject := fmt.Sprintf("daemon project %q", e.DaemonProjectID)
	if e.DaemonProjectID == "" {
		subject = "folder"
	}
	if e.Named() {
		return fmt.Sprintf("%s: %s is checkout %q of project %q",
			ErrCheckoutFolderHeld.Error(), subject, e.CheckoutID, e.ProjectID)
	}
	return fmt.Sprintf("%s: %s, held outside this workspace",
		ErrCheckoutFolderHeld.Error(), subject)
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

// CheckoutPathCollision is one `(machineId, path, workspaceId)` tuple that already has more than
// one `ProjectCheckout` row — left untouched by migration 00027 so operators can decide which row
// to keep, and reported on every `cadre-api` startup (#203 §C).
type CheckoutPathCollision struct {
	MachineID   string
	Path        string
	WorkspaceID string
	CheckoutIDs []string
}

// CheckoutPathCollisions lists every `(machineId, path, workspaceId)` group with more than one
// checkout row, ordered deterministically for startup preflight diagnostics (#203 §C).
func (r *Repository) CheckoutPathCollisions(ctx context.Context) ([]CheckoutPathCollision, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT "machineId", "path", "workspaceId", "id"
		   FROM public."ProjectCheckout" c
		  WHERE EXISTS (
		    SELECT 1
		      FROM public."ProjectCheckout" o
		     WHERE o."id" <> c."id"
		       AND o."machineId" = c."machineId"
		       AND o."path" = c."path"
		       AND o."workspaceId" = c."workspaceId"
		  )
		  ORDER BY "workspaceId" ASC, "machineId" ASC, "path" ASC, "createdAt" ASC, "id" ASC`)
	if err != nil {
		return nil, fmt.Errorf("org: checking for duplicate checkout paths: %w", err)
	}
	var out []CheckoutPathCollision
	for rows.Next() {
		var machineID, path, workspaceID, id string
		if err := rows.Scan(&machineID, &path, &workspaceID, &id); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("org: reading a duplicate checkout path: %w", err)
		}
		if n := len(out); n > 0 &&
			out[n-1].MachineID == machineID &&
			out[n-1].Path == path &&
			out[n-1].WorkspaceID == workspaceID {
			out[n-1].CheckoutIDs = append(out[n-1].CheckoutIDs, id)
			continue
		}
		out = append(out, CheckoutPathCollision{
			MachineID:   machineID,
			Path:        path,
			WorkspaceID: workspaceID,
			CheckoutIDs: []string{id},
		})
	}
	if err := closeRows(rows); err != nil {
		return nil, fmt.Errorf("org: checking for duplicate checkout paths: %w", err)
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

	// Guard `(machineId, path, workspaceId)` before the INSERT (#203 §C). This catches:
	//  - duplicates with NULL or differing `daemonProjectId` (which the ON CONFLICT target below
	//    cannot match in the same statement), and
	//  - pre-existing excluded collision groups left by migration 00027 until resolved.
	// Scoped by `m."workspaceId" = asked."workspaceId"` so a scope mismatch never leaks a holder.
	var holderID, holderProject, holderName string
	err = s.tx.QueryRowContext(ctx,
		`SELECT held."id", held."projectId", holder."name"
		   FROM public."WorkspaceProject" asked
		   JOIN public."Machine" m ON m."workspaceId" = asked."workspaceId"
		   JOIN public."ProjectCheckout" held
		     ON held."machineId" = m."id"
		    AND held."path" = $3
		    AND held."workspaceId" = asked."workspaceId"
		   JOIN public."WorkspaceProject" holder ON holder."id" = held."projectId"
		  WHERE asked."id" = $1 AND m."id" = $2
		  ORDER BY held."createdAt" ASC, held."id" ASC
		  LIMIT 1`,
		checkout.ProjectID, checkout.MachineID, checkout.Path,
	).Scan(&holderID, &holderProject, &holderName)
	if err == nil {
		return Checkout{}, &CheckoutHeldError{
			DaemonProjectID: checkout.DaemonProjectID,
			CheckoutID:      holderID,
			ProjectID:       holderProject,
			ProjectName:     holderName,
		}
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return Checkout{}, fmt.Errorf("org: checking for an existing checkout on this path: %w", err)
	}

	created, err := scanCheckout(s.tx.QueryRowContext(ctx,
		`INSERT INTO public."ProjectCheckout" ("id", "projectId", "machineId", "path", "daemonProjectId", "workspaceId")
		 SELECT $1, p."id", m."id", $4, $5, p."workspaceId"
		   FROM public."WorkspaceProject" p
		   JOIN public."Machine" m ON m."workspaceId" = p."workspaceId"
		  WHERE p."id" = $2 AND m."id" = $3
		 ON CONFLICT ("daemonProjectId", "workspaceId") WHERE "daemonProjectId" IS NOT NULL DO NOTHING
		 RETURNING `+checkoutColumns,
		id, checkout.ProjectID, checkout.MachineID, checkout.Path, daemonProjectID))
	if errors.Is(err, sql.ErrNoRows) {
		// Two causes now reach here and they answer differently, so which one it was has to be
		// asked rather than assumed.
		return Checkout{}, s.explainUninsertedCheckout(ctx, checkout)
	}
	if err != nil {
		// Defence in depth, the shape CreateMachine uses: if a concurrent insert wins the race on
		// either unique index, a raised violation still arrives as the answer the route promises
		// rather than as a 500.
		if isUniqueViolation(err, checkoutDaemonProjectIndex) || isUniqueViolation(err, checkoutPathWorkspaceIndex) {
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
// # It asks about the pairing, rather than inferring it from the holder's absence
//
// An earlier draft looked for a holder and read "no holder" as "the pairing refused it". That is
// wrong under READ COMMITTED, and Codex review found it: `DO NOTHING` waits for the conflicting
// transaction to finish, but it takes **no lock on the row that beat it**, so the holder can be
// deleted or re-pointed between the skip and the diagnostic read. The insert would then be
// reported as `400 machine not in this workspace` for a machine squarely in it.
//
// So the pairing is the question asked, and the holder is only looked up to decorate the answer:
//
//  1. The pairing does not hold -> ErrScopeMismatch. Present tense and true.
//  2. The pairing holds and nothing was inserted -> the conflict is the only remaining cause, so
//     ErrCheckoutFolderHeld, named if a holder is still there to name and bare if it has since gone.
//
// **The residue, stated rather than hidden.** If the pairing was invalid at insert time and became
// valid before step 1 -- a concurrent `setMachineWorkspace` landing in that window -- this reports a
// conflict where the cause was scope. Nothing was written either way, so the cost is which refusal
// the caller reads, and the caller's retry gets the right answer. The window is also strictly
// narrower than the one it replaces, and it errs towards the answer that resolves itself.
//
// None of this weakens the write: the INSERT still carries the containment predicate in its own
// statement, and everything here runs only after that statement wrote nothing.
func (s *Session) explainUninsertedCheckout(ctx context.Context, checkout NewCheckout) error {
	scopeMismatch := fmt.Errorf("%w: machine %q is not in project %q's workspace",
		ErrScopeMismatch, checkout.MachineID, checkout.ProjectID)
	if checkout.DaemonProjectID == "" {
		return scopeMismatch
	}

	// The INSERT's own `FROM ... JOIN ... WHERE`, asked as a question. `EXISTS` rather than a row
	// count because one row is the most it can yield: both sides are matched on a primary key.
	var pairingHolds bool
	if err := s.tx.QueryRowContext(ctx,
		`SELECT EXISTS (
		   SELECT 1 FROM public."WorkspaceProject" p
		     JOIN public."Machine" m ON m."workspaceId" = p."workspaceId"
		    WHERE p."id" = $1 AND m."id" = $2)`,
		checkout.ProjectID, checkout.MachineID,
	).Scan(&pairingHolds); err != nil {
		return fmt.Errorf("org: re-reading a refused checkout's scope: %w", err)
	}
	if !pairingHolds {
		return scopeMismatch
	}

	held := &CheckoutHeldError{DaemonProjectID: checkout.DaemonProjectID}
	/*
		Who holds this folder **in the workspace that was asked about**.

		The `same_workspace` column this query used to compute is gone with 00008: the unique index
		is now `("daemonProjectId", "workspaceId")`, so a checkout elsewhere cannot refuse this one
		and a cross-workspace holder is no longer a state the caller can reach. Scoping the lookup is
		not tidiness -- unscoped it would match a holder in another workspace, which is now a
		perfectly legal row, and `QueryRow` would name it as the reason this insert failed.
	*/
	var holderID, holderProject, holderName string
	err := s.tx.QueryRowContext(ctx,
		`SELECT held."id", held."projectId", holder."name"
		   FROM public."ProjectCheckout" held
		   JOIN public."WorkspaceProject" holder ON holder."id" = held."projectId"
		   JOIN public."WorkspaceProject" asked ON asked."id" = $2
		  WHERE held."daemonProjectId" = $1
		    AND held."workspaceId" = asked."workspaceId"`,
		checkout.DaemonProjectID, checkout.ProjectID,
	).Scan(&holderID, &holderProject, &holderName)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		// The holder was deleted or re-pointed between the skip and this read. Still a conflict --
		// step 1 already established that scope was not the cause -- so it is reported as one,
		// without a name. The client's move offer needs a holder and will not get one.
		return held
	case err != nil:
		return fmt.Errorf("org: reading the checkout that holds a daemon project: %w", err)
	}
	held.CheckoutID, held.ProjectID, held.ProjectName = holderID, holderProject, holderName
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
// The second writer of `daemonProjectId`, and so the second way to breach the index (00006, narrowed
// to one workspace by 00008):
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
