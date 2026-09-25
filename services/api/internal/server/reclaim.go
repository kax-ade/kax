package server

import (
	"context"
	"errors"
	"net/http"
	"strings"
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

The mail is sent **after** the answer, off the request, for the same reason. Sending it before
answering would make "there was something to send" take an SMTP round trip longer than "there was
not", and a send failure would be a 500 only on the first branch. Either one would turn this route
into the oracle the uniform body exists to prevent. The cost is that a failed send is only logged.
Whether an address is registered at all is already visible from `POST /auth/register`'s 409; this
route adds nothing to that, and in particular never says whether an account is confirmed.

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

// reclaimSendTimeout bounds the mail send that happens after the answer.
const reclaimSendTimeout = time.Minute

func (h *accountWriteHandlers) requestReclaim(w http.ResponseWriter, r *http.Request) {
	body, parseErr := decodeBody(r, decodeReclaimRequest)
	verifying := h.routes.RequireEmailVerification

	var address, rawToken string
	h.write(w, r, func(ctx context.Context, session *accounts.Session) error {
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		// Without required confirmation there is no unconfirmed account to take back: every
		// account registered here was confirmed at creation.
		if !verifying {
			return nil
		}
		now := time.Now()
		normalized := accounts.NormalizeEmail(body.Email)
		reclaimable, err := session.ReclaimableAddress(ctx, normalized, now)
		if err != nil || !reclaimable {
			return err
		}
		token, err := newBearerToken()
		if err != nil {
			return err
		}
		if err := session.CreateEmailReclaim(ctx, hashBearerToken(token), normalized, now); err != nil {
			return err
		}
		address, rawToken = normalized, token
		return nil
	}, func() {
		writeOK(w)
		if rawToken != "" {
			go h.sendReclaim(address, rawToken)
		}
	})
}

// sendReclaim mails the link. Off the request, so its failure is a log line rather than a status:
// see the file comment. The address is not logged; it is personal data.
func (h *accountWriteHandlers) sendReclaim(address, rawToken string) {
	ctx, cancel := context.WithTimeout(context.Background(), reclaimSendTimeout)
	defer cancel()
	if h.routes.Email == nil || h.routes.WebBaseURL == "" {
		// Unreachable through a configured deployment, as in sendVerification.
		h.log.Error("cadre-api: no mail transport is configured, so a reclaim link was not sent")
		return
	}
	link := h.routes.WebBaseURL + "/reclaim?token=" + rawToken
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
		free, err := session.ReleaseUnverifiedForReclaim(ctx, address)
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
