package org

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/cuid"
)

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
		 RETURNING `+checkoutColumns,
		id, checkout.ProjectID, checkout.MachineID, checkout.Path, daemonProjectID))
	if errors.Is(err, sql.ErrNoRows) {
		return Checkout{}, fmt.Errorf("%w: machine %q is not in project %q's workspace",
			ErrScopeMismatch, checkout.MachineID, checkout.ProjectID)
	}
	if err != nil {
		return Checkout{}, fmt.Errorf("org: creating a checkout: %w", err)
	}
	return created, nil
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
func (s *Session) SetCheckoutDaemonProjectID(ctx context.Context, checkoutID, daemonProjectID string) (Checkout, error) {
	updated, err := scanCheckout(s.tx.QueryRowContext(ctx,
		`UPDATE public."ProjectCheckout" SET "daemonProjectId" = $2 WHERE "id" = $1
		 RETURNING `+checkoutColumns, checkoutID, daemonProjectID))
	if errors.Is(err, sql.ErrNoRows) {
		return Checkout{}, fmt.Errorf("%w: no checkout %q", ErrNotFound, checkoutID)
	}
	if err != nil {
		return Checkout{}, fmt.Errorf("org: setting a checkout's daemon project id: %w", err)
	}
	return updated, nil
}
