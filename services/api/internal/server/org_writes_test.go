package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

/*
The org writes: the behaviours the status matrix cannot express.

Everything here is a rule whose failure mode is a *successful* request that did the wrong thing --
a role decoded from the wrong member, an event emitted in the wrong order, a credential that
outlived its clamp, a fan-out that told a daemon nothing. A 200 is not evidence for any of them.
*/

// --- the decoder, which is where four privilege bounds live ----------------------------------

// TestACaseFoldedRoleDoesNotEscalate is issue #105, on the routes where it would be an escalation.
//
// `encoding/json` matches member names **case-insensitively**, last match in document order wins,
// so `{"role":"member","ROLE":"owner"}` decodes to `owner` through a struct tag and to `member`
// through zod, which sees `ROLE` as an unknown key and strips it. The clamp on this route is
// written as `role == "owner"`, i.e. it inspects the *decoded* value -- so a struct decode would
// pass the clamp on the way in and write an owner on the way out.
//
// Asserted on the two shapes that matter: a body whose variant spelling would escalate, and one
// whose only spelling is a variant (which must be a 400 for a missing member, not a silent read).
func TestACaseFoldedRoleDoesNotEscalate(t *testing.T) {
	h := newOrgHarness(t, "org_case_folding", orgHarnessOptions{})
	token := h.token(t, "u_owner")

	escalating := h.raw(t, http.MethodPost, "/workspaces/w1/members", token,
		`{"userId":"u_stranger","role":"member","ROLE":"owner"}`)
	if escalating.Code != http.StatusOK {
		t.Fatalf("the body answered %d, want 200 (the variant member must be stripped): %s",
			escalating.Code, escalating.Body.String())
	}
	member := decodeJSON[memberInfoResponse](t, escalating)
	if member.Role != "member" {
		t.Fatalf("the stored role is %q, want member -- the ROLE member escalated the grant", member.Role)
	}

	onlyVariant := h.raw(t, http.MethodPost, "/workspaces/w1/members", token,
		`{"userId":"u_viewer","ROLE":"member"}`)
	if onlyVariant.Code != http.StatusBadRequest {
		t.Fatalf("a body whose only role member is `ROLE` answered %d, want 400: %s",
			onlyVariant.Code, onlyVariant.Body.String())
	}
}

// TestAnExplicitNullIsNotAnAbsentInviteRole is the sibling divergence: `encoding/json` reads `null`
// into a non-pointer without error, and zod rejects it.
//
// `role` on `POST /workspaces/{id}/invites` is `RedeemableRole.default("member")`, and a default
// applies to an **absent** member only. A decoder that read `null` as absent would mint a `member`
// invite for a request zod refuses.
func TestAnExplicitNullIsNotAnAbsentInviteRole(t *testing.T) {
	h := newOrgHarness(t, "org_null_member", orgHarnessOptions{})
	token := h.token(t, "u_owner")

	if got := h.raw(t, http.MethodPost, "/workspaces/w1/invites", token, `{"role":null}`); got.Code != http.StatusBadRequest {
		t.Fatalf(`{"role":null} answered %d, want 400: %s`, got.Code, got.Body.String())
	}
	if got := h.raw(t, http.MethodPost, "/workspaces/w1/invites", token, `{}`); got.Code != http.StatusOK {
		t.Fatalf("an absent role answered %d, want 200 (the default applies): %s", got.Code, got.Body.String())
	}
}

// --- the event fan-out ------------------------------------------------------------------------

// TestRemovingAMemberEmitsTheOrgEventBeforeTheMachineFanOut is the one ordering rule the routes
// owe, and `app.ts` states it in as many words: the row is already gone by then, so both halves of
// the revocation are owed, and the half that needs no further reads must not be lost to a failure
// in the half that does.
//
// It also pins issue #103's fix: the daemon is told `share.revoked` rather than simply stopping
// being told anything. A bare omission let the daemon's `?? "collaborator"` fallback *promote* a
// revoked observer, and the daemon treats the role it holds as authoritative -- nothing re-checks
// with the relay.
func TestRemovingAMemberEmitsTheOrgEventBeforeTheMachineFanOut(t *testing.T) {
	h := newOrgHarness(t, "org_remove_ordering", orgHarnessOptions{})
	h.events.taken()

	got := h.request(t, http.MethodDelete, "/workspaces/w1/members/u_member", h.token(t, "u_owner"), nil)
	if got.Code != http.StatusOK {
		t.Fatalf("removing a member answered %d: %s", got.Code, got.Body.String())
	}
	events := h.events.taken()
	if len(events) != 2 {
		t.Fatalf("the removal emitted %v, want the org event and one machine revocation", events)
	}
	if events[0] != "org:member.changed:w1:u_member" {
		t.Fatalf("the first event is %q, want the org event -- it must precede the fan-out", events[0])
	}
	if events[1] != "share.revoked:m1:u_member" {
		t.Fatalf("the second event is %q, want share.revoked on m1", events[1])
	}
}

// TestARemovedMemberWithASurvivingShareIsNotRevoked is the other half of `emitDerivedMachineRole`.
//
// Removing a workspace membership does not remove an explicit `Share`, so the role is **re-derived**
// per machine rather than assumed gone. A route that emitted a blanket revocation would silently
// cut a collaborator off a machine somebody deliberately shared with them.
func TestARemovedMemberWithASurvivingShareIsNotRevoked(t *testing.T) {
	h := newOrgHarness(t, "org_remove_surviving", orgHarnessOptions{})
	dbtest.SeedShare(t, h.dsn, "m1", "u_member", "collaborator")
	h.events.taken()

	got := h.request(t, http.MethodDelete, "/workspaces/w1/members/u_member", h.token(t, "u_owner"), nil)
	if got.Code != http.StatusOK {
		t.Fatalf("removing a member answered %d: %s", got.Code, got.Body.String())
	}
	events := h.events.taken()
	want := []string{"org:member.changed:w1:u_member", "share:m1:u_member:collaborator:pk-member"}
	if strings.Join(events, "|") != strings.Join(want, "|") {
		t.Fatalf("the removal emitted %v, want %v -- the surviving share must be re-derived, not revoked",
			events, want)
	}
}

// TestAddingAMemberFansTheShareOutToEveryMachine pins the POST/PATCH order, which is the mirror
// image: the shares first, then `member.changed`.
//
// The `viewer` -> `observer` mapping is asserted because it is the *inverse* of the one the role
// lattice applies, with the opposite default: `toDaemonShareRole` sends everything that is not a
// viewer as `collaborator`, where `rolelattice.ShareToRole` reads everything that is not a collaborator as
// `viewer`. Swapping either default changes what a daemon believes a user may do.
func TestAddingAMemberFansTheShareOutToEveryMachine(t *testing.T) {
	h := newOrgHarness(t, "org_member_fanout", orgHarnessOptions{})
	h.events.taken()

	got := h.request(t, http.MethodPatch, "/workspaces/w1/members/u_member", h.token(t, "u_owner"),
		map[string]string{"role": "viewer"})
	if got.Code != http.StatusOK {
		t.Fatalf("the demotion answered %d: %s", got.Code, got.Body.String())
	}
	events := h.events.taken()
	want := []string{"share:m1:u_member:observer:pk-member", "org:member.changed:w1:u_member"}
	if strings.Join(events, "|") != strings.Join(want, "|") {
		t.Fatalf("the demotion emitted %v, want %v", events, want)
	}
}

// A member added to a machine whose grid grants their role nothing gets **no frame at all**, not a
// revocation.
//
// Raised by an independent review. The fan-out derives the post-write role per machine, and the
// obvious shape -- "not readable, so announce `share.revoked`" -- retracts an entitlement the person
// never had: with a grid of `none`, adding anybody would announce a revocation for every machine in
// the workspace. So the write reads the before-state first and only retracts what was there, the
// way the permission routes diff before against after.
func TestAMemberTheGridGrantsNothingIsNotRevoked(t *testing.T) {
	h := newOrgHarness(t, "org_grid_none_fanout", orgHarnessOptions{})
	dbtest.SeedMachineRolePolicy(t, h.dsn, "m1", "viewer", "none")
	h.events.taken()

	// u_member holds `member` on w1 and can reach m1 through the default grid's `read`. Demoting
	// them to `viewer`, which this machine's owner set to `none`, is a real revocation...
	got := h.request(t, http.MethodPatch, "/workspaces/w1/members/u_member", h.token(t, "u_owner"),
		map[string]string{"role": "viewer"})
	if got.Code != http.StatusOK {
		t.Fatalf("the demotion answered %d: %s", got.Code, got.Body.String())
	}
	events := h.events.taken()
	want := []string{"share.revoked:m1:u_member", "org:member.changed:w1:u_member"}
	if strings.Join(events, "|") != strings.Join(want, "|") {
		t.Fatalf("the demotion emitted %v, want %v", events, want)
	}

	// ...and doing it again is not. They already had nothing, so there is nothing to retract.
	got = h.request(t, http.MethodPatch, "/workspaces/w1/members/u_member", h.token(t, "u_owner"),
		map[string]string{"role": "viewer"})
	if got.Code != http.StatusOK {
		t.Fatalf("the second demotion answered %d: %s", got.Code, got.Body.String())
	}
	events = h.events.taken()
	if len(events) != 1 || events[0] != "org:member.changed:w1:u_member" {
		t.Fatalf("re-setting a role that grants nothing emitted %v, want the org event alone", events)
	}
}

// TestAMemberWithNoPublicKeyIsNotFannedOut reproduces the `if (targetUser.publicKey)` guard.
//
// A daemon cannot be told about somebody it has no way to talk to, so the `share` is skipped
// entirely -- but the `org` event still fires, because the relay-side visibility still changed.
func TestAMemberWithNoPublicKeyIsNotFannedOut(t *testing.T) {
	h := newOrgHarness(t, "org_keyless_member", orgHarnessOptions{})
	h.events.taken()

	// u_viewer has no device, so no public key.
	got := h.request(t, http.MethodPatch, "/workspaces/w1/members/u_viewer", h.token(t, "u_owner"),
		map[string]string{"role": "member"})
	if got.Code != http.StatusOK {
		t.Fatalf("the promotion answered %d: %s", got.Code, got.Body.String())
	}
	events := h.events.taken()
	if len(events) != 1 || events[0] != "org:member.changed:w1:u_viewer" {
		t.Fatalf("the promotion emitted %v, want the org event alone", events)
	}
}

// --- checkouts ----------------------------------------------------------------------------------

// TestAProjectWriterMayDeleteACheckoutTheyCouldNotCreate is the asymmetry of §C-5, kept
// deliberately (issue #104 item 5) and pinned so a port cannot tidy it in either direction.
//
// The reachable case is a machine that **moved workspace** after the checkout was made: creation
// then fails containment, and deletion -- which asks only about the project -- still succeeds. That
// is the point of the asymmetry: a checkout is the project's own record of where its code sits, and
// a machine that moved, vanished or was never visible must not strand the row.
//
// # The matrix's example for this is wrong, and the correction is the test
//
// §C-5 says a project member "downgraded to `viewer` on it by an `observer` share" cannot create a
// checkout. That does not hold: creation's machine-scope check is `canRead`, and `canRead` is
// `role !== null`, so a `viewer` passes it. A share cannot produce this refusal at all -- every
// share role maps to at least `viewer`. Asserted below so the claim is not re-imported.
// TestRenamingAProjectChangesOnlyItsName is the whole of `PATCH /projects/{id}`'s contract beyond
// its status codes.
//
// Three things a 200 does not prove, and each is a mistake the obvious implementation makes:
//
//   - The **stored** row changed, not merely the echo. A handler that returned `toProjectInfo` of
//     the row it read would answer 200 with the new name and leave the table alone.
//   - The workspace and the creation stamp are untouched. `RenameWorkspaceProject` is one UPDATE
//     and could as easily be an upsert that re-mints either.
//   - The **checkouts survive**. A rename is not a re-creation, and a project whose folders came
//     unstuck from it would still answer 200 here.
//
// Read back through `GET /projects/{id}` rather than through the database, because the read route is
// what every client sees: a rename the write transaction committed and the read pool cannot see is
// the failure this ordering catches.
func TestRenamingAProjectChangesOnlyItsName(t *testing.T) {
	h := newOrgHarness(t, "org_project_rename", orgHarnessOptions{})
	owner := h.token(t, "u_owner")

	before := decodeJSON[projectInfoResponse](t, h.request(t, http.MethodGet, "/projects/p1", owner, nil))
	checkout := h.request(t, http.MethodPost, "/projects/p1/checkouts", h.token(t, "u_member"),
		map[string]string{"machineId": "m1", "path": "/srv/renamed", "daemonProjectId": "dp-r"})
	if checkout.Code != http.StatusOK {
		t.Fatalf("seeding a checkout answered %d: %s", checkout.Code, checkout.Body.String())
	}

	// Padding is stripped rather than stored. A client that trims is not a contract -- the CLI and
	// any direct caller reach this route too -- and a name stored as `" Ledger "` renders as
	// `Ledger` everywhere while sorting and comparing as something else.
	renamed := h.request(t, http.MethodPatch, "/projects/p1", owner, map[string]string{"name": "  Ledger  "})
	if renamed.Code != http.StatusOK {
		t.Fatalf("the rename answered %d, want 200: %s", renamed.Code, renamed.Body.String())
	}
	echoed := decodeJSON[projectInfoResponse](t, renamed)
	if echoed.Name != "Ledger" {
		t.Errorf("the reply names the project %q, want Ledger: %s", echoed.Name, renamed.Body.String())
	}

	after := decodeJSON[projectInfoResponse](t, h.request(t, http.MethodGet, "/projects/p1", owner, nil))
	if after.Name != "Ledger" {
		t.Errorf("re-reading the project gives %q: the row was not written", after.Name)
	}
	if after.ProjectID != before.ProjectID || after.WorkspaceID != before.WorkspaceID {
		t.Errorf("the rename moved the project: %+v was %+v", after, before)
	}
	if after.CreatedAt != before.CreatedAt {
		t.Errorf("createdAt = %q, was %q -- a rename must not re-mint it", after.CreatedAt, before.CreatedAt)
	}

	// `GET /org` rather than a checkout route, because there is no per-project one: the tree is the
	// only place a client learns which folders a project holds, and it is what the switcher reads.
	tree := decodeJSON[orgTreeResponse](t, h.request(t, http.MethodGet, "/org", owner, nil))
	var found bool
	for _, workspace := range tree.Workspaces {
		for _, project := range workspace.Projects {
			if project.ProjectID != "p1" {
				continue
			}
			found = true
			if project.Name != "Ledger" {
				t.Errorf("the tree still calls p1 %q", project.Name)
			}
			if len(project.Checkouts) == 0 {
				t.Error("p1 has no checkouts after the rename; the folders came unstuck from it")
			}
		}
	}
	if !found {
		t.Fatal("p1 is not in the tree after being renamed")
	}
}

func TestAProjectWriterMayDeleteACheckoutTheyCouldNotCreate(t *testing.T) {
	h := newOrgHarness(t, "org_checkout_asymmetry", orgHarnessOptions{})
	token := h.token(t, "u_member")

	// An `observer` share does *not* refuse creation, contra §C-5.
	dbtest.SeedShare(t, h.dsn, "m1", "u_member", "observer")
	downgraded := h.request(t, http.MethodPost, "/projects/p1/checkouts", token,
		map[string]string{"machineId": "m1", "path": "/srv/observer"})
	if downgraded.Code != http.StatusOK {
		t.Fatalf("an observer share refused checkout creation with %d; `canRead` admits a viewer: %s",
			downgraded.Code, downgraded.Body.String())
	}

	// Moving the machine out of the project's workspace is what refuses it.
	dbtest.MoveMachineToWorkspace(t, h.dsn, "m1", "w2")
	created := h.request(t, http.MethodPost, "/projects/p1/checkouts", token,
		map[string]string{"machineId": "m1", "path": "/srv/two"})
	if created.Code != http.StatusBadRequest {
		t.Fatalf("creating a checkout on a machine that left the workspace answered %d, want 400: %s",
			created.Code, created.Body.String())
	}
	deleted := h.request(t, http.MethodDelete, "/checkouts/c1", token, nil)
	if deleted.Code != http.StatusOK {
		t.Fatalf("deleting the checkout answered %d, want 200: %s", deleted.Code, deleted.Body.String())
	}
}

// The 409 that makes the client's confirm-and-move possible in one round trip (#368).
//
// A bare "it failed" is what this route answered before -- a 500, since the unique violation had no
// mapping -- and a client cannot build the prompt from that: it needs the project to name and the
// checkout to delete. Both are asserted on the raw body, because a struct with no field for them
// cannot notice their absence, which is exactly how the omission would ship.
func TestCreatingASecondCheckoutOfOneFolderAnswers409NamingTheHolder(t *testing.T) {
	h := newOrgHarness(t, "org_checkout_held", orgHarnessOptions{})
	token := h.token(t, "u_member")
	dbtest.SeedWorkspaceProject(t, h.dsn, "p1b", "w1", "Project One (fork)")

	first := h.request(t, http.MethodPost, "/projects/p1/checkouts", token,
		map[string]string{"machineId": "m1", "path": "/srv/web", "daemonProjectId": "dp-1"})
	if first.Code != http.StatusOK {
		t.Fatalf("the first checkout answered %d: %s", first.Code, first.Body.String())
	}
	created := decodeJSON[checkoutInfoResponse](t, first)

	second := h.request(t, http.MethodPost, "/projects/p1b/checkouts", token,
		map[string]string{"machineId": "m1", "path": "/srv/web", "daemonProjectId": "dp-1"})
	if second.Code != http.StatusConflict {
		t.Fatalf("filing one folder under a second project answered %d, want 409: %s",
			second.Code, second.Body.String())
	}
	body := decodeJSON[map[string]string](t, second)
	if body["error"] != "folder already checked out" {
		t.Errorf("error = %q: %s", body["error"], second.Body.String())
	}
	if body["projectId"] != "p1" || body["projectName"] != "Project One" {
		t.Errorf("the refusal does not name the holding project: %s", second.Body.String())
	}
	if body["checkoutId"] != created.CheckoutID {
		t.Errorf("checkoutId = %q, want the holder %q -- this is the row the move deletes",
			body["checkoutId"], created.CheckoutID)
	}

	// Nothing was written, and the event fan-out did not fire for a checkout that does not exist.
	if events := h.events.taken(); len(events) != 1 {
		t.Errorf("events = %v, want only the first creation's", events)
	}
}

/*
The same folder, filed in a second workspace, is allowed -- and this is the route that proves it.

Reachable because a machine can move: `m1` files a folder while it is in `w1`, moves to `w2`, and
`w2`'s owner then asks for the same folder under a project of their own. Under 00006's global
index this was a 409 that could not name its holder, because naming a project in another
workspace is the enumeration §C-8 exists to prevent -- so a machine that moved could not re-file
its own directories, and was told why in terms it could not act on.

00008 scopes the index to a workspace. Both checkouts stand, each in its own workspace, and the
confidentiality question disappears with the refusal that raised it. Nothing here grants access:
the role lattice decides that at the machine layer, which is terminal.
*/
func TestAFolderMayBeFiledInASecondWorkspace(t *testing.T) {
	h := newOrgHarness(t, "org_checkout_second_workspace", orgHarnessOptions{})

	first := h.request(t, http.MethodPost, "/projects/p1/checkouts", h.token(t, "u_member"),
		map[string]string{"machineId": "m1", "path": "/srv/web", "daemonProjectId": "dp-1"})
	if first.Code != http.StatusOK {
		t.Fatalf("the first checkout answered %d: %s", first.Code, first.Body.String())
	}
	dbtest.MoveMachineToWorkspace(t, h.dsn, "m1", "w2")

	second := h.request(t, http.MethodPost, "/projects/p2/checkouts", h.token(t, "u_stranger"),
		map[string]string{"machineId": "m1", "path": "/srv/web", "daemonProjectId": "dp-1"})
	if second.Code != http.StatusOK {
		t.Fatalf("answered %d, want 200: %s", second.Code, second.Body.String())
	}
	/*
	   The reply describes the row the caller asked for, under *their* project -- not the one in w1.

	   # Decoded and compared per member, **not** substring-searched

	   This used to be `strings.Contains(raw, "w1")` over the whole body, and that is a flake with a
	   measurable rate: the reply carries a freshly minted cuid, a cuid is 24 characters of `[a-z0-9]`,
	   and roughly **1.75% of them contain the literal `w1` somewhere** -- about one run in fifty-seven.
	   It failed exactly that way on `158debfb`, where the id was `cmtjw1iw5001bshz3qc2y3i7k`: `w1` at
	   index 4, inside the id, with nothing leaked at all. A test that reddens `main` at random on a
	   change that cannot reach it is worse than no test, because the next reader spends their time
	   disproving their own diff.

	   The leak this is *for* is a real one -- the reply must not name the workspace the caller is not
	   in, nor the project inside it -- so the check stays and gets precise: decode, then compare each
	   member's value for equality. A member that *is* "w1" is the leak; a member that merely spells it
	   is an id.
	*/
	var reply map[string]any
	if err := json.Unmarshal(second.Body.Bytes(), &reply); err != nil {
		t.Fatalf("the reply is not an object: %v (%s)", err, second.Body.String())
	}
	if reply["projectId"] != "p2" {
		t.Errorf("the created checkout is not filed under p2: %s", second.Body.String())
	}
	for member, value := range reply {
		// `checkoutId` is the minted cuid and is the one member allowed to spell anything at all.
		if member == "checkoutId" {
			continue
		}
		for _, leaked := range []string{"Project One", "w1"} {
			if value == leaked {
				t.Errorf("the reply's %q is %q, which belongs to a workspace this caller is not in: %s",
					member, leaked, second.Body.String())
			}
		}
	}
}

// --- auth keys ------------------------------------------------------------------------------------

// TestTheAuthKeyTTLClampAppliesToTheOperatorsFallback is the clamp `app.ts:1425` spells as
// `min(requested ?? inviteTtlMs, AUTH_KEY_MAX_TTL_SECONDS)`.
//
// Clamping only the *request* would leave one line in `.env` able to mint enrolment secrets that
// outlive the deployment, which is why the fallback is inside the `min` rather than beside it.
func TestTheAuthKeyTTLClampAppliesToTheOperatorsFallback(t *testing.T) {
	// A deployment whose configured invite TTL is a year, which is past the 30-day bound.
	h := newOrgHarness(t, "org_authkey_ttl", orgHarnessOptions{inviteTTL: 365 * 24 * time.Hour})

	got := h.request(t, http.MethodPost, "/workspaces/w1/auth-keys", h.token(t, "u_owner"),
		map[string]any{"name": "fleet"})
	if got.Code != http.StatusOK {
		t.Fatalf("minting an auth key answered %d: %s", got.Code, got.Body.String())
	}
	response := decodeJSON[authKeyCreateResponse](t, got)
	expiresAt, err := time.Parse("2006-01-02T15:04:05.000Z", response.Info.ExpiresAt)
	if err != nil {
		t.Fatalf("the expiry %q is not an ISO timestamp: %v", response.Info.ExpiresAt, err)
	}
	if remaining := time.Until(expiresAt); remaining > AuthKeyMaxTTL+time.Minute {
		t.Fatalf("the key expires in %s, want no more than the %s bound -- the operator's "+
			"fallback was not clamped", remaining, AuthKeyMaxTTL)
	}
}

// TestAnAuthKeyResponseNeverCarriesItsVerifier is `toAuthKeyInfo`'s omission, asserted on the raw
// bytes rather than on the decoded struct: a struct with no field for `tokenHash` cannot detect
// one, which is exactly how the leak would ship.
func TestAnAuthKeyResponseNeverCarriesItsVerifier(t *testing.T) {
	h := newOrgHarness(t, "org_authkey_hash", orgHarnessOptions{})
	token := h.token(t, "u_owner")

	minted := h.request(t, http.MethodPost, "/workspaces/w1/auth-keys", token,
		map[string]any{"name": "fleet"})
	listed := h.request(t, http.MethodGet, "/workspaces/w1/auth-keys", token, nil)
	for name, body := range map[string]string{
		"POST": minted.Body.String(),
		"GET":  listed.Body.String(),
	} {
		if strings.Contains(body, "tokenHash") || strings.Contains(body, hashBearerToken("key-one")) {
			t.Fatalf("%s /workspaces/w1/auth-keys published a key verifier: %s", name, body)
		}
	}
	// The mint is the one place the raw credential is ever served, and it must be served: the
	// caller has no other way to learn it.
	if decodeJSON[authKeyCreateResponse](t, minted).AuthKey == "" {
		t.Fatal("the mint returned no raw auth key, which makes the credential unrecoverable")
	}
}

// --- invites ---------------------------------------------------------------------------------------

// TestConsumingAnInviteNeverRewritesAnExistingRole is the third rule of `consumeWorkspaceInvite`.
//
// A `viewer` invite handed to the workspace owner must not demote them: that would be a role change
// performed by whoever holds a bearer secret rather than by a manager calling the route allowed to
// do it. The response reports the role the user holds after redemption.
func TestConsumingAnInviteNeverRewritesAnExistingRole(t *testing.T) {
	h := newOrgHarness(t, "org_invite_no_rewrite", orgHarnessOptions{})
	dbtest.SeedWorkspaceInvite(t, h.dsn, "VIEWERCODE", "w1", "viewer", "u_owner",
		time.Now().Add(time.Hour), "")

	got := h.request(t, http.MethodPost, "/invites/workspace/consume", h.token(t, "u_owner"),
		map[string]string{"code": "VIEWERCODE"})
	if got.Code != http.StatusOK {
		t.Fatalf("consuming the invite answered %d: %s", got.Code, got.Body.String())
	}
	if role := decodeJSON[workspaceInfoResponse](t, got).Role; role != "owner" {
		t.Errorf("the redemption reports %q, want owner", role)
	}
	if events := h.events.taken(); len(events) != 0 {
		t.Errorf("an unchanged membership emitted %v", events)
	}
	workspaces := decodeJSON[[]workspaceInfoResponse](t,
		h.request(t, http.MethodGet, "/workspaces", h.token(t, "u_owner"), nil))
	for _, workspace := range workspaces {
		if workspace.WorkspaceID == "w1" && workspace.Role != "owner" {
			t.Fatalf("the owner now holds %q in w1 -- a bearer secret demoted them", workspace.Role)
		}
	}
}

func TestConsumingAnInvitePublishesNewMembership(t *testing.T) {
	h := newOrgHarness(t, "org_invite_events", orgHarnessOptions{})
	dbtest.SeedDevice(t, h.dsn, "d_stranger", "u_stranger", "pk-stranger", "cli", "laptop", false)
	dbtest.SeedWorkspaceInvite(t, h.dsn, "MEMBERCODE", "w1", "member", "u_owner", time.Now().Add(time.Hour), "")

	got := h.request(t, http.MethodPost, "/invites/workspace/consume", h.token(t, "u_stranger"),
		map[string]string{"code": "MEMBERCODE"})
	if got.Code != http.StatusOK {
		t.Fatalf("consuming the invite answered %d: %s", got.Code, got.Body.String())
	}
	want := []string{"share:m1:u_stranger:observer:pk-stranger", "org:member.changed:w1:u_stranger"}
	if events := h.events.taken(); !slices.Equal(events, want) {
		t.Errorf("the new membership emitted %v, want %v", events, want)
	}
}

func TestConcurrentInvitesForOneMembershipPublishOnce(t *testing.T) {
	h := newOrgHarness(t, "org_invites_concurrent", orgHarnessOptions{})
	expires := time.Now().Add(time.Hour)
	dbtest.SeedWorkspaceInvite(t, h.dsn, "MEMBERCODE", "w1", "member", "u_owner", expires, "")
	dbtest.SeedWorkspaceInvite(t, h.dsn, "VIEWERCODE", "w1", "viewer", "u_owner", expires, "")
	token := h.token(t, "u_stranger")

	var responses [2]*httptest.ResponseRecorder
	var requests sync.WaitGroup
	start := make(chan struct{})
	for i, code := range []string{"MEMBERCODE", "VIEWERCODE"} {
		requests.Go(func() {
			<-start
			responses[i] = h.request(t, http.MethodPost, "/invites/workspace/consume", token,
				map[string]string{"code": code})
		})
	}
	close(start)
	requests.Wait()

	var roles [2]string
	for i, response := range responses {
		if response.Code != http.StatusOK {
			t.Fatalf("redemption %d answered %d: %s", i, response.Code, response.Body.String())
		}
		roles[i] = decodeJSON[workspaceInfoResponse](t, response).Role
	}
	if roles[0] != roles[1] || (roles[0] != "member" && roles[0] != "viewer") {
		t.Errorf("redemptions reported roles %v, want the same effective role", roles)
	}
	want := []string{"org:member.changed:w1:u_stranger"}
	if events := h.events.taken(); !slices.Equal(events, want) {
		t.Errorf("redemptions emitted %v, want %v", events, want)
	}
}

// TestAnOwnerInviteIsRefusedWithoutBeingBurned is the first rule, and the order is the whole of it.
//
// The stored role is re-checked **before** the claim, so an invite that can never be redeemed is
// not destroyed by refusing it -- otherwise anyone who guesses a code can invalidate an invite they
// cannot use, and the evidence of a bad row goes with it.
func TestAnOwnerInviteIsRefusedWithoutBeingBurned(t *testing.T) {
	h := newOrgHarness(t, "org_invite_owner", orgHarnessOptions{})
	dbtest.SeedWorkspaceInvite(t, h.dsn, "OWNERCODE0", "w1", "owner", "u_owner",
		time.Now().Add(time.Hour), "")

	got := h.request(t, http.MethodPost, "/invites/workspace/consume", h.token(t, "u_stranger"),
		map[string]string{"code": "OWNERCODE0"})
	if got.Code != http.StatusBadRequest {
		t.Fatalf("consuming an owner invite answered %d, want 400: %s", got.Code, got.Body.String())
	}
	var usedBy any
	if err := h.database.Reader.QueryRowContext(h.ctx,
		`SELECT "usedByUserId" FROM public."WorkspaceInvite" WHERE "code" = 'OWNERCODE0'`).
		Scan(&usedBy); err != nil {
		t.Fatalf("reading the invite back: %v", err)
	}
	if usedBy != nil {
		t.Fatalf("the refused invite was burned (usedByUserId = %v)", usedBy)
	}
}

// --- archive settings ------------------------------------------------------------------------------

// TestArchiveSettingsRefuseEnablingWithNoStorage is the 409 the relay gives for
// `archiveEnabled: true` with `deps.archive === undefined`: a workspace with archiving on and no
// storage behind it accepts sessions it cannot store.
func TestArchiveSettingsRefuseEnablingWithNoStorage(t *testing.T) {
	h := newOrgHarness(t, "org_archive_nostorage", orgHarnessOptions{archiveConfigured: false})
	token := h.token(t, "u_owner")

	if got := h.request(t, http.MethodPut, "/workspaces/w1/archive-settings", token,
		map[string]any{"archiveEnabled": true}); got.Code != http.StatusConflict {
		t.Fatalf("enabling the archive with no storage answered %d, want 409: %s",
			got.Code, got.Body.String())
	}
	// Disabling it is unaffected: the guard is on the enabling direction only.
	if got := h.request(t, http.MethodPut, "/workspaces/w1/archive-settings", token,
		map[string]any{"archiveEnabled": false}); got.Code != http.StatusOK {
		t.Fatalf("disabling the archive answered %d, want 200: %s", got.Code, got.Body.String())
	}
}

// TestArchiveRetentionDaysIsKeptAndAcceptedWhateverTheSweepState pins #169 §D (owner decision
// 2026-10-26): `archiveRetentionDays` is **kept and enforced**, not withdrawn. The plan it replaces
// would have refused a non-zero value while the sweep is off; nothing may. So a non-zero value is
// accepted and stored on a relay with no archive storage at all (where no sweep can run), zero --
// "keep forever" -- is accepted, and only a negative value is a bad request.
func TestArchiveRetentionDaysIsKeptAndAcceptedWhateverTheSweepState(t *testing.T) {
	for _, configured := range []bool{false, true} {
		name := "org_archive_retention_nostorage"
		if configured {
			name = "org_archive_retention_storage"
		}
		h := newOrgHarness(t, name, orgHarnessOptions{archiveConfigured: configured})
		token := h.token(t, "u_owner")

		for _, days := range []int{30, 1, 0} {
			got := h.request(t, http.MethodPut, "/workspaces/w1/archive-settings", token,
				map[string]any{"archiveRetentionDays": days})
			if got.Code != http.StatusOK {
				t.Fatalf("storage=%v: archiveRetentionDays %d answered %d, want 200: %s",
					configured, days, got.Code, got.Body.String())
			}
			var body struct {
				ArchiveRetentionDays int `json:"archiveRetentionDays"`
			}
			if err := json.Unmarshal(got.Body.Bytes(), &body); err != nil {
				t.Fatalf("decode: %v: %s", err, got.Body.String())
			}
			if body.ArchiveRetentionDays != days {
				t.Errorf("storage=%v: stored archiveRetentionDays %d, want %d",
					configured, body.ArchiveRetentionDays, days)
			}
		}
		if got := h.request(t, http.MethodPut, "/workspaces/w1/archive-settings", token,
			map[string]any{"archiveRetentionDays": -1}); got.Code != http.StatusBadRequest {
			t.Fatalf("storage=%v: a negative retention answered %d, want 400: %s",
				configured, got.Code, got.Body.String())
		}
	}
}

// TestOrgKeyModeIsCheckedTwiceForTwoDifferentReasons pins both org-key refusals, which are
// separate rules that happen to share a body.
//
//  1. **The schema's** `superRefine`: a request naming `recoveryMode: "org-key"` must carry a
//     non-blank `orgRecoveryPublicKey` **in the same request**. It is a bound on the body, so it
//     holds even when the workspace already has a key -- and it is checked before the role, which
//     is where zod put it.
//  2. **The handler's**, against the *merged* next state: clearing the key with an explicit null
//     while the stored mode is already `org-key` leaves a workspace that cannot encrypt to anyone.
//     This is the one the tri-state decoder makes possible; a decoder that read `null` as "absent"
//     would let the clear through and then not notice it.
func TestOrgKeyModeIsCheckedTwiceForTwoDifferentReasons(t *testing.T) {
	h := newOrgHarness(t, "org_archive_orgkey", orgHarnessOptions{archiveConfigured: true})
	token := h.token(t, "u_owner")

	if got := h.request(t, http.MethodPut, "/workspaces/w1/archive-settings", token,
		map[string]any{"recoveryMode": "org-key"}); got.Code != http.StatusBadRequest {
		t.Fatalf("org-key with no key in the body answered %d, want 400: %s", got.Code, got.Body.String())
	}
	if got := h.request(t, http.MethodPut, "/workspaces/w1/archive-settings", token,
		map[string]any{"recoveryMode": "org-key", "orgRecoveryPublicKey": "opk-1"}); got.Code != http.StatusOK {
		t.Fatalf("org-key with a key answered %d: %s", got.Code, got.Body.String())
	}
	// Rule 1 again, now that the workspace *does* hold a key: the bound is on the body rather than
	// on the merged state, so this is still 400. Reproduced rather than relaxed.
	if got := h.request(t, http.MethodPut, "/workspaces/w1/archive-settings", token,
		map[string]any{"recoveryMode": "org-key"}); got.Code != http.StatusBadRequest {
		t.Fatalf("org-key with no key in the body answered %d even though the workspace holds one, "+
			"want 400: %s", got.Code, got.Body.String())
	}
	// Rule 2, the tri-state: an explicit null clears the key, which leaves `org-key` with nothing.
	if got := h.raw(t, http.MethodPut, "/workspaces/w1/archive-settings", token,
		`{"orgRecoveryPublicKey":null}`); got.Code != http.StatusBadRequest {
		t.Fatalf("clearing the key under org-key mode answered %d, want 400: %s",
			got.Code, got.Body.String())
	}
}

// --- the directory -----------------------------------------------------------------------------------

// TestTheUserDirectoryIsScopedToSharedWorkspaces is the narrowing §C-6 asked for and the relay
// since made. Porting the matrix's description would have republished the whole directory.
func TestTheUserDirectoryIsScopedToSharedWorkspaces(t *testing.T) {
	h := newOrgHarness(t, "org_users_scope", orgHarnessOptions{
		presence: fixedPresence{"u_admin": true},
	})

	entries := decodeJSON[[]userDirectoryEntry](t,
		h.request(t, http.MethodGet, "/users", h.token(t, "u_stranger"), nil))
	if len(entries) != 1 || entries[0].UserID != "u_stranger" {
		t.Fatalf("a user in no shared workspace sees %+v, want only themselves", entries)
	}

	entries = decodeJSON[[]userDirectoryEntry](t,
		h.request(t, http.MethodGet, "/users", h.token(t, "u_admin"), nil))
	seen := map[string]bool{}
	for _, entry := range entries {
		seen[entry.UserID] = true
		if entry.UserID == "u_admin" && !entry.Online {
			t.Errorf("the presence source reported u_admin online and the route did not")
		}
		if entry.UserID == "u_owner" && entry.Online {
			t.Errorf("the route reported u_owner online and the presence source did not")
		}
	}
	if seen["u_stranger"] {
		t.Errorf("a w1 member sees u_stranger, who shares no workspace with them: %+v", entries)
	}
	if !seen["u_owner"] || !seen["u_admin"] {
		t.Errorf("a w1 member cannot see their own workspace's members: %+v", entries)
	}
}

// TestPresenceIsAskedOnlyAboutTheUsersBeingServed is what makes a Redis-backed presence source
// possible at all.
//
// The relay answers "who is online" from its own socket map, which is cheap to enumerate.
// `cadre-api` holds no sockets and reads the relay's shared `online:<userId>` keys instead, where
// the only cheap question is "does this key exist" -- one pipelined EXISTS per user. A route that
// asked for the *whole* online set would force a SCAN over a shared key space, which
// internal/relay/redisbus.go's header forbids outright. So the ids are an argument, and this pins
// that they are the directory the route is about to serve and nothing wider.
func TestPresenceIsAskedOnlyAboutTheUsersBeingServed(t *testing.T) {
	presence := &recordingPresence{online: map[string]bool{"u_admin": true}}
	h := newOrgHarness(t, "org_users_presence_scope", orgHarnessOptions{presence: presence})

	entries := decodeJSON[[]userDirectoryEntry](t,
		h.request(t, http.MethodGet, "/users", h.token(t, "u_stranger"), nil))
	if len(entries) != 1 || entries[0].UserID != "u_stranger" {
		t.Fatalf("a user in no shared workspace sees %+v, want only themselves", entries)
	}
	asked := presence.taken()
	if len(asked) != 1 || len(asked[0]) != 1 || asked[0][0] != "u_stranger" {
		t.Fatalf("the presence source was asked %+v; it must be asked about exactly the directory "+
			"being served, or the shared-key read becomes a scan", asked)
	}
}

// TestAPresenceOutageServesTheDirectoryWithEverybodyOffline is the swallow, asserted rather than
// assumed: the directory is the input to every member picker, so losing it because the presence
// store blinked would be a far larger blast radius than a stale `online` flag.
func TestAPresenceOutageServesTheDirectoryWithEverybodyOffline(t *testing.T) {
	presence := &recordingPresence{err: errors.New("presence is unreachable")}
	h := newOrgHarness(t, "org_users_presence_outage", orgHarnessOptions{presence: presence})

	entries := decodeJSON[[]userDirectoryEntry](t,
		h.request(t, http.MethodGet, "/users", h.token(t, "u_admin"), nil))
	if len(entries) == 0 {
		t.Fatal("a presence outage emptied the directory")
	}
	for _, entry := range entries {
		if entry.Online {
			t.Fatalf("a presence outage reported %q online", entry.UserID)
		}
	}
}

type fixedPresence map[string]bool

func (p fixedPresence) OnlineUsers(_ context.Context, userIDs []string) (map[string]bool, error) {
	online := make(map[string]bool, len(userIDs))
	for _, userID := range userIDs {
		online[userID] = p[userID]
	}
	return online, nil
}

// recordingPresence is fixedPresence plus the argument it was called with, and an injectable
// failure.
type recordingPresence struct {
	mu     sync.Mutex
	online map[string]bool
	err    error
	asked  [][]string
}

func (p *recordingPresence) OnlineUsers(_ context.Context, userIDs []string) (map[string]bool, error) {
	p.mu.Lock()
	p.asked = append(p.asked, append([]string(nil), userIDs...))
	p.mu.Unlock()
	if p.err != nil {
		return nil, p.err
	}
	online := make(map[string]bool, len(userIDs))
	for _, userID := range userIDs {
		online[userID] = p.online[userID]
	}
	return online, nil
}

func (p *recordingPresence) taken() [][]string {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := p.asked
	p.asked = nil
	return out
}
