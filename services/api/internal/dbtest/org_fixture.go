package dbtest

import (
	"testing"
	"time"
)

// The org tables' remaining seeders: `ProjectCheckout`, `AuthKey` and `WorkspaceInvite`.
//
// `CreateRelayTables` (relay_fixture.go) already brings the database to migration head, which is
// where all three come from, so there is no Create*Tables helper here -- only the rows.
// `Workspace` and `WorkspaceMember` are seeded by recovery_fixture.go and `WorkspaceProject` /
// `WorkspaceProjectMember` by relay_fixture.go, each beside the suite that was the first to need
// them; they are not repeated here.
//
// Every seeder takes the values it writes rather than defaulting them, including the ones a route
// would never send: a credential-precondition test needs an auth key that is *already* revoked,
// expired, or spent, and a helper that could only produce valid rows could not express the states
// those rules exist to refuse.

// SeedCheckout inserts one project checkout. An empty daemonProjectID stores NULL, which is what
// a checkout looks like before the daemon has reported the project it mapped it onto.
func SeedCheckout(t *testing.T, dsn, id, projectID, machineID, path, daemonProjectID string) {
	t.Helper()
	/*
		`workspaceId` is *derived from the project*, not passed in, which keeps every caller of this
		helper unchanged and -- more usefully -- makes it impossible for a fixture to seed the
		disagreement the composite foreign key exists to forbid (00008). A test that wants that
		disagreement has to write the INSERT itself, which is the right amount of friction for
		something the schema says cannot happen.
	*/
	execFixture(t, dsn,
		`INSERT INTO public."ProjectCheckout" ("id", "projectId", "machineId", "path", "daemonProjectId", "workspaceId")
		 SELECT $1, $2, $3, $4, $5, p."workspaceId"
		   FROM public."WorkspaceProject" p
		  WHERE p."id" = $2`,
		"seed a checkout", id, projectID, machineID, path, nullable(daemonProjectID))
}

// SeedAuthKey inserts one workspace auth key in whatever state a test needs.
//
// `uses`, `maxUses`, `expiresAt` and `revokedAt` are all parameters because the redemption rule is
// a function of exactly those four, and a helper that only produced live keys could not test the
// three ways one stops being redeemable.
func SeedAuthKey(t *testing.T, dsn, id, tokenHash, workspaceID, createdByUserID, role, name string,
	maxUses, uses int, expiresAt time.Time, revokedAt *time.Time,
) {
	t.Helper()
	var revoked any
	if revokedAt != nil {
		revoked = revokedAt.UTC()
	}
	execFixture(t, dsn,
		`INSERT INTO public."AuthKey"
		   ("id", "tokenHash", "workspaceId", "createdByUserId", "role", "name",
		    "maxUses", "uses", "expiresAt", "revokedAt")
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
		"seed an auth key",
		id, tokenHash, workspaceID, createdByUserID, role, name,
		maxUses, uses, expiresAt.UTC(), revoked)
}

// SeedWorkspaceInvite inserts one workspace invite. An empty usedByUserID stores NULL, which is
// the whole of "not yet redeemed".
func SeedWorkspaceInvite(t *testing.T, dsn, code, workspaceID, role, createdByUserID string,
	expiresAt time.Time, usedByUserID string,
) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."WorkspaceInvite"
		   ("code", "workspaceId", "role", "createdByUserId", "expiresAt", "usedByUserId")
		 VALUES ($1, $2, $3, $4, $5, $6)`,
		"seed a workspace invite",
		code, workspaceID, role, createdByUserID, expiresAt.UTC(), nullable(usedByUserID))
}
