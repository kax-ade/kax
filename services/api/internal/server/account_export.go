package server

import (
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/accountexport"
	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
)

// `GET /auth/account/export` -- self-service data export (#992 §5, #753 item 5).
//
// The caller's own account, and nothing but it: like `DELETE /auth/account`, the principal comes
// from the bearer token and the route takes no id, so there is no request that names another
// account. What is in the document and what is not is internal/accountexport's to say.
//
// # No password, unlike the deletion
//
// The deletion asks for the password because it cannot be undone. The export changes nothing, and
// everything in it that a stolen token could misuse is already readable with that token through the
// existing routes (`/auth/recovery/*`, `/auth/devices`, `/org`, the machine routes): the export
// collects, it does not widen. Asking for a password would add argon2 work to a read for no gain.
//
// # Rate-limited twice
//
// It is the most expensive read on the service -- about thirty queries in one snapshot -- so it is
// on the per-address credential bucket (CredentialPaths) and also has a per-account bucket here:
// ExportPerAccountMax in ExportWindow. The per-account bucket is per process, so N replicas allow N
// times as many; the per-address bucket is shared when Redis is configured.

// AccountExportPath is the route.
const AccountExportPath = "/auth/account/export"

// ExportPerAccountMax exports per account per ExportWindow, per process.
const (
	ExportPerAccountMax = 5
	ExportWindow        = time.Hour
)

func registerAccountExport(mux *http.ServeMux, routes *AccountRoutes) {
	pattern := http.MethodGet + " " + AccountExportPath
	if routes.Export == nil {
		mux.Handle(pattern, routes.Verifier.RequireUser(http.HandlerFunc(notServedHere)))
		return
	}
	logger := routes.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	now := routes.Now
	if now == nil {
		now = time.Now
	}
	handler := &accountExportHandler{
		export: routes.Export,
		log:    logger,
		now:    now,
		limit:  ratelimit.NewLimiter(ratelimit.Policy{Max: ExportPerAccountMax, Window: ExportWindow}, 0, now),
	}
	mux.Handle(pattern, routes.Verifier.RequireUser(http.HandlerFunc(handler.serve)))
}

type accountExportHandler struct {
	export *accountexport.Exporter
	log    *slog.Logger
	now    func() time.Time
	limit  *ratelimit.Limiter
}

func (h *accountExportHandler) serve(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	if decision := h.limit.Take(principal.ID); !decision.Allowed {
		ratelimit.Refuse(w, decision)
		return
	}
	at := h.now()
	doc, err := h.export.Build(r.Context(), principal.ID, at)
	switch {
	case errors.Is(err, accountexport.ErrAccountNotFound):
		// The token verified a moment ago, so a concurrent deletion won: answered as the auth
		// middleware answers a token for a deleted principal.
		writeUnauthorized(w)
		return
	case err != nil:
		h.log.Error("account export failed", "userId", principal.ID, "error", err)
		writeInternalError(w)
		return
	}
	// A download, and personal data: never cached by anything between here and the person.
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Disposition",
		`attachment; filename="cadre-account-export-`+at.UTC().Format("2006-01-02")+`.json"`)
	h.log.Info("account exported by its owner", "userId", principal.ID)
	writeJSON(w, http.StatusOK, doc)
}
