package server

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
	"github.com/AlayaGear/gear-cadre/services/api/internal/email"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

/*
The address-reclaim flow (#880): the owner of an address takes it back from an unconfirmed sign-up
somebody else made with it. See reclaim.go and internal/accounts/reclaim.go.
*/

const ownerPassword = "owner-Password-long"

func TestReclaimWorkersStopAdmissionAndWaitForActiveWork(t *testing.T) {
	var workers ReclaimWorkers
	release := make(chan struct{})
	releaseWorker := sync.OnceFunc(func() { close(release) })
	t.Cleanup(releaseWorker)
	if !workers.start(func(context.Context) { <-release }) {
		t.Fatal("worker refused work before shutdown")
	}
	done := workers.Stop()
	if workers.start(func(context.Context) {}) {
		t.Error("worker accepted new work during shutdown")
	}
	select {
	case <-done:
		t.Error("shutdown completed before the active worker finished")
	default:
	}
	releaseWorker()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("shutdown did not observe the worker finishing")
	}
	if workers.Stop() != done {
		t.Error("repeated shutdown returned a different completion channel")
	}
}

func TestReclaimWorkersCancelAdmittedWork(t *testing.T) {
	var workers ReclaimWorkers
	if !workers.start(func(ctx context.Context) { <-ctx.Done() }) {
		t.Fatal("worker refused work before shutdown")
	}
	done := workers.Stop()
	workers.Cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("worker did not observe cancellation")
	}
}

var reclaimLink = regexp.MustCompile(regexp.QuoteMeta(testWebBaseURL) + `/reclaim#token=([A-Za-z0-9_-]+)`)

// mailsTo waits briefly for at least `want` messages to an address and returns every one sent so
// far. The reclaim mail is sent after the answer, off the request, so it can land a moment after
// the 200. With want 0 it returns at once.
func (h *accountHarness) mailsTo(t *testing.T, address string, want int) []email.Message {
	t.Helper()
	var found []email.Message
	for attempt := 0; ; attempt++ {
		found = nil
		for _, message := range h.mailer.sent(t) {
			if message.To == address {
				found = append(found, message)
			}
		}
		if len(found) >= want || attempt == 100 {
			return found
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// reclaimTokens waits for at least `want` reclaim links to an address and returns every one mailed
// so far, oldest first. A test asserting that *no* link was sent waits a moment first itself.
func (h *accountHarness) reclaimTokens(t *testing.T, address string, want int) []string {
	t.Helper()
	for attempt := 0; ; attempt++ {
		var tokens []string
		for _, message := range h.mailsTo(t, address, 0) {
			if match := reclaimLink.FindStringSubmatch(message.Text); match != nil {
				tokens = append(tokens, match[1])
			}
		}
		if len(tokens) >= want || attempt == 100 {
			return tokens
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// settle gives any send still in flight time to land, before asserting that nothing was sent.
func settle() { time.Sleep(200 * time.Millisecond) }

func (h *accountHarness) requestReclaim(t *testing.T, address string) {
	t.Helper()
	got := h.post(t, "/auth/reclaim", "", map[string]any{"email": address})
	if got.Code != http.StatusOK || strings.TrimSpace(got.Body.String()) != `{"ok":true}` {
		t.Fatalf("POST /auth/reclaim answered %d %s, want 200 {\"ok\":true}", got.Code, got.Body.String())
	}
}

func (h *accountHarness) confirmReclaim(t *testing.T, token string) int {
	t.Helper()
	return h.post(t, "/auth/reclaim/confirm", "", map[string]any{
		"token": token, "password": ownerPassword, "displayName": "Owner",
	}).Code
}

// The whole flow: a squatter holds the owner's address, pending, with a live confirmation link and
// a session; the owner asks for a reclaim link, follows it, and ends up with the address under
// their own password -- and every credential the squatter had is gone.
func TestTheOwnerReclaimsAnAddressFromAPendingSignUp(t *testing.T) {
	h := newAccountHarness(t, "acct_reclaim_flow", harnessOptions{requireEmailVerification: true})
	const address = "owner@victim.example"
	squat := h.register(t, "Owner@Victim.example")
	if squat == nil {
		t.Fatal("the squatting registration failed")
	}
	squatLink := verificationTokenFrom(t, h.mailer.only(t))
	// A session, which an unconfirmed account should not be able to get; seeded so the test
	// proves a reclaim ends one rather than depending on there being none.
	dbtest.SeedRefreshToken(t, h.dsn, "squat-refresh-hash", squat.UserID, "", time.Now().Add(time.Hour), false)
	dbtest.SeedDeviceAuthRequest(t, h.dsn, "dar-squat", "dar-hash", "SQUATCOD", "approved", "cli", "", squat.UserID,
		time.Now().Add(time.Hour))
	epoch := int64(0)
	squatToken, err := h.issuer.IssueAccessToken(tokens.Principal{Kind: tokens.KindUser, ID: squat.UserID, Aze: &epoch})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.flooredVerifier(t).Verify(h.ctx, squatToken); err != nil {
		t.Fatalf("the squatter's access token is refused even before the reclaim: %v", err)
	}
	h.registerRefused(t, address)

	h.requestReclaim(t, "OWNER@victim.example")
	tokens := h.reclaimTokens(t, address, 1)
	if len(tokens) != 1 {
		t.Fatalf("%d reclaim links were mailed to the address, want 1", len(tokens))
	}

	if code := h.confirmReclaim(t, tokens[0]); code != http.StatusOK {
		t.Fatalf("following the reclaim link answered %d, want 200", code)
	}

	if n := h.rowsWhere(t, `SELECT count(*) FROM public."User" WHERE "id" = $1`, squat.UserID); n != 0 {
		t.Error("the squatter's account survived the reclaim")
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."RefreshToken" WHERE "userId" = $1`, squat.UserID); n != 0 {
		t.Error("the squatter's session survived the reclaim")
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."DeviceAuthRequest" WHERE "userId" = $1`, squat.UserID); n != 0 {
		t.Error("the squatter's device sign-in survived the reclaim")
	}
	if _, err := h.flooredVerifier(t).Verify(h.ctx, squatToken); err == nil {
		t.Error("the squatter's access token still verifies after the reclaim")
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."User" WHERE "email" = $1 AND "emailVerifiedAt" IS NOT NULL`, address); n != 1 {
		t.Errorf("%d confirmed accounts hold the address after the reclaim, want 1", n)
	}
	// The squatter's confirmation link is dead, and would not confirm anything if it were not.
	if got := h.request(t, http.MethodGet, "/auth/verify?token="+squatLink, "", nil); got.Code != http.StatusBadRequest {
		t.Errorf("the squatter's confirmation link answered %d after the reclaim, want 400", got.Code)
	}
	if got := h.post(t, "/auth/login", "", map[string]any{"email": address, "password": squatPassword}); got.Code != http.StatusUnauthorized {
		t.Errorf("the squatter's password answered %d after the reclaim, want 401", got.Code)
	}
	login := h.post(t, "/auth/login", "", map[string]any{"email": address, "password": ownerPassword})
	if login.Code != http.StatusOK {
		t.Fatalf("the owner's password answered %d after the reclaim, want 200: %s", login.Code, login.Body.String())
	}
	if decode[loginBody](t, login, http.StatusOK).UserID == squat.UserID {
		t.Error("the owner signed in to the squatter's account id; a reclaim must not carry it over")
	}
	// Single use.
	if code := h.confirmReclaim(t, tokens[0]); code != http.StatusBadRequest {
		t.Errorf("a spent reclaim link answered %d, want 400", code)
	}
}

// A confirmed account is never replaced, whether it was confirmed before the request (no link is
// sent) or between the link being mailed and followed (the link is refused, and nothing changes).
func TestAReclaimNeverTouchesAConfirmedAccount(t *testing.T) {
	h := newAccountHarness(t, "acct_reclaim_verified", harnessOptions{requireEmailVerification: true})

	confirmed := h.register(t, "confirmed@example.com")
	if confirmed == nil {
		t.Fatal("registration failed")
	}
	if got := h.request(t, http.MethodGet, "/auth/verify?token="+verificationTokenFrom(t, h.mailer.only(t)), "", nil); got.Code != http.StatusOK {
		t.Fatalf("confirming answered %d", got.Code)
	}
	h.requestReclaim(t, "confirmed@example.com")
	settle()
	if tokens := h.reclaimTokens(t, "confirmed@example.com", 0); len(tokens) != 0 {
		t.Errorf("a reclaim link was mailed for a confirmed account")
	}

	// Mailed while pending, confirmed before it is followed.
	late := h.register(t, "late@example.com")
	if late == nil {
		t.Fatal("registration failed")
	}
	lateLink := verificationTokenFrom(t, h.mailsTo(t, "late@example.com", 1)[0])
	h.requestReclaim(t, "late@example.com")
	tokens := h.reclaimTokens(t, "late@example.com", 1)
	if len(tokens) != 1 {
		t.Fatalf("%d reclaim links, want 1", len(tokens))
	}
	if got := h.request(t, http.MethodGet, "/auth/verify?token="+lateLink, "", nil); got.Code != http.StatusOK {
		t.Fatalf("confirming answered %d", got.Code)
	}
	if code := h.confirmReclaim(t, tokens[0]); code != http.StatusConflict {
		t.Errorf("a reclaim of a confirmed account answered %d, want 409", code)
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."User" WHERE "id" = $1 AND "emailVerifiedAt" IS NOT NULL`, late.UserID); n != 1 {
		t.Error("the confirmed account is gone")
	}
	if got := h.post(t, "/auth/login", "", map[string]any{"email": "late@example.com", "password": squatPassword}); got.Code != http.StatusOK {
		t.Errorf("the confirmed account's own password answered %d, want 200", got.Code)
	}
	if got := h.post(t, "/auth/login", "", map[string]any{"email": "late@example.com", "password": ownerPassword}); got.Code != http.StatusUnauthorized {
		t.Errorf("the reclaim password answered %d on a confirmed account, want 401", got.Code)
	}
}

// The request says nothing about the address: the same status and body for one nobody holds, a
// confirmed one, a pending one, and a malformed-but-well-typed body is the only different answer.
func TestTheReclaimRequestAnswersTheSameWhateverTheAddressHolds(t *testing.T) {
	h := newAccountHarness(t, "acct_reclaim_uniform", harnessOptions{requireEmailVerification: true})
	if h.register(t, "pending@example.com") == nil {
		t.Fatal("registration failed")
	}
	dbtest.SeedUser(t, h.dsn, "u-confirmed", "Confirmed", "confirmed@example.com")
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`UPDATE public."User" SET "emailVerifiedAt" = now() WHERE "id" = 'u-confirmed'`); err != nil {
		t.Fatal(err)
	}
	var first string
	for _, address := range []string{"nobody@example.com", "confirmed@example.com", "pending@example.com"} {
		got := h.post(t, "/auth/reclaim", "", map[string]any{"email": address})
		answer := got.Result().Status + " " + got.Body.String()
		if first == "" {
			first = answer
		} else if answer != first {
			t.Errorf("%s: answered %q, and another address %q", address, answer, first)
		}
	}
	if got := h.post(t, "/auth/reclaim", "", map[string]any{"email": "not-an-address"}); got.Code != http.StatusBadRequest {
		t.Errorf("a malformed address answered %d, want 400", got.Code)
	}
	if n := len(h.reclaimTokens(t, "pending@example.com", 1)); n != 1 {
		t.Errorf("%d links went to the pending address, want 1", n)
	}
	settle()
	for _, address := range []string{"nobody@example.com", "confirmed@example.com"} {
		if n := len(h.reclaimTokens(t, address, 0)); n != 0 {
			t.Errorf("%d links went to %s, want 0", n, address)
		}
	}
}

// Where confirmation is not required there is nothing to reclaim: the request is answered and
// nothing is sent, and the confirm route has no link it could accept.
func TestReclaimDoesNothingWhereConfirmationIsNotRequired(t *testing.T) {
	h := newAccountHarness(t, "acct_reclaim_off", harnessOptions{})
	h.requestReclaim(t, "anyone@example.com")
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."EmailReclaim"`); n != 0 {
		t.Errorf("%d reclaim links were minted, want 0", n)
	}
	if code := h.confirmReclaim(t, "anything"); code != http.StatusBadRequest {
		t.Errorf("confirm answered %d, want 400", code)
	}
}

// Three links an hour per address, however many clients ask; past that the request is answered
// the same and nothing is sent.
func TestReclaimLinksAreCappedPerAddress(t *testing.T) {
	h := newAccountHarness(t, "acct_reclaim_cap", harnessOptions{requireEmailVerification: true})
	if h.register(t, "capped@example.com") == nil {
		t.Fatal("registration failed")
	}
	for range 5 {
		h.requestReclaim(t, "capped@example.com")
	}
	settle()
	if n := len(h.reclaimTokens(t, "capped@example.com", 0)); n != 3 {
		t.Errorf("%d reclaim links were mailed, want 3", n)
	}
}

// Following one link spends every other live link for the address; an expired link is refused.
func TestFollowingAReclaimLinkSpendsTheOthers(t *testing.T) {
	h := newAccountHarness(t, "acct_reclaim_siblings", harnessOptions{requireEmailVerification: true})
	if h.register(t, "two@example.com") == nil || h.register(t, "stale@example.com") == nil {
		t.Fatal("registration failed")
	}
	h.requestReclaim(t, "two@example.com")
	h.requestReclaim(t, "two@example.com")
	tokens := h.reclaimTokens(t, "two@example.com", 2)
	if len(tokens) != 2 {
		t.Fatalf("%d links, want 2", len(tokens))
	}
	if code := h.confirmReclaim(t, tokens[1]); code != http.StatusOK {
		t.Fatalf("the newer link answered %d, want 200", code)
	}
	if code := h.confirmReclaim(t, tokens[0]); code != http.StatusBadRequest {
		t.Errorf("the older link answered %d after the newer was followed, want 400", code)
	}

	h.requestReclaim(t, "stale@example.com")
	stale := h.reclaimTokens(t, "stale@example.com", 1)
	if len(stale) != 1 {
		t.Fatalf("%d links, want 1", len(stale))
	}
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`UPDATE public."EmailReclaim" SET "expiresAt" = (now() AT TIME ZONE 'UTC') - interval '1 minute' WHERE "email" = 'stale@example.com'`); err != nil {
		t.Fatal(err)
	}
	if code := h.confirmReclaim(t, stale[0]); code != http.StatusBadRequest {
		t.Errorf("an expired link answered %d, want 400", code)
	}
}

// An unconfirmed account that owns something -- a device -- is not replaced, and a reclaim link is
// not even mailed for one with a recovery key.
func TestAReclaimLeavesAnAccountThatOwnsSomething(t *testing.T) {
	h := newAccountHarness(t, "acct_reclaim_owns", harnessOptions{requireEmailVerification: true})
	owning := h.register(t, "owning@example.com")
	if owning == nil {
		t.Fatal("registration failed")
	}
	h.requestReclaim(t, "owning@example.com")
	tokens := h.reclaimTokens(t, "owning@example.com", 1)
	if len(tokens) != 1 {
		t.Fatalf("%d links, want 1", len(tokens))
	}
	dbtest.SeedDevice(t, h.dsn, "d-owning", owning.UserID, "pk-owning", "cli", "laptop", false)
	if code := h.confirmReclaim(t, tokens[0]); code != http.StatusConflict {
		t.Errorf("reclaiming an account that owns a device answered %d, want 409", code)
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."User" WHERE "id" = $1`, owning.UserID); n != 1 {
		t.Error("the account that owns a device is gone")
	}

	// A share names the account without a foreign key, so nothing in the database would refuse
	// the delete: the predicate has to.
	shared := h.register(t, "shared@example.com")
	if shared == nil {
		t.Fatal("registration failed")
	}
	h.requestReclaim(t, "shared@example.com")
	sharedTokens := h.reclaimTokens(t, "shared@example.com", 1)
	if len(sharedTokens) != 1 {
		t.Fatalf("%d links, want 1", len(sharedTokens))
	}
	dbtest.SeedWorkspace(t, h.dsn, "w-share", "Share")
	dbtest.SeedMachine(t, h.dsn, "m-share", "pk-m-share", "box", owning.UserID, "w-share")
	dbtest.SeedShare(t, h.dsn, "m-share", shared.UserID, "observer")
	if code := h.confirmReclaim(t, sharedTokens[0]); code != http.StatusConflict {
		t.Errorf("reclaiming an account a share names answered %d, want 409", code)
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."User" WHERE "id" = $1`, shared.UserID); n != 1 {
		t.Error("the account a share names is gone")
	}

	keyed := h.register(t, "keyed@example.com")
	if keyed == nil {
		t.Fatal("registration failed")
	}
	dbtest.SetUserRecoveryKey(t, h.dsn, keyed.UserID, "UPK", "WRAP")
	h.requestReclaim(t, "keyed@example.com")
	settle()
	if n := len(h.reclaimTokens(t, "keyed@example.com", 0)); n != 0 {
		t.Errorf("%d links were mailed for an account with a recovery key, want 0", n)
	}
}

// The confirm route holds a new password to register's rule, and a refused attempt leaves the link
// usable.
func TestAReclaimRefusesAShortPasswordAndKeepsTheLink(t *testing.T) {
	h := newAccountHarness(t, "acct_reclaim_body", harnessOptions{requireEmailVerification: true})
	if h.register(t, "body@example.com") == nil {
		t.Fatal("registration failed")
	}
	h.requestReclaim(t, "body@example.com")
	tokens := h.reclaimTokens(t, "body@example.com", 1)
	if len(tokens) != 1 {
		t.Fatalf("%d links, want 1", len(tokens))
	}
	if got := h.post(t, "/auth/reclaim/confirm", "", map[string]any{
		"token": tokens[0], "password": "short", "displayName": "Owner",
	}); got.Code != http.StatusBadRequest {
		t.Errorf("a short password answered %d, want 400", got.Code)
	}
	if code := h.confirmReclaim(t, tokens[0]); code != http.StatusOK {
		t.Errorf("the link answered %d after a malformed attempt, want 200", code)
	}
}

// A failed send is logged, off the request, without the address it was going to.
func TestAFailedReclaimSendIsLoggedWithoutTheAddress(t *testing.T) {
	h := newAccountHarness(t, "acct_reclaim_sendfail", harnessOptions{requireEmailVerification: true})
	if h.register(t, "private@example.com") == nil {
		t.Fatal("registration failed")
	}
	h.mailer.mu.Lock()
	h.mailer.fail = errors.New(`email: RCPT TO "private@example.com" refused: 550 no such user private@example.com`)
	h.mailer.mu.Unlock()
	h.requestReclaim(t, "private@example.com")
	for attempt := 0; attempt < 100 && !strings.Contains(h.logs.raw(), "reclaim link could not be sent"); attempt++ {
		time.Sleep(20 * time.Millisecond)
	}
	if !strings.Contains(h.logs.raw(), "reclaim link could not be sent") {
		t.Fatalf("the failed send was not logged: %s", h.logs.raw())
	}
	if strings.Contains(h.logs.raw(), "private@example.com") {
		t.Errorf("the log carries the address: %s", h.logs.raw())
	}
}

// Requests arriving together cannot mint past the per-address cap: the count and the insert are one
// critical section per address.
func TestConcurrentReclaimRequestsStayWithinTheCap(t *testing.T) {
	h := newAccountHarness(t, "acct_reclaim_cap_race", harnessOptions{requireEmailVerification: true})
	if h.register(t, "raced@example.com") == nil {
		t.Fatal("registration failed")
	}
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			h.requestReclaim(t, "raced@example.com")
		}()
	}
	wg.Wait()
	h.reclaimTokens(t, "raced@example.com", 3)
	settle()
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."EmailReclaim" WHERE "email" = 'raced@example.com'`); n != 3 {
		t.Errorf("%d links were minted by concurrent requests, want 3", n)
	}
}

// Two sibling links followed at once, and a confirmation racing a reclaim, each settle into one
// outcome -- never a 500 from a deadlock, never two accounts.
func TestRacingReclaimsAndConfirmationsSettleCleanly(t *testing.T) {
	h := newAccountHarness(t, "acct_reclaim_races", harnessOptions{requireEmailVerification: true})
	for round := range 5 {
		siblings := "siblings" + string(rune('a'+round)) + "@example.com"
		if h.register(t, siblings) == nil {
			t.Fatal("registration failed")
		}
		h.requestReclaim(t, siblings)
		h.requestReclaim(t, siblings)
		tokens := h.reclaimTokens(t, siblings, 2)
		if len(tokens) != 2 {
			t.Fatalf("%d links, want 2", len(tokens))
		}
		codes := make([]int, 2)
		var wg sync.WaitGroup
		for i := range tokens {
			wg.Add(1)
			go func() { defer wg.Done(); codes[i] = h.confirmReclaim(t, tokens[i]) }()
		}
		wg.Wait()
		if !(codes[0] == http.StatusOK && codes[1] == http.StatusBadRequest) &&
			!(codes[0] == http.StatusBadRequest && codes[1] == http.StatusOK) {
			t.Errorf("round %d: two sibling links answered %v, want one 200 and one 400", round, codes)
		}

		raced := "raced" + string(rune('a'+round)) + "@example.com"
		if h.register(t, raced) == nil {
			t.Fatal("registration failed")
		}
		verifyLink := verificationTokenFrom(t, h.mailsTo(t, raced, 1)[0])
		h.requestReclaim(t, raced)
		link := h.reclaimTokens(t, raced, 1)
		if len(link) != 1 {
			t.Fatalf("%d links, want 1", len(link))
		}
		var verifyCode, reclaimCode int
		wg.Add(2)
		go func() {
			defer wg.Done()
			verifyCode = h.request(t, http.MethodGet, "/auth/verify?token="+verifyLink, "", nil).Code
		}()
		go func() { defer wg.Done(); reclaimCode = h.confirmReclaim(t, link[0]) }()
		wg.Wait()
		// Exactly one of them wins: a confirmation first makes the reclaim a 409; a reclaim first
		// leaves the confirmation link nothing to spend.
		ok := (verifyCode == http.StatusOK && reclaimCode == http.StatusConflict) ||
			(verifyCode == http.StatusBadRequest && reclaimCode == http.StatusOK)
		if !ok {
			t.Errorf("round %d: confirmation %d and reclaim %d raced into no single outcome", round, verifyCode, reclaimCode)
		}
		if n := h.rowsWhere(t, `SELECT count(*) FROM public."User" WHERE "email" = $1`, raced); n != 1 {
			t.Errorf("round %d: %d accounts hold the address, want 1", round, n)
		}
	}
}

// Two accounts sharing an address up to case -- data migration 00019 left for an operator -- are
// never reclaimed: no link is minted, and a link already minted is refused.
func TestACasePairIsNeverReclaimed(t *testing.T) {
	h := newAccountHarness(t, "acct_reclaim_twins", harnessOptions{requireEmailVerification: true})
	twin := h.register(t, "twin@example.com")
	if twin == nil {
		t.Fatal("registration failed")
	}
	h.requestReclaim(t, "twin@example.com")
	minted := h.reclaimTokens(t, "twin@example.com", 1)
	if len(minted) != 1 {
		t.Fatalf("%d links, want 1", len(minted))
	}
	// A pre-00019 twin, which today's index would refuse; this database is the test's own.
	if _, err := h.database.Writer.ExecContext(h.ctx, `DROP INDEX public."User_email_lower_key"`); err != nil {
		t.Fatal(err)
	}
	dbtest.SeedUser(t, h.dsn, "u-twin", "Twin", "Twin@example.com")

	if code := h.confirmReclaim(t, minted[0]); code != http.StatusConflict {
		t.Errorf("a link for a case pair answered %d, want 409", code)
	}
	h.requestReclaim(t, "twin@example.com")
	settle()
	if n := len(h.reclaimTokens(t, "twin@example.com", 0)); n != 1 {
		t.Errorf("%d links in all for a case pair, want only the one minted before it existed", n)
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."User" WHERE lower("email") = 'twin@example.com'`); n != 2 {
		t.Errorf("%d accounts share the address after the attempts, want both kept", n)
	}
}
