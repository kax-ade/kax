package org

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
)

// seedDoomedAccount builds an account that touches every table an account can: its own
// credentials and recovery material, a workspace only it uses (with a project, checkout, invite,
// auth key, machine, session, fence, share, key grant, mention and archive), and a workspace it
// shares with another user, where it is a member, holds grants on the other user's machine, and
// appears in the other user's history.
func seedDoomedAccount(t *testing.T, dsn string) {
	t.Helper()
	future := time.Now().Add(time.Hour)
	exec := func(statement string, args ...any) {
		t.Helper()
		if _, err := fixtureConn(t, dsn).ExecContext(context.Background(), statement, args...); err != nil {
			t.Fatalf("seed (%s): %v", statement, err)
		}
	}

	// The account and a bystander.
	dbtest.SeedUser(t, dsn, "u-doomed", "Doomed", "doomed@example.com")
	dbtest.SeedUserAvatar(t, dsn, "u-doomed", []byte{1, 2, 3}, "image/png", "v1")
	dbtest.SeedUser(t, dsn, "u-other", "Other", "other@example.com")
	dbtest.SeedDevice(t, dsn, "d-doomed-1", "u-doomed", "pk-d1", "cli", "laptop", false)
	dbtest.SeedDevice(t, dsn, "d-doomed-2", "u-doomed", "pk-d2", "desktop", "old", true)
	dbtest.SeedDevice(t, dsn, "d-other", "u-other", "pk-o", "cli", "other", false)
	dbtest.SeedRefreshToken(t, dsn, "rt-doomed", "u-doomed", "d-doomed-1", future, false)
	dbtest.SeedRefreshToken(t, dsn, "rt-other", "u-other", "d-other", future, false)
	dbtest.SeedEmailVerification(t, dsn, "ev-doomed", "u-doomed", future, time.Time{})
	dbtest.SeedDeviceAuthRequest(t, dsn, "dar-doomed", "dch", "ABCDEFGH", "approved", "cli", "pk-new", "u-doomed", future)
	dbtest.SeedUserRootWrap(t, dsn, "u-doomed", "password", "wrap")
	dbtest.SeedUserRecoveryWrap(t, dsn, "u-doomed", "d-doomed-1", "boxed", "nonce", "spk")
	// Its recovery, guarded by the bystander; and the bystander's recovery, guarded by it.
	dbtest.SeedRecoveryShare(t, dsn, "rs-of-doomed", "u-doomed", "d-other", 1, 1, "s", "n", "p", time.Now())
	dbtest.SeedRecoveryShare(t, dsn, "rs-held-by-doomed", "u-other", "d-doomed-1", 1, 1, "s", "n", "p", time.Now())

	// A workspace only it uses.
	dbtest.SeedWorkspace(t, dsn, "w-solo", "Solo")
	dbtest.SeedWorkspaceMember(t, dsn, "w-solo", "u-doomed", "owner")
	dbtest.SeedWorkspaceProject(t, dsn, "p-solo", "w-solo", "Solo project")
	dbtest.SeedProjectMember(t, dsn, "p-solo", "u-doomed", "owner")
	dbtest.SeedMachine(t, dsn, "m-doomed", "pk-m", "doomed-box", "u-doomed", "w-solo")
	dbtest.SeedSession(t, dsn, "s-doomed", "m-doomed", "p-solo")
	dbtest.SeedCheckout(t, dsn, "c-doomed", "p-solo", "m-doomed", "/src", "dp-1")
	dbtest.SeedMachineFence(t, dsn, "m-doomed", 1, "writer")
	dbtest.SeedMachineRolePolicy(t, dsn, "m-doomed", "member", "read")
	dbtest.SeedShare(t, dsn, "m-doomed", "u-other", "viewer")
	dbtest.SeedKeyGrant(t, dsn, "m-doomed", "session", "s-doomed", "u-other", 1, "b", "n", "p")
	dbtest.SeedAuthKey(t, dsn, "ak-solo", "akh-solo", "w-solo", "u-doomed", "member", "k", 1, 0, future, nil)
	dbtest.SeedWorkspaceInvite(t, dsn, "inv-solo", "w-solo", "member", "u-doomed", future, "")
	exec(`INSERT INTO public."Mention" ("machineId", "sessionId", "userId", count, "lastFromUserId", "lastAt", "updatedAt")
	      VALUES ('m-doomed', 's-doomed', 'u-other', 1, 'u-doomed', now(), now())`)
	exec(`INSERT INTO public."SessionArchive" ("id", "sessionId", "workspaceId", "ownerUserId", vendor, status, "updatedAt", "machineId")
	      VALUES ('a-doomed', 's-doomed', 'w-solo', 'u-doomed', 'claude', 'open', now(), 'm-doomed')`)

	// A workspace it shares: the bystander owns it and a machine in it.
	dbtest.SeedWorkspace(t, dsn, "w-shared", "Shared")
	dbtest.SeedWorkspaceMember(t, dsn, "w-shared", "u-other", "owner")
	dbtest.SeedWorkspaceMember(t, dsn, "w-shared", "u-doomed", "member")
	dbtest.SeedWorkspaceProject(t, dsn, "p-shared", "w-shared", "Shared project")
	dbtest.SeedProjectMember(t, dsn, "p-shared", "u-doomed", "member")
	dbtest.SeedProjectMember(t, dsn, "p-shared", "u-other", "owner")
	dbtest.SeedMachine(t, dsn, "m-other", "pk-mo", "other-box", "u-other", "w-shared")
	dbtest.SeedSession(t, dsn, "s-other", "m-other", "p-shared")
	dbtest.SeedShare(t, dsn, "m-other", "u-doomed", "operator")
	dbtest.SeedKeyGrant(t, dsn, "m-other", "session", "s-other", "u-doomed", 1, "b", "n", "p")
	dbtest.SeedAuthKey(t, dsn, "ak-by-doomed", "akh-2", "w-shared", "u-doomed", "member", "k", 1, 0, future, nil)
	dbtest.SeedWorkspaceInvite(t, dsn, "inv-by-doomed", "w-shared", "member", "u-doomed", future, "")
	dbtest.SeedWorkspaceInvite(t, dsn, "inv-used-by-doomed", "w-shared", "member", "u-other", future, "u-doomed")
	dbtest.SeedOrgRecoveryShare(t, dsn, "ors-doomed", "w-shared", "", "d-doomed-1", 1, 1, "s", "n", "p", time.Now())
	exec(`INSERT INTO public."Mention" ("machineId", "sessionId", "userId", count, "lastFromUserId", "lastAt", "updatedAt")
	      VALUES ('m-other', 's-other', 'u-doomed', 1, 'u-other', now(), now()),
	             ('m-other', 's-other', 'u-other',  1, 'u-doomed', now(), now())`)

	// Bystander rows on the same machines and in the same workspace, which a WHERE that matched
	// too much would take with it.
	dbtest.SeedUser(t, dsn, "u-third", "Third", "third@example.com")
	dbtest.SeedDevice(t, dsn, "d-third", "u-third", "pk-t", "cli", "third", false)
	dbtest.SeedWorkspaceMember(t, dsn, "w-shared", "u-third", "member")
	dbtest.SeedShare(t, dsn, "m-other", "u-third", "viewer")
	dbtest.SeedKeyGrant(t, dsn, "m-other", "session", "s-other", "u-third", 1, "b", "n", "p")
	dbtest.SeedRecoveryShare(t, dsn, "rs-held-by-other", "u-third", "d-other", 1, 1, "s", "n", "p", time.Now())
	dbtest.SeedOrgRecoveryShare(t, dsn, "ors-other", "w-shared", "", "d-other", 1, 1, "s", "n", "p", time.Now())
	dbtest.SeedAuthKey(t, dsn, "ak-by-other", "akh-3", "w-shared", "u-other", "member", "k", 1, 0, future, nil)
	dbtest.SeedWorkspaceInvite(t, dsn, "inv-by-other", "w-shared", "member", "u-other", future, "")
	exec(`INSERT INTO public."SessionArchive" ("id", "sessionId", "workspaceId", "ownerUserId", vendor, status, "updatedAt", "machineId")
	      VALUES ('a-other', 's-other', 'w-shared', 'u-other', 'claude', 'open', now(), 'm-other')`)
}

// TestDeletingAnAccountLeavesNoRowThatBelongsToIt is the property #747 asks for: after the
// deletion, nothing in any table names the account, its devices or its machines -- and the other
// user's workspace, machine and session are untouched.
func TestDeletingAnAccountLeavesNoRowThatBelongsToIt(t *testing.T) {
	f := newFixture(t, "org_delete_account")
	seedDoomedAccount(t, f.dsn)
	store := lifecycle.NewStore(orgTestSchema)

	var report AccountDeletion
	f.write(t, func(ctx context.Context, s *Session) error {
		var err error
		report, err = s.DeleteAccount(ctx, store, "u-doomed", "u-doomed")
		return err
	})

	if report.Devices != 2 || report.Machines != 1 || report.MembershipsRemoved != 2 ||
		len(report.WorkspacesDeleted) != 1 || report.WorkspacesDeleted[0].ID != "w-solo" ||
		report.RecoverySharesHeld != 2 {
		t.Errorf("report %+v, want 2 devices, 1 machine, 2 memberships, 2 recovery shares held, w-solo deleted", report)
	}
	// The fan-out: the other user's machine (reachable by share and through w-shared) must drop the
	// account, and w-shared's remaining members must re-read their membership. Its own machine is
	// not in the list -- it is gone, and its token with it.
	if got := report.Notices.RevokedMachines; len(got) != 1 || got[0] != "m-other" {
		t.Errorf("revoked machines %v, want [m-other]", got)
	}
	if got := report.Notices.ChangedWorkspaces; len(got) != 1 || got[0].WorkspaceID != "w-shared" ||
		len(got[0].UserIDs) != 2 || got[0].UserIDs[0] != "u-other" || got[0].UserIDs[1] != "u-third" {
		t.Errorf("changed workspaces %+v, want w-shared to [u-other u-third]", got)
	}

	gone := map[string]string{
		"the account":             `SELECT count(*) FROM public."User" WHERE "id" = 'u-doomed'`,
		"its devices":             `SELECT count(*) FROM public."Device" WHERE "userId" = 'u-doomed'`,
		"its refresh tokens":      `SELECT count(*) FROM public."RefreshToken" WHERE "userId" = 'u-doomed' OR "deviceId" LIKE 'd-doomed%'`,
		"its verifications":       `SELECT count(*) FROM public."EmailVerification" WHERE "userId" = 'u-doomed'`,
		"its device requests":     `SELECT count(*) FROM public."DeviceAuthRequest" WHERE "userId" = 'u-doomed'`,
		"its root wraps":          `SELECT count(*) FROM public."UserRootWrap" WHERE "userId" = 'u-doomed'`,
		"its recovery wraps":      `SELECT count(*) FROM public."UserRecoveryWrap" WHERE "userId" = 'u-doomed'`,
		"recovery shares":         `SELECT count(*) FROM public."RecoveryShare" WHERE "userId" = 'u-doomed' OR "guardianDeviceId" LIKE 'd-doomed%'`,
		"org recovery shares":     `SELECT count(*) FROM public."OrgRecoveryShare" WHERE "adminDeviceId" LIKE 'd-doomed%'`,
		"its memberships":         `SELECT count(*) FROM public."WorkspaceMember" WHERE "userId" = 'u-doomed'`,
		"its project memberships": `SELECT count(*) FROM public."WorkspaceProjectMember" WHERE "userId" = 'u-doomed'`,
		"its machine":             `SELECT count(*) FROM public."Machine" WHERE "ownerUserId" = 'u-doomed'`,
		"its machine's sessions":  `SELECT count(*) FROM public."Session" WHERE "machineId" = 'm-doomed'`,
		"its machine's checkouts": `SELECT count(*) FROM public."ProjectCheckout" WHERE "machineId" = 'm-doomed'`,
		"its machine's fence":     `SELECT count(*) FROM public."MachineFence" WHERE "machineId" = 'm-doomed'`,
		"its machine's policies":  `SELECT count(*) FROM public."MachineRolePolicy" WHERE "machineId" = 'm-doomed'`,
		"shares":                  `SELECT count(*) FROM public."Share" WHERE "userId" = 'u-doomed' OR "machineId" = 'm-doomed'`,
		"key grants":              `SELECT count(*) FROM public."KeyGrant" WHERE "granteeUserId" = 'u-doomed' OR "machineId" = 'm-doomed'`,
		"mentions":                `SELECT count(*) FROM public."Mention" WHERE "userId" = 'u-doomed' OR "lastFromUserId" = 'u-doomed' OR "machineId" = 'm-doomed'`,
		"auth keys":               `SELECT count(*) FROM public."AuthKey" WHERE "createdByUserId" = 'u-doomed'`,
		"invites":                 `SELECT count(*) FROM public."WorkspaceInvite" WHERE "createdByUserId" = 'u-doomed' OR "usedByUserId" = 'u-doomed'`,
		"archives":                `SELECT count(*) FROM public."SessionArchive" WHERE "ownerUserId" = 'u-doomed'`,
		"the solo workspace":      `SELECT count(*) FROM public."Workspace" WHERE "id" = 'w-solo'`,
		"the solo project":        `SELECT count(*) FROM public."WorkspaceProject" WHERE "workspaceId" = 'w-solo'`,
	}
	for what, query := range gone {
		if n := countRows(t, f.dsn, query); n != 0 {
			t.Errorf("%s: %d row(s) survived the deletion", what, n)
		}
	}

	kept := map[string]string{
		"the bystander":                   `SELECT count(*) FROM public."User" WHERE "id" = 'u-other'`,
		"the bystander's device":          `SELECT count(*) FROM public."Device" WHERE "id" = 'd-other'`,
		"the bystander's token":           `SELECT count(*) FROM public."RefreshToken" WHERE "tokenHash" = 'rt-other'`,
		"the shared workspace":            `SELECT count(*) FROM public."Workspace" WHERE "id" = 'w-shared'`,
		"the bystander's membership":      `SELECT count(*) FROM public."WorkspaceMember" WHERE "userId" = 'u-other'`,
		"the bystander's machine":         `SELECT count(*) FROM public."Machine" WHERE "id" = 'm-other'`,
		"the bystander's session":         `SELECT count(*) FROM public."Session" WHERE "id" = 's-other'`,
		"the redeemed invite (anon.)":     `SELECT count(*) FROM public."WorkspaceInvite" WHERE "code" = 'inv-used-by-doomed' AND "usedByUserId" IS NULL`,
		"the bystander's mention (anon.)": `SELECT count(*) FROM public."Mention" WHERE "userId" = 'u-other' AND "machineId" = 'm-other' AND "lastFromUserId" IS NULL`,
		"a third user's share":            `SELECT count(*) FROM public."Share" WHERE "userId" = 'u-third'`,
		"a third user's key grant":        `SELECT count(*) FROM public."KeyGrant" WHERE "granteeUserId" = 'u-third'`,
		"a third user's membership":       `SELECT count(*) FROM public."WorkspaceMember" WHERE "userId" = 'u-third'`,
		"a recovery share others hold":    `SELECT count(*) FROM public."RecoveryShare" WHERE "id" = 'rs-held-by-other'`,
		"an org share others hold":        `SELECT count(*) FROM public."OrgRecoveryShare" WHERE "id" = 'ors-other'`,
		"an auth key others created":      `SELECT count(*) FROM public."AuthKey" WHERE "id" = 'ak-by-other'`,
		"an invite others created":        `SELECT count(*) FROM public."WorkspaceInvite" WHERE "code" = 'inv-by-other'`,
		"another user's archive":          `SELECT count(*) FROM public."SessionArchive" WHERE "id" = 'a-other'`,
	}
	for what, query := range kept {
		if n := countRows(t, f.dsn, query); n != 1 {
			t.Errorf("%s: %d row(s), want exactly 1 -- deleting one account must not touch another's data", what, n)
		}
	}

	// Every principal it held is revoked: the epoch is what makes a token issued before the
	// deletion stop verifying, and it outlives the rows on purpose.
	for _, principal := range [][2]string{
		{"user", "u-doomed"}, {"device", "d-doomed-1"}, {"device", "d-doomed-2"}, {"machine", "m-doomed"},
	} {
		if n := countRows(t, f.dsn,
			`SELECT count(*) FROM `+orgTestSchema+`.authorization_epoch
			  WHERE principal_kind = $1 AND principal_id = $2 AND epoch >= 1`, principal[0], principal[1]); n != 1 {
			t.Errorf("%s %s was not revoked (no epoch bump)", principal[0], principal[1])
		}
	}
	if n := countRows(t, f.dsn,
		`SELECT count(*) FROM `+orgTestSchema+`.authorization_epoch WHERE principal_id IN ('u-other', 'u-third')`); n != 0 {
		t.Errorf("a bystander's epoch was bumped: deleting one account revoked another")
	}
	// The relay's revocation watcher reads the outbox, not the epoch table: the event has to be there.
	if n := countRows(t, f.dsn,
		`SELECT count(*) FROM `+orgTestSchema+`.lifecycle_event
		  WHERE subject_kind = 'user' AND subject_id = 'u-doomed' AND reason = 'deleted'`); n != 1 {
		t.Errorf("%d user deletion events in the outbox, want 1", n)
	}
}

// TestASoleOwnerOfASharedWorkspaceIsRefusedAndNothingIsDeleted: deleting the only owner of a
// workspace other people use would strand them, so the deletion is refused by name and the
// transaction leaves everything as it was.
func TestASoleOwnerOfASharedWorkspaceIsRefusedAndNothingIsDeleted(t *testing.T) {
	f := newFixture(t, "org_delete_account_sole_owner")
	dbtest.SeedUser(t, f.dsn, "u-owner", "Owner", "owner@example.com")
	dbtest.SeedUser(t, f.dsn, "u-member", "Member", "member@example.com")
	dbtest.SeedDevice(t, f.dsn, "d-owner", "u-owner", "pk", "cli", "x", false)
	dbtest.SeedWorkspace(t, f.dsn, "w-team", "Team")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w-team", "u-owner", "owner")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w-team", "u-member", "member")

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.DeleteAccount(ctx, lifecycle.NewStore(orgTestSchema), "u-owner", "u-owner")
		return err
	})
	var sole *SoleOwnerError
	if !errors.As(err, &sole) || !errors.Is(err, ErrSoleOwner) {
		t.Fatalf("err %v, want a SoleOwnerError", err)
	}
	if len(sole.Workspaces) != 1 || sole.Workspaces[0].ID != "w-team" || sole.Workspaces[0].Name != "Team" {
		t.Fatalf("the refusal names %+v, want w-team/Team", sole.Workspaces)
	}
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."Device" WHERE "userId" = 'u-owner'`); n != 1 {
		t.Fatalf("a refused deletion removed the account's device")
	}

	// With a second owner the same account can go, and only its membership leaves the workspace.
	if _, err := fixtureConn(t, f.dsn).ExecContext(f.ctx,
		`UPDATE public."WorkspaceMember" SET role = 'owner' WHERE "userId" = 'u-member'`); err != nil {
		t.Fatal(err)
	}
	f.write(t, func(ctx context.Context, s *Session) error {
		_, err := s.DeleteAccount(ctx, lifecycle.NewStore(orgTestSchema), "u-owner", "u-owner")
		return err
	})
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."Workspace" WHERE "id" = 'w-team'`); n != 1 {
		t.Fatalf("a workspace with another owner was deleted")
	}
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."User" WHERE "id" = 'u-owner'`); n != 0 {
		t.Fatalf("with another owner in place the account was still not deleted")
	}
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."WorkspaceMember" WHERE "userId" = 'u-member' AND "workspaceId" = 'w-team'`); n != 1 {
		t.Fatalf("the other owner's membership did not survive")
	}
}

// TestAWorkspaceHoldingSomeoneElsesRowsBlocksTheDeletion: the account is the only member left, but
// a former member's machine and archive are still in the workspace. Deleting the workspace would
// destroy (or orphan) them, so the deletion is refused with the reason, where it used to fail
// with a bare error.
func TestAWorkspaceHoldingSomeoneElsesRowsBlocksTheDeletion(t *testing.T) {
	f := newFixture(t, "org_delete_account_in_use")
	dbtest.SeedUser(t, f.dsn, "u-last", "Last", "last@example.com")
	dbtest.SeedUser(t, f.dsn, "u-former", "Former", "former@example.com")
	dbtest.SeedWorkspace(t, f.dsn, "w-left", "Left behind")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w-left", "u-last", "owner")
	dbtest.SeedMachine(t, f.dsn, "m-former", "pk-f", "former box", "u-former", "w-left")

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.DeleteAccount(ctx, lifecycle.NewStore(orgTestSchema), "u-last", "u-last")
		return err
	})
	var sole *SoleOwnerError
	if !errors.As(err, &sole) || len(sole.Workspaces) != 1 || sole.Workspaces[0].Reason != BlockedInUse {
		t.Fatalf("err %v (%+v), want a refusal naming w-left as in use", err, sole)
	}
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."Machine" WHERE "id" = 'm-former' AND "workspaceId" = 'w-left'`); n != 1 {
		t.Fatalf("the refusal touched the former member's machine")
	}
}

// TestTheLastMemberWhoIsNotAnOwnerTakesTheWorkspaceWithIt: a workspace whose only remaining member
// is not an owner would otherwise be left with no members at all.
func TestTheLastMemberWhoIsNotAnOwnerTakesTheWorkspaceWithIt(t *testing.T) {
	f := newFixture(t, "org_delete_account_last_member")
	dbtest.SeedUser(t, f.dsn, "u-admin", "Admin", "admin@example.com")
	dbtest.SeedWorkspace(t, f.dsn, "w-orphan", "Orphan")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w-orphan", "u-admin", "admin")
	f.write(t, func(ctx context.Context, s *Session) error {
		_, err := s.DeleteAccount(ctx, lifecycle.NewStore(orgTestSchema), "u-admin", "")
		return err
	})
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."Workspace" WHERE "id" = 'w-orphan'`); n != 0 {
		t.Fatalf("a workspace was left with no members")
	}
}

func TestDeletingAnAccountThatDoesNotExistIsNotFound(t *testing.T) {
	f := newFixture(t, "org_delete_account_missing")
	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.DeleteAccount(ctx, lifecycle.NewStore(orgTestSchema), "u-nobody", "")
		return err
	})
	if !errors.Is(err, ErrAccountNotFound) {
		t.Fatalf("err %v, want ErrAccountNotFound", err)
	}
}
