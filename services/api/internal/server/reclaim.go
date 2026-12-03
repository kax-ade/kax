package server

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/accounts"
	"github.com/AlayaGear/gear-cadre/services/api/internal/email"
	"github.com/AlayaGear/gear-cadre/services/api/internal/password"
)

/*
Taking an address back from an unconfirmed sign-up (#880). The store half, and why a reclaim
replaces the account rather than editing it, is internal/accounts/reclaim.go.

	POST /auth/reclaim          {email}                          -> {ok:true}, always
	POST /auth/reclaim/confirm  {token, password, displayName}   -> {ok:true} | 400 | 409

# What the request route tells a caller: nothing new

It answers `{ok:true}` for every well-formed request: an address nobody holds, a confirmed one, an
unconfirmed one, one whose per-address cap is spent, and every request on a deployment that does
not require confirmation. The link goes only to the address, so the only one who learns anything
is whoever reads that mailbox.

The *work* happens after the answer, off the request, for the same reason: the lookup, the link,
its row and the mail. Before the answer the route does exactly the same thing for every address --
parse, and one gated no-op transaction, which is what makes it 501 before a cutover like every
other write here. Doing any of the rest first would let its latency or its failures tell an
eligible unconfirmed account from anything else, which is the oracle the uniform body exists to
prevent. The cost is that a failure after the answer is only logged. Whether an address is
registered at all is already visible from `POST /auth/register`'s 409; this route adds nothing to
that, and in particular never says whether an account is confirmed.

The background work is bounded: at most reclaimWorkers requests are processed at once, and one
arriving beyond that is dropped with a log line. The credential bucket keeps a single client far
below that; the bound is for many clients at once, where the choice is between dropping a request
and letting anonymous callers queue unbounded goroutines on the database pool.

# The confirm route

It is anonymous: the token is the credential, as a confirmation link's is. The body is checked
before the token is spent, and the token before any argon2 runs, so an anonymous caller without a
live link cannot buy a hash. A link naming an address that a confirmed account now holds is 409,
`email already registered`, which is safe to say: only the mailbox's owner has the link.
*/

type reclaimRequest struct {
	Email string `json:"email"`
}

func (r reclaimRequest) valid() bool { return validEmail(r.Email) }

func decodeReclaimRequest(raw []byte) (reclaimRequest, error) {
	return decodeObject(raw, func(r reader) reclaimRequest {
		return reclaimRequest{Email: r.str("email")}
	})
}

type reclaimConfirmRequest struct {
	Token       string `json:"token"`
	Password    string `json:"password"`
	DisplayName string `json:"displayName"`
}

// valid is register's rule for the password and the display name.
func (r reclaimConfirmRequest) valid() bool {
	return r.Token != "" && jsLength(r.Password) >= 8 && r.DisplayName != ""
}

func decodeReclaimConfirmRequest(raw []byte) (reclaimConfirmRequest, error) {
	return decodeObject(raw, func(r reader) reclaimConfirmRequest {
		return reclaimConfirmRequest{
			Token:       r.str("token"),
			Password:    r.str("password"),
			DisplayName: r.str("displayName"),
		}
	})
}

// reclaimWorkTimeout bounds the work that happens after the answer: the transaction and the send.
const reclaimWorkTimeout = time.Minute

const maxReclaimWorkers = 16

// ReclaimWorkers bounds post-response work and gives the API a point to stop admission.
// The zero value is ready for use.
type ReclaimWorkers struct {
	mu     sync.Mutex
	active int
	done   chan struct{}
	ctx    context.Context
	cancel context.CancelFunc
}

func (workers *ReclaimWorkers) start(work func(context.Context)) bool {
	workers.mu.Lock()
	defer workers.mu.Unlock()
	if workers.done != nil || workers.active >= maxReclaimWorkers {
		return false
	}
	if workers.ctx == nil {
		workers.ctx, workers.cancel = context.WithCancel(context.Background())
	}
	ctx := workers.ctx
	workers.active++
	go func() {
		defer func() {
			workers.mu.Lock()
			defer workers.mu.Unlock()
			workers.active--
			if workers.active == 0 && workers.done != nil {
				close(workers.done)
			}
		}()
		work(ctx)
	}()
	return true
}

// Stop closes admission and returns a channel that closes when admitted work finishes.
func (workers *ReclaimWorkers) Stop() <-chan struct{} {
	workers.mu.Lock()
	defer workers.mu.Unlock()
	if workers.done == nil {
		workers.done = make(chan struct{})
		if workers.active == 0 {
			close(workers.done)
		}
	}
	return workers.done
}

// Cancel interrupts admitted work. Stop seals admission and lets callers join the workers.
func (workers *ReclaimWorkers) Cancel() {
	workers.mu.Lock()
	defer workers.mu.Unlock()
	if workers.cancel != nil {
		workers.cancel()
	}
}

func (h *accountWriteHandlers) requestReclaim(w http.ResponseWriter, r *http.Request) {
	body, parseErr := decodeBody(r, decodeReclaimRequest)
	verifying := h.routes.RequireEmailVerification

	h.write(w, r, func(context.Context, *accounts.Session) error {
		// Nothing but the parse: see the file comment for why nothing else happens before the
		// answer.
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		return nil
	}, func() {
		writeOK(w)
		// Without required confirmation there is no unconfirmed account to take back: every
		// account registered here was confirmed at creation.
		if !verifying {
			return
		}
		if !h.reclaims.start(func(ctx context.Context) {
			h.processReclaim(ctx, accounts.NormalizeEmail(body.Email))
		}) {
			h.log.Warn("cadre-api: reclaim worker unavailable; request was dropped")
		}
	})
}

// processReclaim is the request's work, after its answer: mint and mail a link if the address is
// reclaimable. Failures are logged without the address, which is personal data.
func (h *accountWriteHandlers) processReclaim(ctx context.Context, address string) {
	ctx, cancel := context.WithTimeout(ctx, reclaimWorkTimeout)
	defer cancel()
	var rawToken string
	err := h.routes.Writes.Do(ctx, func(ctx context.Context, session *accounts.Session) error {
		if err := session.LockReclaimAddress(ctx, address); err != nil {
			return err
		}
		now := time.Now()
		reclaimable, err := session.ReclaimableAddress(ctx, address, now)
		if err != nil || !reclaimable {
			return err
		}
		token, err := newBearerToken()
		if err != nil {
			return err
		}
		if err := session.CreateEmailReclaim(ctx, hashBearerToken(token), address, now); err != nil {
			return err
		}
		rawToken = token
		return nil
	})
	if err != nil {
		h.log.Warn("cadre-api: a reclaim request could not be processed",
			"error", strings.ReplaceAll(err.Error(), address, "<recipient>"))
		return
	}
	if rawToken != "" {
		h.sendReclaim(ctx, address, rawToken)
	}
}

// sendReclaim mails the link. The address is not logged; it is personal data.
//
// The token is in the URL's **fragment**, not its query string: a browser sends neither the
// fragment to the server nor it in a `Referer`, so the link's credential does not reach an access
// log or ride along on the page's own asset requests. The page reads it from there and removes it.
func (h *accountWriteHandlers) sendReclaim(ctx context.Context, address, rawToken string) {
	if h.routes.Email == nil || h.routes.WebBaseURL == "" {
		// Unreachable through a configured deployment, as in sendVerification.
		h.log.Error("cadre-api: no mail transport is configured, so a reclaim link was not sent")
		return
	}
	link := h.routes.WebBaseURL + "/reclaim#token=" + rawToken
	if err := h.routes.Email.Send(ctx, email.Message{
		To:      address,
		Subject: "Reclaim your email address",
		Text: "Someone asked to reclaim this email address on " + h.routes.WebBaseURL + ".\n\n" +
			"An account was registered with this address and has not been confirmed. If you did not " +
			"register it, open this link within an hour to replace that account with your own:\n\n" +
			link + "\n\n" +
			"Do not follow a \"Verify your email\" link for this address unless you registered it " +
			"yourself. If you did not ask to reclaim this address, ignore this message.",
	}); err != nil {
		// internal/email quotes the recipient in some errors (`RCPT TO "<addr>" refused`), and an
		// SMTP server's reply may echo it too, so it is taken out of the text before it is logged.
		h.log.Warn("cadre-api: a reclaim link could not be sent",
			"error", strings.ReplaceAll(err.Error(), address, "<recipient>"))
	}
}

func (h *accountWriteHandlers) confirmReclaim(w http.ResponseWriter, r *http.Request) {
	body, parseErr := decodeBody(r, decodeReclaimConfirmRequest)
	verifying := h.routes.RequireEmailVerification

	h.write(w, r, func(ctx context.Context, session *accounts.Session) error {
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		if !verifying {
			// No link is ever minted here, so none can be live.
			return errRouteInvalidToken
		}
		now := time.Now()
		address, err := session.ConsumeEmailReclaim(ctx, hashBearerToken(body.Token), now)
		if errors.Is(err, accounts.ErrNotFound) {
			return errRouteInvalidToken
		}
		if err != nil {
			return err
		}
		free, err := session.ReleaseUnverifiedForReclaim(ctx, h.routes.Lifecycle, address)
		if err != nil {
			return err
		}
		if !free {
			// A confirmed account holds it now, or one that owns something. The refusal rolls the
			// spend back, which leaves the link as useless as it would be spent: it can only meet
			// the same account again.
			return errRouteEmailTaken
		}
		hash, err := password.Hash(ctx, body.Password)
		if err != nil {
			return err
		}
		_, err = session.CreateUser(ctx, accounts.NewUser{
			Email:           address,
			PasswordHash:    hash,
			DisplayName:     body.DisplayName,
			EmailVerifiedAt: now,
		})
		if errors.Is(err, accounts.ErrEmailTaken) {
			return errRouteEmailTaken
		}
		return err
	}, func() { writeOK(w) })
}
