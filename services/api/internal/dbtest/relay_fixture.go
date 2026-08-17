package dbtest

import (
	"testing"
)

// CreateRelayTables brings the database to the migration head (migrate.go), which is where
// `public."Machine"`, `"MachineFence"`, `"Share"`, `"Session"`, `"WorkspaceProject"`,
// `"WorkspaceProjectMember"` and `"KeyGrant"` come from.
func CreateRelayTables(t *testing.T, dsn string) {
	t.Helper()
	migrateToHead(t, dsn)
}

// SeedMachine inserts one machine. An empty workspaceID stores NULL, which is what a personal
// machine shared directly looks like -- and which the lattice must not confuse with membership
// of a workspace named "".
func SeedMachine(t *testing.T, dsn, id, publicKey, name, ownerUserID, workspaceID string) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."Machine" ("id", "publicKey", "name", "ownerUserId", "workspaceId")
		 VALUES ($1, $2, $3, $4, $5)`,
		"seed a machine", id, publicKey, name, ownerUserID, nullable(workspaceID))
}

// SeedShare grants a user an explicit share on a machine. `role` is free text in the schema, so
// a test can seed one the vocabulary does not contain.
func SeedShare(t *testing.T, dsn, machineID, userID, role string) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."Share" ("machineId", "userId", "role") VALUES ($1, $2, $3)`,
		"seed a share", machineID, userID, role)
}

// SeedSession inserts one session. An empty projectID stores NULL.
func SeedSession(t *testing.T, dsn, id, machineID, projectID string) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."Session" ("id", "machineId", "projectId", "status", "encryptedMeta", "updatedAt")
		 VALUES ($1, $2, $3, 'running', 'blob', CURRENT_TIMESTAMP)`,
		"seed a session", id, machineID, nullable(projectID))
}

// SeedWorkspaceProject inserts one project.
func SeedWorkspaceProject(t *testing.T, dsn, id, workspaceID, name string) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."WorkspaceProject" ("id", "workspaceId", "name") VALUES ($1, $2, $3)`,
		"seed a workspace project", id, workspaceID, name)
}

// SeedProjectMember grants a user a role in a project.
func SeedProjectMember(t *testing.T, dsn, projectID, userID, role string) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."WorkspaceProjectMember" ("projectId", "userId", "role") VALUES ($1, $2, $3)`,
		"seed a project member", projectID, userID, role)
}

// MoveMachineToWorkspace reassigns a machine, which is the state `POST /projects/:id/checkouts`
// refuses and `DELETE /checkouts/:id` deliberately does not: a checkout whose machine has left the
// project's workspace must still be removable by the project that owns it.
func MoveMachineToWorkspace(t *testing.T, dsn, machineID, workspaceID string) {
	t.Helper()
	execFixture(t, dsn,
		`UPDATE public."Machine" SET "workspaceId" = $2 WHERE "id" = $1`,
		"move a machine to another workspace", machineID, nullable(workspaceID))
}
