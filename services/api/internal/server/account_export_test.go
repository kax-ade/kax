package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/accountexport"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

// seedExportWorld gives the signed-in account (self) and a second person (other) a full set of
// rows each, every one of the other person's values carrying the marker "OTHER-SECRET" so a leak
// is one substring search away.
func seedExportWorld(t *testing.T, h *accountHarness, self string) {
	t.Helper()
	dsn := h.dsn
	past := time.Now().Add(-time.Hour)
	future := time.Now().Add(time.Hour)

	// The other person, with everything a person can have.
	dbtest.SeedUser(t, dsn, "u-other", "OTHER-SECRET name", "other-secret@example.com")
	dbtest.SeedUserAvatar(t, dsn, "u-other", []byte("OTHER-SECRET avatar"), "image/png", "v1")
	dbtest.SeedDevice(t, dsn, "d-other", "u-other", "OTHER-SECRET-device-pk", "desktop", "OTHER-SECRET laptop", false)
	dbtest.SeedRefreshToken(t, dsn, "OTHER-SECRET-refresh-hash", "u-other", "d-other", future, false)
	dbtest.SeedEmailVerification(t, dsn, "OTHER-SECRET-verify-hash", "u-other", future, time.Time{})
	dbtest.SeedUserRootWrap(t, dsn, "u-other", "password", "OTHER-SECRET-root-wrap")
	dbtest.SeedUserRecoveryWrap(t, dsn, "u-other", "d-other", "OTHER-SECRET-boxed", "n", "OTHER-SECRET-spk")
	dbtest.SeedMachine(t, dsn, "m-other", "OTHER-SECRET-machine-pk", "OTHER-SECRET box", "u-other", "")
	dbtest.SeedSession(t, dsn, "s-other", "m-other", "")
	dbtest.SeedKeyGrant(t, dsn, "m-other", "session", "s-other", "u-other", 0, "OTHER-SECRET-grant", "n", "spk")
	dbtest.SeedWorkspace(t, dsn, "w-other", "OTHER-SECRET workspace")
	dbtest.SeedWorkspaceMember(t, dsn, "w-other", "u-other", "owner")
	dbtest.SeedAuthKey(t, dsn, "k-other", "OTHER-SECRET-authkey-hash", "w-other", "u-other", "member",
		"OTHER-SECRET key", 1, 0, future, nil)

	// A shared workspace: the other person is a member, and that membership must not appear.
	dbtest.SeedWorkspace(t, dsn, "w-team", "Team")
	dbtest.SeedWorkspaceMember(t, dsn, "w-team", self, "owner")
	dbtest.SeedWorkspaceMember(t, dsn, "w-team", "u-other", "member")
	dbtest.SeedWorkspaceProject(t, dsn, "p-team", "w-team", "Project")
	dbtest.SeedProjectMember(t, dsn, "p-team", self, "admin")
	dbtest.SeedWorkspaceInvite(t, dsn, "SELF-INVITE-CODE", "w-team", "member", self, future, "u-other")

	// Self's own rows.
	dbtest.SeedDevice(t, dsn, "d-self", self, "self-device-pk", "desktop", "my laptop", false)
	dbtest.SeedUserRootWrap(t, dsn, self, "password", "self-root-wrap")
	dbtest.SeedMachine(t, dsn, "m-self", "self-machine-pk", "my box", self, "w-team")
	dbtest.SeedSession(t, dsn, "s-self", "m-self", "")
	dbtest.SeedCheckout(t, dsn, "c-self", "p-team", "m-self", "/home/me/repo", "")
	dbtest.SeedShare(t, dsn, "m-self", "u-other", "viewer")
	dbtest.SeedShare(t, dsn, "m-other", self, "viewer")
	dbtest.SeedKeyGrant(t, dsn, "m-other", "session", "s-other", self, 0, "self-grant", "n", "spk")
	dbtest.SeedRecoveryShare(t, dsn, "rs-held", "u-other", "d-self", 2, 3, "held-sealed", "n", "spk", past)
	dbtest.SeedRecoveryShare(t, dsn, "rs-mine", self, "d-other", 2, 3, "OTHER-SECRET-sealed-for-guardian", "n", "spk", past)
	dbtest.SeedAuthKey(t, dsn, "k-self", "SELF-AUTHKEY-HASH", "w-team", self, "member", "ci key", 1, 0, future, nil)
}

type exportBody struct {
	Format  string `json:"format"`
	Version int    `json:"version"`
	UserID  string `json:"userId"`
	Account struct {
		DisplayName string  `json:"displayName"`
		Email       *string `json:"email"`
		PasswordSet bool    `json:"passwordSet"`
	} `json:"account"`
	Devices        []struct{ ID string }                       `json:"devices"`
	Workspaces     []struct{ ID, Role string }                 `json:"workspaces"`
	Projects       []struct{ ID string }                       `json:"projects"`
	Machines       []struct{ ID string }                       `json:"machines"`
	Sessions       []struct{ ID string }                       `json:"sessions"`
	Checkouts      []struct{ ID string }                       `json:"checkouts"`
	SharesReceived []struct{ MachineID string }                `json:"sharesReceived"`
	SharesGranted  []struct{ MachineID, UserID string }        `json:"sharesGranted"`
	KeyGrants      []struct{ BoxedKey string }                 `json:"keyGrants"`
	InvitesCreated []struct{ WorkspaceID string }              `json:"invitesCreated"`
	AuthKeys       []struct{ ID string }                       `json:"authKeys"`
	RecoveryShares []struct{ ID string }                       `json:"recoveryShares"`
	SharesHeld     []struct{ ID, SealedShare string }          `json:"recoverySharesHeld"`
	RootWraps      []struct{ Wrap string }                     `json:"recoveryRootWraps"`
	RefreshTokens  []struct{ DeviceID *string }                `json:"refreshTokens"`
	Excluded       []struct{ What, Why string }                `json:"excluded"`
	AuditEvents    []struct{ Type, SubjectKind, Actor string } `json:"auditEvents"`
}

func ids[T any](items []T, id func(T) string) []string {
	out := make([]string, 0, len(items))
	for _, item := range items {
		out = append(out, id(item))
	}
	return out
}

// TestExportingYourAccountReturnsYourDataAndNobodyElses: a registered, logged-in account with a
// full set of rows beside a second person's. The export holds every one of the account's own rows
// and not one value of the other person's, and no secret of its own either.
func TestExportingYourAccountReturnsYourDataAndNobodyElses(t *testing.T) {
	h := newAccountHarness(t, "acct_export_scope", harnessOptions{})
	logged := h.registerAndLogin(t, "exporter@example.com")
	seedExportWorld(t, h, logged.UserID)

	recorder := h.request(t, http.MethodGet, AccountExportPath, logged.Token, nil)
	if recorder.Code != http.StatusOK {
		t.Fatalf("export: %d %s", recorder.Code, recorder.Body.String())
	}
	if got := recorder.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", got)
	}
	if got := recorder.Header().Get("Content-Disposition"); !strings.HasPrefix(got, `attachment; filename="cadre-account-export-`) {
		t.Errorf("Content-Disposition = %q", got)
	}
	raw := recorder.Body.String()

	// Nothing of the other person's, by marker, and none of their identifiers that would only be
	// there by reading their rows. Two of their ids may appear, as opaque references on rows that are
	// this account's: "d-other" as the guardian device of this account's own recovery share (what
	// `GET /auth/recovery/shares` already returns), and "s-other" as the session a key grant sealed
	// to this account is for.
	for _, leak := range []string{"OTHER-SECRET", "other-secret@example.com", "w-other", "k-other"} {
		if strings.Contains(raw, leak) {
			t.Errorf("the export contains %q, which belongs to another account", leak)
		}
	}
	// None of the account's own secrets.
	var passwordHash, refreshHash string
	conn, err := sql.Open("pgx", h.dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	ctx := context.Background()
	if err := conn.QueryRowContext(ctx, `SELECT "passwordHash" FROM public."User" WHERE "id" = $1`, logged.UserID).Scan(&passwordHash); err != nil {
		t.Fatal(err)
	}
	if err := conn.QueryRowContext(ctx, `SELECT "tokenHash" FROM public."RefreshToken" WHERE "userId" = $1 LIMIT 1`, logged.UserID).Scan(&refreshHash); err != nil {
		t.Fatal(err)
	}
	for what, secret := range map[string]string{
		"the password hash": passwordHash, "a refresh-token hash": refreshHash,
		"the raw refresh token": logged.RefreshToken, "an auth-key hash": "SELF-AUTHKEY-HASH",
		"an invite code": "SELF-INVITE-CODE", "argon2": "$argon2",
	} {
		if strings.Contains(raw, secret) {
			t.Errorf("the export contains %s", what)
		}
	}

	body := decode[exportBody](t, recorder, http.StatusOK)
	if body.Format != accountexport.FormatName || body.Version != accountexport.FormatVersion || body.UserID != logged.UserID {
		t.Errorf("header: %q v%d for %q", body.Format, body.Version, body.UserID)
	}
	if body.Account.Email == nil || *body.Account.Email != "exporter@example.com" || !body.Account.PasswordSet {
		t.Errorf("account: %+v", body.Account)
	}
	for name, check := range map[string]struct {
		got  []string
		want []string
	}{
		"devices":        {ids(body.Devices, func(v struct{ ID string }) string { return v.ID }), []string{"d-self"}},
		"workspaces":     {ids(body.Workspaces, func(v struct{ ID, Role string }) string { return v.ID + ":" + v.Role }), []string{"w-team:owner"}},
		"projects":       {ids(body.Projects, func(v struct{ ID string }) string { return v.ID }), []string{"p-team"}},
		"machines":       {ids(body.Machines, func(v struct{ ID string }) string { return v.ID }), []string{"m-self"}},
		"sessions":       {ids(body.Sessions, func(v struct{ ID string }) string { return v.ID }), []string{"s-self"}},
		"checkouts":      {ids(body.Checkouts, func(v struct{ ID string }) string { return v.ID }), []string{"c-self"}},
		"sharesReceived": {ids(body.SharesReceived, func(v struct{ MachineID string }) string { return v.MachineID }), []string{"m-other"}},
		"sharesGranted":  {ids(body.SharesGranted, func(v struct{ MachineID, UserID string }) string { return v.MachineID + ">" + v.UserID }), []string{"m-self>u-other"}},
		"keyGrants":      {ids(body.KeyGrants, func(v struct{ BoxedKey string }) string { return v.BoxedKey }), []string{"self-grant"}},
		"invitesCreated": {ids(body.InvitesCreated, func(v struct{ WorkspaceID string }) string { return v.WorkspaceID }), []string{"w-team"}},
		"authKeys":       {ids(body.AuthKeys, func(v struct{ ID string }) string { return v.ID }), []string{"k-self"}},
		"recoveryShares": {ids(body.RecoveryShares, func(v struct{ ID string }) string { return v.ID }), []string{"rs-mine"}},
		"sharesHeld":     {ids(body.SharesHeld, func(v struct{ ID, SealedShare string }) string { return v.ID + ":" + v.SealedShare }), []string{"rs-held:held-sealed"}},
		"rootWraps":      {ids(body.RootWraps, func(v struct{ Wrap string }) string { return v.Wrap }), []string{"self-root-wrap"}},
	} {
		if strings.Join(check.got, ",") != strings.Join(check.want, ",") {
			t.Errorf("%s = %v, want %v", name, check.got, check.want)
		}
	}
	if len(body.RefreshTokens) == 0 {
		t.Errorf("the login's refresh token is not listed (its metadata should be)")
	}
	if len(body.Excluded) == 0 {
		t.Errorf("the document does not say what it leaves out")
	}
}

// TestTheExportTakesNoIDFromTheRequest: there is no way to name another account. A query string or
// a path suffix naming one is ignored or not routed, and the answer is always the caller's own.
func TestTheExportTakesNoIDFromTheRequest(t *testing.T) {
	h := newAccountHarness(t, "acct_export_other", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-self", "Self", "self@example.com")
	dbtest.SeedUser(t, h.dsn, "u-victim", "VICTIM-NAME", "victim@example.com")
	token := h.userToken(t, "u-self")

	for _, path := range []string{
		AccountExportPath + "?userId=u-victim",
		AccountExportPath + "?id=u-victim&user=u-victim",
	} {
		recorder := h.request(t, http.MethodGet, path, token, nil)
		if recorder.Code != http.StatusOK {
			t.Fatalf("%s: %d", path, recorder.Code)
		}
		if raw := recorder.Body.String(); strings.Contains(raw, "VICTIM") || strings.Contains(raw, "victim@") {
			t.Fatalf("%s exported the other account", path)
		}
		var body struct {
			UserID string `json:"userId"`
		}
		if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil || body.UserID != "u-self" {
			t.Fatalf("%s exported %q, want u-self", path, body.UserID)
		}
	}
	if code := h.request(t, http.MethodGet, AccountExportPath+"/u-victim", token, nil).Code; code == http.StatusOK {
		t.Fatalf("a path naming another account was served")
	}
}

func TestTheExportRequiresAUserToken(t *testing.T) {
	h := newAccountHarness(t, "acct_export_anon", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-1", "One", "one@example.com")
	dbtest.SeedMachine(t, h.dsn, "m-1", "pk-m-1", "box", "u-1", "")
	for name, token := range map[string]string{
		"no token":      "",
		"a bad token":   "not-a-jwt",
		"a machine one": h.machineTokenFor(t, "m-1"),
	} {
		recorder := h.request(t, http.MethodGet, AccountExportPath, token, nil)
		if recorder.Code != http.StatusUnauthorized || strings.Contains(recorder.Body.String(), "one@example.com") {
			t.Errorf("%s: %d %s, want 401", name, recorder.Code, recorder.Body.String())
		}
	}
}

// TestADeletedAccountCannotExport: a token for an account that no longer exists gets 401, not an
// empty document.
func TestADeletedAccountCannotExport(t *testing.T) {
	h := newAccountHarness(t, "acct_export_deleted", harnessOptions{})
	token := h.userToken(t, "u-gone")
	if code := h.request(t, http.MethodGet, AccountExportPath, token, nil).Code; code != http.StatusUnauthorized {
		t.Fatalf("status %d, want 401", code)
	}
}

// TestTheExportIsRateLimitedPerAccount: ExportPerAccountMax exports, then 429 with Retry-After --
// for that account only.
func TestTheExportIsRateLimitedPerAccount(t *testing.T) {
	h := newAccountHarness(t, "acct_export_limit", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-1", "One", "one@example.com")
	dbtest.SeedUser(t, h.dsn, "u-2", "Two", "two@example.com")
	token := h.userToken(t, "u-1")
	for i := 0; i < ExportPerAccountMax; i++ {
		if code := h.request(t, http.MethodGet, AccountExportPath, token, nil).Code; code != http.StatusOK {
			t.Fatalf("export %d: %d", i+1, code)
		}
	}
	refused := h.request(t, http.MethodGet, AccountExportPath, token, nil)
	if refused.Code != http.StatusTooManyRequests || refused.Header().Get("Retry-After") == "" {
		t.Fatalf("export %d: %d (Retry-After %q), want 429", ExportPerAccountMax+1, refused.Code, refused.Header().Get("Retry-After"))
	}
	if code := h.request(t, http.MethodGet, AccountExportPath, h.userToken(t, "u-2"), nil).Code; code != http.StatusOK {
		t.Fatalf("another account was limited by the first one's exports: %d", code)
	}
}

// TestTheExportIsOnTheCredentialBucket: the per-address bound, too.
func TestTheExportIsOnTheCredentialBucket(t *testing.T) {
	for _, path := range CredentialPaths {
		if path == AccountExportPath {
			return
		}
	}
	t.Fatalf("%s is not in CredentialPaths", AccountExportPath)
}

// TestTheExportCoversEveryTable: every table the migrations create is either read by the export or
// named in its exclusion list. A migration that adds a table fails this until someone decides.
func TestTheExportCoversEveryTable(t *testing.T) {
	h := newAccountHarness(t, "acct_export_tables", harnessOptions{})
	included := map[string]bool{
		"ClerkIdentity": true,
		"User":          true, "Device": true, "DeviceAuthRequest": true, "RefreshToken": true,
		"EmailVerification": true, "EmailReclaim": true, "UserRootWrap": true, "UserRecoveryWrap": true,
		"UserSelectionMemory": true,
		"RecoveryShare":       true, "OrgRecoveryShare": true, "Workspace": true, "WorkspaceMember": true,
		"WorkspaceProject": true, "WorkspaceProjectMember": true, "WorkspaceInvite": true,
		"WorkspaceInvitation": true, "WorkspaceJoinRequest": true,
		"WorkspaceInviteLink": true, "WorkspaceInviteLinkRedemption": true,
		"AuthKey": true, "Machine": true, "MachineRolePolicy": true, "ProjectCheckout": true,
		"Session": true, "Share": true, "KeyGrant": true, "Mention": true,
		"SessionArchive": true, "ArchiveChunk": true, "ArchiveProjection": true,
		"ArchiveKeyWrap": true, "ArchiveAuditEvent": true,
		"api.lifecycle_event": true, "api.account_suspension": true,
	}
	var excluded strings.Builder
	for _, e := range accountexport.Excluded {
		excluded.WriteString(e.What + " ")
	}
	rows, err := h.database.Reader.QueryContext(h.ctx, `
		SELECT table_schema, table_name FROM information_schema.tables
		 WHERE table_schema IN ('public', $1) AND table_type = 'BASE TABLE'`, apiSchema)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	seen := 0
	for rows.Next() {
		var schemaName, table string
		if err := rows.Scan(&schemaName, &table); err != nil {
			t.Fatal(err)
		}
		seen++
		name := table
		if schemaName != "public" {
			name = schemaName + "." + table
		}
		if !included[name] && !strings.Contains(excluded.String(), name) {
			t.Errorf("table %s is neither exported nor in accountexport.Excluded", name)
		}
	}
	if seen < 30 {
		t.Fatalf("saw only %d tables; the migrations did not run", seen)
	}
}

// TestTheExportKeepsArchivesAndTheAuditLogToTheAccount: archives, their chunks and key wraps, and
// the lifecycle log, seeded for both people. Only the account's own archives and owner-sealed wraps
// appear; an event about the other person appears only if this account caused it, and then without
// the other person's id or scope ids.
func TestTheExportKeepsArchivesAndTheAuditLogToTheAccount(t *testing.T) {
	h := newAccountHarness(t, "acct_export_archives", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-self", "Self", "self@example.com")
	dbtest.SeedUser(t, h.dsn, "u-other", "Other", "other@example.com")
	dbtest.SeedWorkspace(t, h.dsn, "w-team", "Team")
	dbtest.SeedDevice(t, h.dsn, "d-self", "u-self", "pk-d-self", "desktop", "mine", false)
	dbtest.SeedDevice(t, h.dsn, "d-other", "u-other", "pk-d-other", "desktop", "theirs", false)
	for _, q := range []string{
		`INSERT INTO public."SessionArchive" ("id","sessionId","workspaceId","ownerUserId","vendor","status","updatedAt")
		 VALUES ('a-self','s1','w-team','u-self','claude','open',now()), ('a-other','s2','w-team','u-other','claude','open',now())`,
		`INSERT INTO public."ArchiveChunk" ("archiveId","index","objectKey") VALUES ('a-self',0,'obj-self'), ('a-other',0,'OTHER-SECRET-obj')`,
		`INSERT INTO public."ArchiveKeyWrap" ("archiveId","keyId","recipient","boxed","nonce","senderPublicKey")
		 VALUES ('a-self',0,'owner','self-wrap','n','spk'), ('a-self',0,'org','OTHER-SECRET-org-wrap','n','spk'),
		        ('a-other',0,'owner','OTHER-SECRET-wrap','n','spk')`,
		`INSERT INTO api.lifecycle_event (event_type, subject_kind, subject_id, reason, epoch, detail) VALUES
		 ('authorization.epoch.bumped','user','u-self','credential.rotated',1,'{}'),
		 ('authorization.epoch.bumped','device','d-self','device.revoked',1,'{"actorUserId":"u-self"}'),
		 ('authorization.epoch.bumped','user','u-other','membership.changed',1,'{"actorUserId":"u-self","fromScopeId":"OTHER-SECRET-scope"}'),
		 ('authorization.epoch.bumped','device','d-other','device.revoked',1,'{"actorUserId":"u-other"}')`,
	} {
		if _, err := h.database.Writer.ExecContext(h.ctx, q); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}
	recorder := h.request(t, http.MethodGet, AccountExportPath, h.userToken(t, "u-self"), nil)
	raw := recorder.Body.String()
	for _, leak := range []string{"OTHER-SECRET", "a-other", "u-other", "d-other"} {
		if strings.Contains(raw, leak) {
			t.Errorf("the export contains %q", leak)
		}
	}
	var body struct {
		Archives []struct{ ID string }        `json:"sessionArchives"`
		Chunks   []struct{ ObjectKey string } `json:"archiveChunks"`
		Wraps    []struct{ Boxed string }     `json:"archiveKeyWraps"`
		Events   []struct {
			SubjectKind string  `json:"subjectKind"`
			SubjectID   *string `json:"subjectId"`
			Actor       string  `json:"actor"`
		} `json:"auditEvents"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Archives) != 1 || body.Archives[0].ID != "a-self" || len(body.Chunks) != 1 ||
		len(body.Wraps) != 1 || body.Wraps[0].Boxed != "self-wrap" {
		t.Errorf("archives %+v chunks %+v wraps %+v", body.Archives, body.Chunks, body.Wraps)
	}
	if len(body.Events) != 3 {
		t.Fatalf("events = %+v, want 3 (two about self, one caused by self)", body.Events)
	}
	if e := body.Events[2]; e.SubjectID != nil || e.Actor != "you" {
		t.Errorf("the event this account caused to someone else is %+v, want no subject id", e)
	}
}

// TestTheExportCoversInvitationsJoinRequestsLinksSelectionAndArchiveAudit exercises the six tables
// added after the initial export (migrations 00028-00033): own records appear, invite link bearer
// codes and other accounts' data never leak.
func TestTheExportCoversInvitationsJoinRequestsLinksSelectionAndArchiveAudit(t *testing.T) {
	h := newAccountHarness(t, "acct_export_new_tables", harnessOptions{})
	dbtest.SeedUser(t, h.dsn, "u-self", "Self", "self@example.com")
	dbtest.SeedUser(t, h.dsn, "u-other", "Other", "other@example.com")
	dbtest.SeedUser(t, h.dsn, "u-third", "Third", "third@example.com")
	dbtest.SeedWorkspace(t, h.dsn, "w-team", "Team")
	for _, q := range []string{
		`INSERT INTO public."UserSelectionMemory" ("userId","version","state")
		 VALUES ('u-self', 1, '{"scope":"w-team"}'), ('u-other', 1, '{"scope":"OTHER-SECRET-mem"}')`,
		`INSERT INTO public."WorkspaceInvitation" ("id","workspaceId","invitedUserId","role","invitedByUserId","status")
		 VALUES ('inv-to-self','w-team','u-self','member','u-other','pending'),
		        ('inv-other','w-team','u-other','member','u-third','pending')`,
		`INSERT INTO public."WorkspaceJoinRequest" ("id","workspaceId","userId","status","message")
		 VALUES ('req-self','w-team','u-self','pending','please let me in'),
		        ('req-other','w-team','u-other','pending','OTHER-SECRET-join-msg')`,
		`INSERT INTO public."WorkspaceInviteLink" ("id","code","workspaceId","role","createdByUserId","expiresAt")
		 VALUES ('link-self','SECRET-LINK-CODE-SELF','w-team','member','u-self',now() + interval '1 day'),
		        ('link-other','SECRET-LINK-CODE-OTHER','w-team','member','u-other',now() + interval '1 day')`,
		`INSERT INTO public."WorkspaceInviteLinkRedemption" ("id","linkId","userId")
		 VALUES ('red-self','link-other','u-self'), ('red-other','link-self','u-other')`,
		`INSERT INTO public."SessionArchive" ("id","sessionId","workspaceId","ownerUserId","vendor","status","updatedAt")
		 VALUES ('a-self','s-self','w-team','u-self','claude','open',now()),
		        ('a-other','s-other','w-team','u-other','claude','open',now())`,
		`INSERT INTO public."ArchiveAuditEvent" ("id","workspaceId","archiveId","sessionId","actorUserId","action","encoding","chunkCount","ttlSeconds")
		 VALUES ('ae-own','w-team','a-self','s-self','u-other','mint_get','sealed',2,300),
		        ('ae-by-self-other','w-team','a-other','s-other','u-self','mint_get','raw',1,300),
		        ('ae-deleted-by-self','w-team',NULL,'s-gone','u-self','delete','raw',0,0),
		        ('ae-other','w-team','a-other','s-other','u-third','delete','raw',0,0)`,
	} {
		if _, err := h.database.Writer.ExecContext(h.ctx, q); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}
	recorder := h.request(t, http.MethodGet, AccountExportPath, h.userToken(t, "u-self"), nil)
	if recorder.Code != http.StatusOK {
		t.Fatalf("export status = %d: %s", recorder.Code, recorder.Body.String())
	}
	raw := recorder.Body.String()
	for _, leak := range []string{
		"OTHER-SECRET", "SECRET-LINK-CODE-SELF", "SECRET-LINK-CODE-OTHER",
		"inv-other", "req-other", "u-third", "a-other", "s-other", "ae-other",
	} {
		if strings.Contains(raw, leak) {
			t.Errorf("the export leaked %q", leak)
		}
	}
	var body struct {
		SelectionMemory *struct {
			Version int             `json:"version"`
			State   json.RawMessage `json:"state"`
		} `json:"selectionMemory"`
		WorkspaceInvitations  []struct{ ID string } `json:"workspaceInvitations"`
		WorkspaceJoinRequests []struct {
			ID      string  `json:"id"`
			Message *string `json:"message"`
		} `json:"workspaceJoinRequests"`
		InviteLinksCreated  []struct{ ID string }     `json:"inviteLinksCreated"`
		InviteLinksRedeemed []struct{ LinkID string } `json:"inviteLinksRedeemed"`
		ArchiveAuditEvents  []struct {
			ID        string  `json:"id"`
			ArchiveID *string `json:"archiveId"`
			SessionID *string `json:"sessionId"`
			Actor     string  `json:"actor"`
		} `json:"archiveAuditEvents"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.SelectionMemory == nil || body.SelectionMemory.Version != 1 {
		t.Errorf("selectionMemory = %+v, want version 1", body.SelectionMemory)
	}
	if len(body.WorkspaceInvitations) != 1 || body.WorkspaceInvitations[0].ID != "inv-to-self" {
		t.Errorf("workspaceInvitations = %+v, want [inv-to-self]", body.WorkspaceInvitations)
	}
	if len(body.WorkspaceJoinRequests) != 1 || body.WorkspaceJoinRequests[0].ID != "req-self" {
		t.Errorf("workspaceJoinRequests = %+v, want [req-self]", body.WorkspaceJoinRequests)
	}
	if len(body.InviteLinksCreated) != 1 || body.InviteLinksCreated[0].ID != "link-self" {
		t.Errorf("inviteLinksCreated = %+v, want [link-self]", body.InviteLinksCreated)
	}
	if len(body.InviteLinksRedeemed) != 1 || body.InviteLinksRedeemed[0].LinkID != "link-other" {
		t.Errorf("inviteLinksRedeemed = %+v, want [link-other]", body.InviteLinksRedeemed)
	}
	if len(body.ArchiveAuditEvents) != 3 {
		t.Fatalf("archiveAuditEvents = %+v, want 3", body.ArchiveAuditEvents)
	}
	byID := map[string]struct {
		archiveID *string
		sessionID *string
		actor     string
	}{}
	for _, e := range body.ArchiveAuditEvents {
		byID[e.ID] = struct {
			archiveID *string
			sessionID *string
			actor     string
		}{e.ArchiveID, e.SessionID, e.Actor}
	}
	if own := byID["ae-own"]; own.archiveID == nil || *own.archiveID != "a-self" || own.actor != "another account" {
		t.Errorf("ae-own = %+v, want archiveId=a-self actor=another account", own)
	}
	if foreign := byID["ae-by-self-other"]; foreign.archiveID != nil || foreign.sessionID != nil || foreign.actor != "you" {
		t.Errorf("ae-by-self-other = %+v, want nil archiveId/sessionId actor=you", foreign)
	}
	if deleted := byID["ae-deleted-by-self"]; deleted.archiveID != nil || deleted.sessionID != nil || deleted.actor != "you" {
		t.Errorf("ae-deleted-by-self = %+v, want nil archiveId/sessionId actor=you", deleted)
	}
}
