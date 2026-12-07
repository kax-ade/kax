package relay

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"sort"
	"strconv"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/rolelattice"
)

// The archive control plane's nine HTTP routes, ported from `packages/relay/src/archive/routes.ts`.
//
// # What is served, and what a caller that asks for more gets
//
//	POST   /archives                            create an archive
//	GET    /archives/{sessionId}                read it
//	PATCH  /archives/{sessionId}                set its status
//	POST   /archives/{sessionId}/fork           ask a machine to resume it as a new session
//	POST   /archives/{sessionId}/rotate-key     advance the key epoch
//	POST   /archives/{sessionId}/chunks         register a chunk -> presigned PUT
//	PUT    /archives/{sessionId}/chunks/{index} confirm a chunk
//	POST   /archives/{sessionId}/keywraps       deposit a boxed session key
//	GET    /archives/{sessionId}/contents       read it back -> presigned GETs + unwrap material
//	POST   /archives/{sessionId}/projections    register a portable-transcript revision -> presigned PUT
//	PUT    /archives/{sessionId}/projections/{revision} confirm one
//
// Anything else under `/archives` is 404 from the mux, as it was before this file existed.
//
// # Two things deliberately not ported, stated here rather than left to be discovered
//
//  1. **`PUT /workspaces/{id}/archive-settings`.** §6 moves archive *settings* to `cadre-api`.
//     This service reads them (`Workspace.archiveEnabled` gates four routes below) and does not
//     write them, which is the same read-only posture it takes toward every other identity table.
//     A caller that PUTs it here gets 404 and must go to `cadre-api`.
//  2. **The GC sweep (`packages/relay/src/archive/gc.ts`) is not a route, and is now here.** It
//     lives in archive_gc.go, off the HTTP surface entirely: two background sweeps, neither
//     reachable from any path above, deleting unconfirmed chunk slots and archives past their
//     workspace's retention.
//
//     This entry used to say the sweep was deliberately *not* ported, on a §10.1 argument: no
//     table group may have two writers, the writer-generation fence had exactly one group
//     (`identity`), and `SessionArchive`, `ArchiveChunk` and `ArchiveKeyWrap` were in none -- so
//     nothing would refuse a second sweeper while the TypeScript relay still ran its own. That
//     argument is answered by a deployment switch (`CADRE_RELAY_ARCHIVE_GC`, off by default)
//     rather than by a generation, and the difference is stated rather than glossed: the fence
//     would *refuse* a second writer, while the flag only records that an operator promised
//     there is not one. What
//     makes the weaker mechanism sufficient here is that every step of the sweep is idempotent and
//     tolerant of having already happened, so two sweepers duplicate work rather than corrupt --
//     archive_gc.go's header has the argument in full, and the reasons the flag is still worth
//     having.
//
//     The routes are unaffected. `ArchiveStorage`, which is what every handler in this file holds,
//     still has no `deleteObject`: the sweep's deleter is a separate seam
//     (`relay.ArchiveObjectDeleter`) handed to exactly one value in the process, and
//     TestTheObjectStoreSeamCannotDeleteObjects still fails if a deleter appears on the
//     route-facing interface.
//
// # The relay never handles payload bytes
//
// Two routes mint presigned URLs and no route reads or writes ciphertext. See archive_s3.go.

// ---- error bodies, spelled exactly as routes.ts spells them ----
//
// These are part of a contract clients already parse: §3.2 puts both relays behind one origin, so
// a client cannot tell which answered and must not have to.

var (
	archiveBadRequest       = errorBody{Error: "bad request"}
	archiveForbidden        = errorBody{Error: "forbidden"}
	archiveNotFound         = errorBody{Error: "not found"}
	archiveDisabled         = errorBody{Error: "archive disabled for workspace"}
	archiveKeyEpoch         = errorBody{Error: "key epoch changed", Code: "key_epoch_changed"}
	archiveFenceMismatch    = errorBody{Error: "fence epoch mismatch", Code: "fence_epoch_mismatch"}
	archiveEncodingMismatch = errorBody{Error: "encoding mismatch", Code: "encoding_mismatch"}
	archiveQuotaExceeded    = errorBody{Error: "workspace archive storage quota exceeded", Code: "archive_quota_exceeded"}
	archiveIdentityFence    = errorBody{Error: "identity fenced", Code: "identity_fenced"}
	archiveNoLease          = errorBody{Error: "writer lease not established", Code: "lease_not_established"}
	archiveChunkSealed      = errorBody{Error: "chunk already confirmed", Code: "chunk_already_confirmed"}
	archiveProjSealed       = errorBody{Error: "projection already confirmed", Code: "projection_already_confirmed"}
	archiveNoRecovery       = errorBody{Error: "session owner has no recovery key"}
	archiveNoStorage        = errorBody{Error: "archive storage not configured"}
	archiveForkCollision    = errorBody{Error: "newSessionId already in use"}
	archiveForkOffsite      = errorBody{Error: "target machine not in archive workspace"}
)

type errorBody struct {
	Error string `json:"error"`
	// Code is the machine-readable half the daemon branches on, omitted where routes.ts omits it.
	Code string `json:"code,omitempty"`
}

// ---- wire shapes ----

// archiveInfo is `ArchiveInfo`. The two recovery keys are `*string` because the schema makes them
// `.nullable()` rather than optional: a reader distinguishes "this owner has no recovery key" from
// "the field was not sent", and `omitempty` would collapse them.
type archiveInfo struct {
	ID                     string  `json:"id"`
	SessionID              string  `json:"sessionId"`
	WorkspaceID            string  `json:"workspaceId"`
	OwnerUserID            string  `json:"ownerUserId"`
	MachineID              *string `json:"machineId,omitempty"`
	Vendor                 string  `json:"vendor"`
	Status                 string  `json:"status"`
	ArchiveMode            string  `json:"archiveMode,omitempty"`
	CurrentKeyID           int     `json:"currentKeyId"`
	ChunkCount             int     `json:"chunkCount"`
	TotalBytes             int64   `json:"totalBytes"`
	ParentSessionID        *string `json:"parentSessionId,omitempty"`
	CreatedAt              int64   `json:"createdAt"`
	UpdatedAt              int64   `json:"updatedAt"`
	OwnerRecoveryPublicKey *string `json:"ownerRecoveryPublicKey"`
	OrgRecoveryPublicKey   *string `json:"orgRecoveryPublicKey"`
	// ProjectionRevision is the newest confirmed portable-transcript revision, omitted when there is
	// none -- which is also what an older relay sends, so a reader cannot tell the two apart and
	// does not need to.
	ProjectionRevision *int `json:"projectionRevision,omitempty"`
}

type chunkRegisterResponse struct {
	Index      int               `json:"index"`
	ObjectKey  string            `json:"objectKey"`
	KeyID      int               `json:"keyId"`
	Encoding   string            `json:"encoding,omitempty"`
	PutURL     string            `json:"putUrl"`
	PutHeaders map[string]string `json:"putHeaders,omitempty"`
	TTLSeconds int               `json:"ttlSeconds"`
}

type chunkInfo struct {
	Index     int    `json:"index"`
	KeyID     int    `json:"keyId"`
	Nonce     string `json:"nonce"`
	Size      int    `json:"size"`
	Confirmed bool   `json:"confirmed"`
	Encoding  string `json:"encoding,omitempty"`
	SHA256    string `json:"sha256,omitempty"`
}

type archiveChunkEntry struct {
	Index    int    `json:"index"`
	KeyID    int    `json:"keyId"`
	Nonce    string `json:"nonce"`
	Size     int    `json:"size"`
	Encoding string `json:"encoding,omitempty"`
	SHA256   string `json:"sha256,omitempty"`
	GetURL   string `json:"getUrl"`
}

type archiveContentsResponse struct {
	Archive archiveInfo `json:"archive"`
	// Both slices are non-nil at construction: `[]` and `null` are different documents, and the
	// zod schema on the other side accepts only the first.
	Chunks        []archiveChunkEntry `json:"chunks"`
	Unwraps       []archiveUnwrap     `json:"unwraps"`
	URLTTLSeconds int                 `json:"urlTtlSeconds"`
	// Projection is the newest confirmed portable transcript; omitted, not null, when there is none,
	// because the schema makes it `.optional()` and a null there is a different document.
	Projection *archiveProjectionEntry `json:"projection,omitempty"`
}

// archiveProjectionEntry is `ArchiveProjectionEntry`.
type archiveProjectionEntry struct {
	Revision int    `json:"revision"`
	KeyID    int    `json:"keyId"`
	Nonce    string `json:"nonce"`
	Size     int    `json:"size"`
	Encoding string `json:"encoding,omitempty"`
	SHA256   string `json:"sha256,omitempty"`
	// CoversBytes is the raw history the projection was built from, omitted when the daemon did not
	// say -- which a reader must distinguish from "it covers nothing".
	CoversBytes *int64 `json:"coversBytes,omitempty"`
	GetURL      string `json:"getUrl"`
}

// projectionRegisterResponse is `ProjectionRegisterResponse`.
type projectionRegisterResponse struct {
	Revision   int               `json:"revision"`
	ObjectKey  string            `json:"objectKey"`
	KeyID      int               `json:"keyId"`
	Encoding   string            `json:"encoding,omitempty"`
	PutURL     string            `json:"putUrl"`
	PutHeaders map[string]string `json:"putHeaders,omitempty"`
	TTLSeconds int               `json:"ttlSeconds"`
}

// projectionInfo is the confirm route's answer, `ChunkInfo`'s shape with a revision for an index.
type projectionInfo struct {
	Revision  int    `json:"revision"`
	KeyID     int    `json:"keyId"`
	Nonce     string `json:"nonce"`
	Size      int    `json:"size"`
	Confirmed bool   `json:"confirmed"`
	Encoding  string `json:"encoding,omitempty"`
	SHA256    string `json:"sha256,omitempty"`
}

type archiveDeleteResponse struct {
	Deleted        bool   `json:"deleted"`
	SessionID      string `json:"sessionId"`
	DeletedObjects int    `json:"deletedObjects"`
}

type workspaceArchiveSummary struct {
	ID              string  `json:"id"`
	SessionID       string  `json:"sessionId"`
	WorkspaceID     string  `json:"workspaceId"`
	OwnerUserID     string  `json:"ownerUserId"`
	MachineID       *string `json:"machineId,omitempty"`
	Vendor          string  `json:"vendor"`
	Status          string  `json:"status"`
	ChunkCount      int     `json:"chunkCount"`
	TotalBytes      int64   `json:"totalBytes"`
	HasRawChunks    bool    `json:"hasRawChunks"`
	HasSealedChunks bool    `json:"hasSealedChunks"`
	ParentSessionID *string `json:"parentSessionId,omitempty"`
	CreatedAt       int64   `json:"createdAt"`
	UpdatedAt       int64   `json:"updatedAt"`
}

type workspaceArchivesResponse struct {
	Archives   []workspaceArchiveSummary `json:"archives"`
	TotalBytes int64                     `json:"totalBytes"`
	QuotaBytes int64                     `json:"quotaBytes"`
}

type sessionForkEvent struct {
	Type             string  `json:"type"`
	ArchiveSessionID string  `json:"archiveSessionId"`
	NewSessionID     string  `json:"newSessionId"`
	ParentSessionID  string  `json:"parentSessionId"`
	Vendor           string  `json:"vendor"`
	CWD              *string `json:"cwd,omitempty"`
	WorkspaceID      string  `json:"workspaceId"`
	// RequestedBy is the authenticated caller (issue #875). A fork starts an agent on the target,
	// so the daemon applies its own spawn-role gate to this user and refuses an event without one.
	RequestedBy string `json:"requestedBy"`
}

type sessionRotateKeyEvent struct {
	Type      string `json:"type"`
	SessionID string `json:"sessionId"`
	ArchiveID string `json:"archiveId"`
	NewKeyID  int    `json:"newKeyId"`
}

// ---- wiring ----

// emitToUplink delivers one REST-side bridge event to a machine's uplink, here and on every other
// node.
//
// Archive events use emitArchiveEvent to enforce their workspace at delivery.
func (s *Server) emitToUplink(machineID, name string, payload any) {
	if revoked, ok := payload.(ShareRevoked); ok && name == machineRevokedEvent {
		// The relay's own share routes, its sharing switch, its role grid and the share sweep all
		// revoke through here, and none of them goes through DeliverOrg. So this is where their
		// revocations reach this node's sockets: the user's cached recipient verdicts are voided and
		// their rooms re-derived, attachments included. Another node's sockets are corrected by that
		// node's sweep, which is the bound a lost bus message has.
		s.entitlementsMayHaveNarrowed(revoked.UserID)
		s.queueOrgResync(revoked.UserID)
	}
	s.fanout(event(name, payload), "uplink:"+machineID)
}

// ArchiveConfig is what the archive plane needs. Everything but Logger, Storage and Now is
// required.
type ArchiveConfig struct {
	// Store is the authorization lattice, plus the `Session` and `Machine` reads two routes make.
	Store Store
	// Fence is F1's mark. `RegistryStore` satisfies it, and it is narrowed to the two methods this
	// plane uses so the archive routes cannot grow a way to *write* the registry.
	Fence archiveFence
	// Archives is the archive tables and the §6 settings read.
	Archives ArchiveStore
	// Verifier authenticates the bearer token on every route.
	Verifier Verifier
	// Emitter delivers `session.fork` and `session.rotate-key`. Nil means those events are dropped
	// rather than the routes refused -- see the note on the fork handler.
	Emitter archiveEmitter
	// Storage is the object store. **Nil is a supported configuration**: a relay with no S3 serves
	// seven of the nine routes and answers the two that mint URLs with 409
	// `archive storage not configured`, exactly as `deps.archive === undefined` does.
	Storage ArchiveStorage
	// ObjectDeleter is the separate deletion seam for owner-authorized `DELETE /archives/{sessionId}`
	// (#169 §B Q6), kept off ArchiveStorage so route-facing storage stays non-destructive.
	ObjectDeleter ArchiveObjectDeleter
	// GrantKey is the relay's grant identity (issue #980). With it, archive keys in a trusted
	// workspace may be deposited for the relay (`recipient: "relay"`) and are re-sealed to
	// authorised readers on `/contents`. Nil is the default and keeps both off.
	GrantKey *GrantKey
	Logger   *slog.Logger
	// Now defaults to time.Now, and is the clock a fence conflict is stamped with.
	Now func() time.Time
}

// ArchiveRoutes is the mountable archive control plane. Safe for concurrent use.
type ArchiveRoutes struct{ deps *archiveDeps }

// NewArchiveRoutes validates the wiring.
//
// A missing dependency is an error at startup rather than a nil dereference on the first archive
// write, which on this plane means "transcripts stopped persisting" with a 500 as the only trace.
func NewArchiveRoutes(config ArchiveConfig) (*ArchiveRoutes, error) {
	switch {
	case config.Store == nil:
		return nil, errors.New("relay: the archive plane needs a store")
	case config.Fence == nil:
		return nil, errors.New("relay: the archive plane needs a fence reader")
	case config.Archives == nil:
		return nil, errors.New("relay: the archive plane needs an archive store")
	case config.Verifier == nil:
		return nil, errors.New("relay: the archive plane needs a token verifier")
	}
	logger := config.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	now := config.Now
	if now == nil {
		now = time.Now
	}
	return &ArchiveRoutes{deps: &archiveDeps{
		Store: config.Store, Fence: config.Fence, Archives: config.Archives,
		Verifier: config.Verifier, Emitter: config.Emitter, Storage: config.Storage,
		ObjectDeleter: config.ObjectDeleter, GrantKey: config.GrantKey, Logger: logger, NowFunc: now,
	}}, nil
}

// register mounts the eleven routes on a mux.
//
// Method-and-wildcard patterns (Go 1.22's `ServeMux`), so a GET to a POST-only path answers 405
// rather than falling through to a handler that would have to check. `{sessionId}` never matches a
// path containing a slash, which is what keeps `/archives/a/b` off the read route.
func (a *ArchiveRoutes) register(mux *http.ServeMux) {
	gate := func(handler func(http.ResponseWriter, *http.Request, auth.Principal)) http.Handler {
		return auth.RequireUserFrom(a.deps.Verifier, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			principal, ok := auth.PrincipalFrom(r.Context())
			if !ok {
				// Unreachable: RequireUserFrom either writes 401/503 or puts a principal in the
				// context. Handled rather than asserted, because the failure it would otherwise
				// produce is an ownership check against "".
				writeArchiveJSON(w, http.StatusUnauthorized, errorBody{Error: "unauthorized"})
				return
			}
			handler(w, r, principal)
		}))
	}

	mux.Handle("POST /archives", gate(a.createArchive))
	mux.Handle("GET /archives/{sessionId}", gate(a.readArchive))
	mux.Handle("PATCH /archives/{sessionId}", gate(a.patchArchive))
	mux.Handle("DELETE /archives/{sessionId}", gate(a.deleteArchive))
	mux.Handle("POST /archives/{sessionId}/fork", gate(a.forkArchive))
	mux.Handle("POST /archives/{sessionId}/rotate-key", gate(a.rotateKey))
	mux.Handle("POST /archives/{sessionId}/keywraps", gate(a.putKeyWrap))
	mux.Handle("GET /archives/{sessionId}/contents", a.requireStorage(gate(a.readContents)))
	mux.Handle("POST /archives/{sessionId}/chunks", a.requireStorage(gate(a.registerChunk)))
	mux.Handle("PUT /archives/{sessionId}/chunks/{index}", gate(a.confirmChunk))
	mux.Handle("POST /archives/{sessionId}/projections", a.requireStorage(gate(a.registerProjection)))
	mux.Handle("PUT /archives/{sessionId}/projections/{revision}", gate(a.confirmProjection))
	mux.Handle("GET /workspaces/{workspaceId}/archives", gate(a.listWorkspaceArchives))
	mux.Handle("POST /machines/{id}/decommission", gate(a.decommissionMachine))
}

// requireStorage answers 409 when this deployment has no object store.
//
// It wraps the two URL-minting routes **outside** the authentication gate, which is the order
// routes.ts checks in: `deps.archive === undefined` is the first line of both handlers, before
// `readUserPrincipal`. It leaks one bit to an unauthenticated caller -- whether this relay has
// archive storage -- and that bit is already legible to anyone holding any token. Kept identical
// rather than improved, because a client branching on 409-vs-401 must get the same answer from
// both relays. `confirmChunk` is deliberately not wrapped: it mints no URL, and routes.ts does not
// gate it either.
func (a *ArchiveRoutes) requireStorage(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if a.deps.Storage == nil {
			writeArchiveJSON(w, http.StatusConflict, archiveNoStorage)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// ---- POST /archives ----

func (a *ArchiveRoutes) createArchive(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	members, ok := readArchiveBody(w, r, false)
	if !ok {
		return
	}
	input, ok := decodeCreateArchive(members)
	if !ok {
		writeArchiveJSON(w, http.StatusBadRequest, archiveBadRequest)
		return
	}

	settings, err := a.deps.Archives.FindWorkspaceArchiveSettings(ctx, input.WorkspaceID)
	if errors.Is(err, ErrNotFound) {
		// 404 rather than the 403 the *disabled* case gets, and unlike every other route here: this
		// is the one place routes.ts distinguishes them (`findWorkspace` -> 404, then
		// `archiveEnabled !== true` -> 403), because a caller creating an archive names the
		// workspace and can be told it does not exist.
		writeArchiveJSON(w, http.StatusNotFound, archiveNotFound)
		return
	}
	if err != nil {
		a.storeFailure(w, err, "read a workspace's archive settings")
		return
	}
	if !settings.ArchiveEnabled {
		writeArchiveJSON(w, http.StatusForbidden, archiveDisabled)
		return
	}
	role, err := EffectiveRole(ctx, a.deps.Store, principal.ID, RoleScope{WorkspaceID: input.WorkspaceID})
	if err != nil {
		a.storeFailure(w, err, "resolve the effective role")
		return
	}
	if !CanWrite(role) {
		writeArchiveJSON(w, http.StatusForbidden, archiveForbidden)
		return
	}
	if principal.ID != input.OwnerUserID && !CanManage(role) {
		writeArchiveJSON(w, http.StatusForbidden, archiveForbidden)
		return
	}
	// Issue #139: a machine that denies the caller covers the archives of its sessions, so the caller
	// may not file one for it either, and the row records the machine that was checked. The same 404
	// as the cross-workspace branch below, for the same reason: a refusal of its own would confirm the
	// session exists. See createAdmits and findArchive.
	if !a.createAdmits(w, ctx, principal.ID, &input) {
		return
	}

	// In encrypted mode, an owner with no recovery key could never open this archive again, so it
	// is refused before anything is written rather than after the first chunk lands. In raw mode
	// (#169 §0), recovery needs no key material, so owner recovery key is optional.
	archiveMode := settings.ArchiveMode
	if archiveMode == "" {
		archiveMode = ArchiveModeEncrypted
	}
	var ownerKey *string
	if archiveMode == ArchiveModeRaw {
		key, err := a.ownerRecoveryKey(ctx, input.OwnerUserID)
		if err != nil {
			a.storeFailure(w, err, "read the owner's recovery key")
			return
		}
		ownerKey = key
	} else {
		key, err := a.deps.Archives.FindUserRecoveryPublicKey(ctx, input.OwnerUserID)
		if errors.Is(err, ErrNotFound) {
			writeArchiveJSON(w, http.StatusPreconditionFailed, archiveNoRecovery)
			return
		}
		if err != nil {
			a.storeFailure(w, err, "read the owner's recovery key")
			return
		}
		ownerKey = &key
	}

	row, err := a.deps.Archives.CreateSessionArchive(ctx, input)
	if errors.Is(err, ErrNotFound) {
		writeArchiveJSON(w, http.StatusNotFound, archiveNotFound)
		return
	}
	if err != nil {
		a.storeFailure(w, err, "create an archive")
		return
	}
	// The two identifiers in this request are checked against different things, and this is where
	// they are reconciled. Everything above was authorized against `input.WorkspaceID`; the create
	// is idempotent on `sessionId` alone (`ON CONFLICT ("sessionId") DO NOTHING`, then a re-read),
	// so an id already archived *elsewhere* comes back as that archive's row -- one this caller
	// proved nothing about. Returning it disclosed its `id`, `ownerUserId`, `machineId`,
	// `chunkCount` and `currentKeyId`, and confirmed the session is archived at all.
	//
	// Folded into the **same** 404 the missing-workspace branch above answers, on the same reasoning
	// as the fork route's `target.WorkspaceID != archive.WorkspaceID`: a cross-workspace hit gets no
	// status, code or message of its own, because a refusal a caller can tell apart from the
	// route's ordinary not-found is the same oracle in a quieter voice.
	//
	// # What this does not close, stated rather than left to be discovered
	//
	// A create-if-absent keyed on a *globally* unique column cannot hide occupancy: an unclaimed
	// session id is 200 and a claimed-elsewhere one is this 404, so a caller who is willing to probe
	// still learns the bit "some workspace has archived this session". What is gone is everything
	// that bit was worth -- which workspace, which owner, which machine, how many chunks, which key
	// epoch -- and the probe is not free: every miss *creates* an archive row in the prober's own
	// workspace, durable, attributable and swept by the GC rather than silent.
	//
	// Removing the bit itself needs one of two changes this fix deliberately does not make: keying
	// `SessionArchive` per workspace (a migration, and every read here keys on `sessionId` alone),
	// or requiring the session id to resolve to a `Session` in `input.WorkspaceID` before the insert
	// -- which §9.1 rules out, since an archive must not depend on a live `Session` row.
	//
	// Idempotency survives untouched. A daemon retrying its own create names the workspace it named
	// the first time, so the row it gets back satisfies this and is returned as before; only a
	// caller naming a workspace the archive is not in is refused, and that caller was never
	// retrying anything.
	if row.WorkspaceID != input.WorkspaceID {
		writeArchiveJSON(w, http.StatusNotFound, archiveNotFound)
		return
	}
	// The row that came back may be an older one naming a different machine than this request did,
	// and returning it is a metadata read like GET's -- so it passes GET's gate on its own machine.
	admitted, ok := a.archiveMachineAdmits(w, ctx, principal.ID, row)
	if !ok {
		return
	}
	if !admitted {
		writeArchiveJSON(w, http.StatusNotFound, archiveNotFound)
		return
	}
	info := toArchiveInfo(row, ownerKey, settings.OrgRecoveryPublicKey)
	info.ArchiveMode = string(archiveMode)
	a.recordAudit(ctx, ArchiveAuditEvent{
		WorkspaceID: row.WorkspaceID,
		ArchiveID:   pointer(row.ID),
		SessionID:   row.SessionID,
		ActorUserID: principal.ID,
		Action:      "archive.create",
		Encoding:    string(archiveMode),
	})
	writeArchiveJSON(w, http.StatusOK, info)
}

// createAdmits applies findArchive's machine gate to an archive that does not exist yet, and fixes
// which machine the row will record. Writes the 404 or the 500 itself and reports false.
//
// **The recorded machine is the one that is authorized, and the one later routes will gate on.**
// When a live Session names the machine the session runs on, that is the producing machine: a
// request naming no machine has it filled in, and a request naming a *different* one is refused.
// Otherwise a caller admitted today could file the archive under a machine of their choosing, or
// under none, and a deny the real producer issued later would never reach it (findArchive gates on
// the row's machine, and a NULL falls back to the workspace role once the Session is gone). A daemon
// always names its own machine, which is the machine its sessions run on, so it never meets the
// refusal. The refusal is the same concealing 404 the deny gets.
//
// With no live Session, the machine the request names is all there is to check; with neither, the
// caller's workspace role remains the only scope to check.
func (a *ArchiveRoutes) createAdmits(w http.ResponseWriter, ctx context.Context, userID string, input *CreateArchiveInput) bool {
	session, err := a.deps.Store.FindSession(ctx, input.SessionID)
	if err != nil && !errors.Is(err, ErrNotFound) {
		a.storeFailure(w, err, "read the archive's producing machine")
		return false
	}
	if err == nil && session.MachineID != "" {
		if input.MachineID != nil && *input.MachineID != session.MachineID {
			writeArchiveJSON(w, http.StatusNotFound, archiveNotFound)
			return false
		}
		input.MachineID = pointer(session.MachineID)
	}
	scope := RoleScope{WorkspaceID: input.WorkspaceID}
	if input.MachineID != nil {
		if *input.MachineID == "" {
			writeArchiveJSON(w, http.StatusNotFound, archiveNotFound)
			return false
		}
		scope.MachineID = *input.MachineID
	}
	role, ok := a.resolveRole(w, ctx, userID, scope)
	if !ok {
		return false
	}
	if !CanRead(role) {
		writeArchiveJSON(w, http.StatusNotFound, archiveNotFound)
		return false
	}
	return true
}

// ---- GET /archives/{sessionId} ----

func (a *ArchiveRoutes) readArchive(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	sessionID := r.PathValue("sessionId")
	row, ok := a.findArchive(w, ctx, principal.ID, sessionID)
	if !ok {
		return
	}
	role, ok := a.resolveRole(w, ctx, principal.ID, RoleScope{WorkspaceID: row.WorkspaceID, SessionID: sessionID})
	if !ok {
		return
	}
	if !CanRead(role) {
		writeArchiveJSON(w, http.StatusForbidden, archiveForbidden)
		return
	}
	info, err := a.decorate(ctx, row)
	if err != nil {
		a.storeFailure(w, err, "read an archive's recovery material")
		return
	}
	writeArchiveJSON(w, http.StatusOK, info)
}

// ---- PATCH /archives/{sessionId} ----

func (a *ArchiveRoutes) patchArchive(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	sessionID := r.PathValue("sessionId")
	members, ok := readArchiveBody(w, r, false)
	if !ok {
		return
	}
	status, lease, ok := decodeStatusPatch(members)
	if !ok {
		writeArchiveJSON(w, http.StatusBadRequest, archiveBadRequest)
		return
	}
	row, ok := a.findArchive(w, ctx, principal.ID, sessionID)
	if !ok {
		return
	}
	settings, err := a.deps.Archives.FindWorkspaceArchiveSettings(ctx, row.WorkspaceID)
	// A workspace that is gone and one with archiving off are one answer here, which is what
	// `ws?.archiveEnabled !== true` says.
	if errors.Is(err, ErrNotFound) || (err == nil && !settings.ArchiveEnabled) {
		writeArchiveJSON(w, http.StatusForbidden, archiveDisabled)
		return
	}
	if err != nil {
		a.storeFailure(w, err, "read a workspace's archive settings")
		return
	}
	role, ok := a.resolveRole(w, ctx, principal.ID, RoleScope{WorkspaceID: row.WorkspaceID, SessionID: sessionID})
	if !ok {
		return
	}
	if !canMutateArchive(principal.ID, row, role) {
		writeArchiveJSON(w, http.StatusForbidden, archiveForbidden)
		return
	}
	// Lenient: the desktop may complete or fail an archive. A fenced writer marking the archive
	// failed would stall the surviving one, so a presented lease is still enforced.
	if _, ok := a.refuseWithoutLease(w, ctx, row, lease, leaseLenient); !ok {
		return
	}

	updated, err := a.deps.Archives.UpdateSessionArchiveStatus(ctx, row.ID, status)
	if errors.Is(err, ErrNotFound) {
		writeArchiveJSON(w, http.StatusNotFound, archiveNotFound)
		return
	}
	if err != nil {
		a.storeFailure(w, err, "update an archive's status")
		return
	}
	ownerKey, err := a.ownerRecoveryKey(ctx, updated.OwnerUserID)
	if err != nil {
		a.storeFailure(w, err, "read the owner's recovery key")
		return
	}
	writeArchiveJSON(w, http.StatusOK, toArchiveInfo(updated, ownerKey, settings.OrgRecoveryPublicKey))
}

// ---- DELETE /archives/{sessionId} (#169 §B Q6) ----

// deleteArchive destroys one archive and its backing objects. Allowed even when the workspace has
// flipped back to `distributed` (`archiveEnabled == false`), because `relay -> distributed`
// freezes archives read-only until explicitly deleted. Workspace owner only (#169 §B Q6).
func (a *ArchiveRoutes) deleteArchive(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	sessionID := r.PathValue("sessionId")
	row, ok := a.findArchive(w, ctx, principal.ID, sessionID)
	if !ok {
		return
	}
	role, ok := a.resolveRole(w, ctx, principal.ID, RoleScope{WorkspaceID: row.WorkspaceID})
	if !ok {
		return
	}
	if role != RoleOwner {
		writeArchiveJSON(w, http.StatusForbidden, archiveForbidden)
		return
	}
	deleter, ok := a.deps.Archives.(archiveDeleter)
	if !ok {
		writeArchiveJSON(w, http.StatusNotImplemented, errorBody{Error: "archive delete not supported"})
		return
	}
	chunks, err := a.deps.Archives.ListArchiveChunks(ctx, row.ID)
	if err != nil {
		a.storeFailure(w, err, "list chunks before deleting an archive")
		return
	}
	projections, err := a.deps.Archives.ListArchiveProjections(ctx, row.ID)
	if err != nil {
		a.storeFailure(w, err, "list projections before deleting an archive")
		return
	}
	// Objects-first deletion (matching ArchiveGC): never delete the DB row if object cleanup is
	// unavailable or fails, so we never silently orphan bucket objects behind a missing manifest.
	deletedObjects := 0
	if (len(chunks) > 0 || len(projections) > 0) && a.deps.ObjectDeleter == nil {
		writeArchiveJSON(w, http.StatusServiceUnavailable, errorBody{Error: "archive object deletion is not configured"})
		return
	}
	if a.deps.ObjectDeleter != nil {
		for _, chunk := range chunks {
			if err := a.deps.ObjectDeleter.DeleteObject(ctx, chunk.ObjectKey); err != nil {
				a.storeFailure(w, err, "delete archive chunk object")
				return
			}
			deletedObjects++
		}
		for _, proj := range projections {
			if err := a.deps.ObjectDeleter.DeleteObject(ctx, proj.ObjectKey); err != nil {
				a.storeFailure(w, err, "delete archive projection object")
				return
			}
			deletedObjects++
		}
	}
	deleted, err := deleter.DeleteSessionArchiveByID(ctx, row.ID)
	if err != nil {
		a.storeFailure(w, err, "delete an archive row")
		return
	}
	if !deleted {
		writeArchiveJSON(w, http.StatusNotFound, archiveNotFound)
		return
	}
	a.recordAudit(ctx, ArchiveAuditEvent{
		WorkspaceID: row.WorkspaceID,
		ArchiveID:   pointer(row.ID),
		SessionID:   row.SessionID,
		ActorUserID: principal.ID,
		Action:      "archive.delete",
		ChunkCount:  len(chunks),
	})
	writeArchiveJSON(w, http.StatusOK, archiveDeleteResponse{
		Deleted:        true,
		SessionID:      row.SessionID,
		DeletedObjects: deletedObjects,
	})
}

// ---- GET /workspaces/{workspaceId}/archives ----

func (a *ArchiveRoutes) listWorkspaceArchives(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	workspaceID := r.PathValue("workspaceId")
	role, ok := a.resolveRole(w, ctx, principal.ID, RoleScope{WorkspaceID: workspaceID})
	if !ok {
		return
	}
	if !CanRead(role) {
		writeArchiveJSON(w, http.StatusForbidden, archiveForbidden)
		return
	}
	wsStore, ok := a.deps.Archives.(archiveWorkspaceStore)
	if !ok {
		writeArchiveJSON(w, http.StatusOK, workspaceArchivesResponse{Archives: []workspaceArchiveSummary{}})
		return
	}
	settings, err := a.deps.Archives.FindWorkspaceArchiveSettings(ctx, workspaceID)
	if errors.Is(err, ErrNotFound) {
		writeArchiveJSON(w, http.StatusNotFound, archiveNotFound)
		return
	}
	if err != nil {
		a.storeFailure(w, err, "read workspace archive settings")
		return
	}
	rows, flags, err := wsStore.ListWorkspaceArchivesWithEncodings(ctx, workspaceID)
	if err != nil {
		a.storeFailure(w, err, "list workspace archives")
		return
	}
	out := make([]workspaceArchiveSummary, 0, len(rows))
	var totalBytes int64
	for _, row := range rows {
		totalBytes += row.TotalBytes
		admitted, ok := a.archiveMachineAdmits(w, ctx, principal.ID, row)
		if !ok {
			return
		}
		if !admitted {
			continue
		}
		enc := flags[row.ID]
		out = append(out, workspaceArchiveSummary{
			ID:              row.ID,
			SessionID:       row.SessionID,
			WorkspaceID:     row.WorkspaceID,
			OwnerUserID:     row.OwnerUserID,
			MachineID:       row.MachineID,
			Vendor:          string(row.Vendor),
			Status:          string(row.Status),
			ChunkCount:      row.ChunkCount,
			TotalBytes:      row.TotalBytes,
			HasRawChunks:    enc.HasRaw,
			HasSealedChunks: enc.HasSealed,
			ParentSessionID: row.ParentSessionID,
			CreatedAt:       row.CreatedAt,
			UpdatedAt:       row.UpdatedAt,
		})
	}
	writeArchiveJSON(w, http.StatusOK, workspaceArchivesResponse{
		Archives:   out,
		TotalBytes: totalBytes,
		QuotaBytes: settings.ArchiveQuotaBytes,
	})
}

// ---- POST /archives/{sessionId}/fork ----

func (a *ArchiveRoutes) forkArchive(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	sessionID := r.PathValue("sessionId")
	members, ok := readArchiveBody(w, r, false)
	if !ok {
		return
	}
	targetMachineID, newSessionID, cwd, ok := decodeFork(members)
	if !ok {
		writeArchiveJSON(w, http.StatusBadRequest, archiveBadRequest)
		return
	}
	archive, ok := a.findArchive(w, ctx, principal.ID, sessionID)
	if !ok {
		return
	}

	target, err := a.deps.Store.FindMachine(ctx, targetMachineID)
	if errors.Is(err, ErrNotFound) || (err == nil && target.WorkspaceID != archive.WorkspaceID) {
		writeArchiveJSON(w, http.StatusBadRequest, archiveForkOffsite)
		return
	}
	if err != nil {
		a.storeFailure(w, err, "read the fork's target machine")
		return
	}

	// The source machine's own check (issue #875: a user the source machine denies must not read its
	// history back out through a fork onto another machine) is findArchive's gate above, which every
	// archive route now shares (#139). It answers the concealing 404 rather than the 403 this route
	// used to write here.
	/*
	   `CanWrite` on the **target machine** (issue #875).

	   A fork is a request to start an agent on a named host -- it ends in `session.fork` on that
	   machine's uplink, a few lines below -- so it is the machine's authorization that applies, not
	   the workspace's. This route used to resolve a *workspace* scope, which ignored the machine's
	   role grid and its explicit `denied` overrides: a workspace admin whom the machine's owner had
	   denied could still make it resume a conversation in a directory of their choosing. A machine
	   scope gates itself -- ownership first, then the sharing switch, then the `denied` floor, then
	   share and grid -- so the hand-written sharing check this replaced is part of it now.

	   Write, not read: an observer may watch a machine's sessions and must not start one. The daemon
	   repeats the gate against its own copy of the roles (see `requestedBy`), so a relay that got
	   this wrong would still not be the only line.
	*/
	targetRole, ok := a.resolveRole(w, ctx, principal.ID, RoleScope{MachineID: target.ID, WorkspaceID: archive.WorkspaceID})
	if !ok {
		return
	}
	if !CanWrite(targetRole) {
		writeArchiveJSON(w, http.StatusForbidden, archiveForbidden)
		return
	}

	// The new id must be free on *both* tables. A daemon told to resume into an id that already
	// names a session would either be refused locally or, worse, adopt someone else's.
	// Errors first, then the verdict. `Promise.all` rejects if *either* lookup throws, so a
	// collision reported while the other read was failing would be a different answer from the
	// TypeScript's -- and a 409 tells the caller to pick a new id, which does not fix an outage.
	_, sessionErr := a.deps.Store.FindSession(ctx, newSessionID)
	_, archiveErr := a.deps.Archives.FindSessionArchive(ctx, newSessionID)
	if sessionErr != nil && !errors.Is(sessionErr, ErrNotFound) {
		a.storeFailure(w, sessionErr, "check the fork's new session id")
		return
	}
	if archiveErr != nil && !errors.Is(archiveErr, ErrNotFound) {
		a.storeFailure(w, archiveErr, "check the fork's new archive id")
		return
	}
	if sessionErr == nil || archiveErr == nil {
		writeArchiveJSON(w, http.StatusConflict, archiveForkCollision)
		return
	}

	// Emitted, never awaited, and a relay with no emitter still answers 200. That matches the
	// TypeScript route, whose `shareEvents?.emit` is optional and whose listener swallows: the
	// fork is a *request* to a machine that may be offline, so the response says the request was
	// accepted, not that a daemon acted on it.
	if a.deps.Emitter != nil {
		a.deps.Emitter.emitArchiveEvent(ctx, target.ID, archive.WorkspaceID, "session.fork", sessionForkEvent{
			Type: "session.fork", ArchiveSessionID: sessionID, NewSessionID: newSessionID,
			ParentSessionID: sessionID, Vendor: string(archive.Vendor), CWD: cwd,
			WorkspaceID: archive.WorkspaceID, RequestedBy: principal.ID,
		})
	}
	writeArchiveJSON(w, http.StatusOK, struct {
		NewSessionID string `json:"newSessionId"`
		ArchiveID    string `json:"archiveId"`
	}{NewSessionID: newSessionID, ArchiveID: archive.ID})
}

// ---- POST /archives/{sessionId}/rotate-key ----

func (a *ArchiveRoutes) rotateKey(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	sessionID := r.PathValue("sessionId")
	// The one route whose body may be absent entirely (`request.body ?? {}`): a rotation with no
	// operation id and no lease is a legitimate request.
	members, ok := readArchiveBody(w, r, true)
	if !ok {
		return
	}
	operationID, lease, ok := decodeRotateKey(members)
	if !ok {
		writeArchiveJSON(w, http.StatusBadRequest, archiveBadRequest)
		return
	}
	archive, ok := a.findArchive(w, ctx, principal.ID, sessionID)
	if !ok {
		return
	}
	role, ok := a.resolveRole(w, ctx, principal.ID, RoleScope{WorkspaceID: archive.WorkspaceID, SessionID: sessionID})
	if !ok {
		return
	}
	if principal.ID != archive.OwnerUserID && !CanManage(role) {
		writeArchiveJSON(w, http.StatusForbidden, archiveForbidden)
		return
	}
	// Lenient: a user device rotates on revocation and holds no lease. A daemon always presents
	// one, so a superseded host cannot burn epochs here.
	if _, ok := a.refuseWithoutLease(w, ctx, archive, lease, leaseLenient); !ok {
		return
	}

	newKeyID, err := a.deps.Archives.IncrementArchiveKeyID(ctx, archive.ID, operationID)
	if errors.Is(err, ErrNotFound) {
		writeArchiveJSON(w, http.StatusNotFound, archiveNotFound)
		return
	}
	if err != nil {
		a.storeFailure(w, err, "advance an archive's key epoch")
		return
	}

	a.notifyArchiveWriter(ctx, archive, newKeyID)
	writeArchiveJSON(w, http.StatusOK, struct {
		NewKeyID int `json:"newKeyId"`
	}{NewKeyID: newKeyID})
}

func (a *ArchiveRoutes) notifyArchiveWriter(ctx context.Context, archive SessionArchive, newKeyID int) {
	if a.deps.Emitter == nil {
		return
	}
	machineID, err := a.producingMachine(ctx, archive.MachineID, archive.SessionID)
	if err != nil {
		a.deps.log().Warn("relay: could not locate the archive writer after rotation", "archive", archive.ID, "error", err)
		return
	}
	if machineID == "" {
		return
	}
	machine, err := a.deps.Store.FindMachine(ctx, machineID)
	if errors.Is(err, ErrNotFound) {
		return
	}
	if err != nil {
		a.deps.log().Warn("relay: could not read the archive writer's workspace after rotation", "archive", archive.ID, "error", err)
		return
	}
	// Retained archives still belong to their original workspace after a machine moves.
	if machine.WorkspaceID != archive.WorkspaceID {
		return
	}
	a.deps.Emitter.emitArchiveEvent(ctx, machineID, archive.WorkspaceID, "session.rotate-key", sessionRotateKeyEvent{
		Type: "session.rotate-key", SessionID: archive.SessionID, ArchiveID: archive.ID, NewKeyID: newKeyID,
	})
}

// ---- POST /archives/{sessionId}/chunks ----

// registerChunk claims a chunk slot and mints the presigned PUT for it.
//
// This is the route the object key's epoch segment exists for, and the two steps that make it
// sound are in a deliberate order:
//
//  1. The lease verdict is **kept**, not discarded. Its `FenceEpoch` is the epoch the key is
//     stamped with, read in the same call the verdict was decided from -- a second fence read
//     could observe a different epoch and address this writer's ciphertext where its own row does
//     not point.
//  2. The `expectedKeyId` compare below is a *fast rejection*. The authoritative one is inside
//     RegisterArchiveChunk, which compares and writes in one serializable transaction so a
//     rotation cannot land between them and stamp this chunk with an epoch that wraps a different
//     key.
func (a *ArchiveRoutes) registerChunk(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	sessionID := r.PathValue("sessionId")
	members, ok := readArchiveBody(w, r, false)
	if !ok {
		return
	}
	index, expectedKeyID, lease, ok := decodeChunkRegister(members)
	if !ok {
		writeArchiveJSON(w, http.StatusBadRequest, archiveBadRequest)
		return
	}
	row, settings, ok := a.findActiveArchive(w, ctx, principal.ID, sessionID)
	if !ok {
		return
	}
	role, ok := a.resolveRole(w, ctx, principal.ID, RoleScope{WorkspaceID: row.WorkspaceID, SessionID: sessionID})
	if !ok {
		return
	}
	if !canMutateArchive(principal.ID, row, role) {
		writeArchiveJSON(w, http.StatusForbidden, archiveForbidden)
		return
	}
	// Strict: only a daemon registers chunks, so once the identity has been claimed an unfenced
	// registration is a writer that is not the lease holder.
	admitted, ok := a.refuseWithoutLease(w, ctx, row, lease, leaseStrict)
	if !ok {
		return
	}
	// Per-workspace storage quota (#169 §D Q8).
	if !a.withinWorkspaceQuota(w, ctx, row.WorkspaceID, settings.ArchiveQuotaBytes, 0) {
		return
	}

	keyID := row.CurrentKeyID
	if expectedKeyID != nil && *expectedKeyID != keyID {
		writeArchiveJSON(w, http.StatusConflict, archiveKeyEpoch)
		return
	}
	encoding := EncodingSealed
	if settings.ArchiveMode == ArchiveModeRaw {
		encoding = EncodingRaw
	}
	objectKey := a.deps.Storage.ObjectKeyFor(ChunkObjectKeyInput{
		WorkspaceID: row.WorkspaceID, SessionID: sessionID,
		KeyID: keyID, Index: index, FenceEpoch: admitted.FenceEpoch,
	})

	chunk, err := a.deps.Archives.RegisterArchiveChunk(ctx, RegisterChunkInput{
		ArchiveID: row.ID, Index: index, KeyID: keyID, ObjectKey: objectKey,
		FenceEpoch: admitted.FenceEpoch, Encoding: encoding, ExpectedKeyID: expectedKeyID,
	})
	if errors.Is(err, ErrArchiveKeyEpochChanged) {
		writeArchiveJSON(w, http.StatusConflict, archiveKeyEpoch)
		return
	}
	if err != nil {
		a.storeFailure(w, err, "register a chunk")
		return
	}
	// Already-confirmed chunks are immutable, so the store hands the existing row back untouched;
	// re-registering that index would overwrite sealed ciphertext.
	if chunk.Confirmed {
		writeArchiveJSON(w, http.StatusConflict, archiveChunkSealed)
		return
	}

	// Presigned from the **stored** key, not the one computed above. They are equal on this path
	// and the discipline is what makes an already-claimed slot -- whose row may name an older key
	// shape -- addressable at all.
	putURL, err := a.deps.Storage.PresignPut(chunk.ObjectKey)
	if err != nil {
		a.storeFailure(w, err, "presign a chunk upload")
		return
	}
	var putHeaders map[string]string
	if sse, ok := a.deps.Storage.(archiveSSEHeaders); ok {
		putHeaders = sse.PutHeaders()
	}
	respEncoding := chunk.Encoding
	if respEncoding == "" {
		respEncoding = encoding
	}
	writeArchiveJSON(w, http.StatusOK, chunkRegisterResponse{
		Index: chunk.Index, ObjectKey: chunk.ObjectKey, KeyID: chunk.KeyID,
		Encoding: string(respEncoding), PutURL: putURL, PutHeaders: putHeaders,
		TTLSeconds: a.deps.Storage.URLTTLSeconds(),
	})
}

// ---- PUT /archives/{sessionId}/chunks/{index} ----

func (a *ArchiveRoutes) confirmChunk(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	sessionID := r.PathValue("sessionId")
	// `strconv.Atoi` rather than JavaScript's `Number()`. Stricter in three corners the other
	// implementation accepts -- `" 1 "`, `"0x10"` and `"1e2"` -- and stricter is the safe
	// direction: each is 400 here and a chunk index there. Recorded rather than matched, because
	// reproducing `Number()` means reimplementing it.
	index, err := strconv.Atoi(r.PathValue("index"))
	if err != nil || index < 0 {
		writeArchiveJSON(w, http.StatusBadRequest, archiveBadRequest)
		return
	}
	members, ok := readArchiveBody(w, r, false)
	if !ok {
		return
	}
	confirm, ok := decodeChunkConfirm(members)
	if !ok {
		writeArchiveJSON(w, http.StatusBadRequest, archiveBadRequest)
		return
	}
	row, _, ok := a.findActiveArchive(w, ctx, principal.ID, sessionID)
	if !ok {
		return
	}
	role, ok := a.resolveRole(w, ctx, principal.ID, RoleScope{WorkspaceID: row.WorkspaceID, SessionID: sessionID})
	if !ok {
		return
	}
	if !canMutateArchive(principal.ID, row, role) {
		writeArchiveJSON(w, http.StatusForbidden, archiveForbidden)
		return
	}
	admitted, ok := a.refuseWithoutLease(w, ctx, row, confirm.Lease, leaseStrict)
	if !ok {
		return
	}
	if settings, err := a.deps.Archives.FindWorkspaceArchiveSettings(ctx, row.WorkspaceID); err == nil && settings.ArchiveQuotaBytes > 0 {
		if !a.withinWorkspaceQuota(w, ctx, row.WorkspaceID, settings.ArchiveQuotaBytes, int64(confirm.Size)) {
			return
		}
	}

	chunk, err := a.deps.Archives.ConfirmArchiveChunk(ctx, ConfirmChunkInput{
		ArchiveID: row.ID, Index: index, Nonce: confirm.Nonce, Size: confirm.Size,
		ExpectedKeyID: confirm.ExpectedKeyID, FenceEpoch: admitted.FenceEpoch,
		Encoding: confirm.Encoding, SHA256: confirm.SHA256,
	})
	if errors.Is(err, ErrNotFound) {
		writeArchiveJSON(w, http.StatusNotFound, archiveNotFound)
		return
	}
	if err != nil {
		a.storeFailure(w, err, "confirm a chunk")
		return
	}
	// The slot was re-stamped by a later writer, so this confirmation belongs to ciphertext that is
	// no longer referenced.
	if confirm.ExpectedKeyID != nil && chunk.KeyID != *confirm.ExpectedKeyID {
		writeArchiveJSON(w, http.StatusConflict, archiveKeyEpoch)
		return
	}
	// #156 1c.1: refuse when the slot's admitting fence epoch disagrees with this writer's lease.
	if admitted.FenceEpoch != nil && (chunk.FenceEpoch == nil || *chunk.FenceEpoch != *admitted.FenceEpoch) {
		writeArchiveJSON(w, http.StatusConflict, archiveFenceMismatch)
		return
	}
	// #169 §4.1: refuse when the daemon-asserted encoding disagrees with what registration bound.
	if chunk.Encoding != "" && chunk.Encoding != confirm.Encoding {
		writeArchiveJSON(w, http.StatusConflict, archiveEncodingMismatch)
		return
	}
	writeArchiveJSON(w, http.StatusOK, chunkInfo{
		Index: chunk.Index, KeyID: chunk.KeyID, Nonce: chunk.Nonce,
		Size: chunk.Size, Confirmed: chunk.Confirmed,
		Encoding: string(chunk.Encoding), SHA256: chunk.SHA256,
	})
}

// ---- POST /archives/{sessionId}/keywraps ----

func (a *ArchiveRoutes) putKeyWrap(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	sessionID := r.PathValue("sessionId")
	members, ok := readArchiveBody(w, r, false)
	if !ok {
		return
	}
	wrap, lease, ok := decodeKeyWrap(members)
	if !ok {
		writeArchiveJSON(w, http.StatusBadRequest, archiveBadRequest)
		return
	}
	row, ok := a.findArchive(w, ctx, principal.ID, sessionID)
	if !ok {
		return
	}
	role, ok := a.resolveRole(w, ctx, principal.ID, RoleScope{WorkspaceID: row.WorkspaceID, SessionID: sessionID})
	if !ok {
		return
	}
	if !CanWrite(role) {
		writeArchiveJSON(w, http.StatusForbidden, archiveForbidden)
		return
	}
	if wrap.Recipient == WrapOwner && principal.ID != row.OwnerUserID && !CanManage(role) {
		writeArchiveJSON(w, http.StatusForbidden, archiveForbidden)
		return
	}
	if wrap.Recipient == WrapOrg && !CanManage(role) {
		writeArchiveJSON(w, http.StatusForbidden, archiveForbidden)
		return
	}
	if wrap.Recipient == WrapRelay {
		if ok := a.admitRelayWrap(w, ctx, principal, row, wrap); !ok {
			return
		}
	}
	// Lenient: a user device re-wraps after recovery changes. A fenced daemon's wrap would
	// overwrite the surviving writer's wrap for the same epoch, so its lease is enforced.
	if _, ok := a.refuseWithoutLease(w, ctx, row, lease, leaseLenient); !ok {
		return
	}

	wrap.ArchiveID = row.ID
	if err := a.deps.Archives.UpsertArchiveKeyWrap(ctx, wrap); err != nil {
		a.storeFailure(w, err, "deposit a key wrap")
		return
	}
	writeArchiveJSON(w, http.StatusOK, struct {
		OK bool `json:"ok"`
	}{OK: true})
}

// ---- GET /archives/{sessionId}/contents ----

// readContents hands back a presigned GET per confirmed chunk plus the material to unwrap them.
//
// Every URL is minted from `ArchiveChunk.objectKey` as stored. Recomputing the key here would
// silently break every chunk written under a different key shape -- which is precisely what the
// fence epoch introduced -- so the row is the only address there is.
func (a *ArchiveRoutes) readContents(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	sessionID := r.PathValue("sessionId")
	row, ok := a.findArchive(w, ctx, principal.ID, sessionID)
	if !ok {
		return
	}
	machineID, err := a.producingMachine(ctx, row.MachineID, row.SessionID)
	if err != nil {
		a.storeFailure(w, err, "read the archive's producing machine")
		return
	}
	role, ok := a.resolveArchiveRole(w, ctx, principal.ID, row, machineID)
	if !ok {
		return
	}
	if !CanRead(role) {
		writeArchiveJSON(w, http.StatusForbidden, archiveForbidden)
		return
	}

	query := r.URL.Query()
	grantMachineID := query.Get("grantMachineId")
	grantSessionID := query.Get("grantSessionId")
	// A read naming the grants to use is the fork restore, which opens grants with the *machine's*
	// key. Relay re-seals go to user devices and would only fail that open, so it gets none.
	namedGrants := grantMachineID != "" && grantSessionID != ""

	all, err := a.deps.Archives.ListArchiveChunks(ctx, row.ID)
	if err != nil {
		a.storeFailure(w, err, "list an archive's chunks")
		return
	}
	chunks := make([]ArchiveChunk, 0, len(all))
	for _, chunk := range all {
		if chunk.Confirmed {
			chunks = append(chunks, chunk)
		}
	}

	// Presigned-GET discipline (#169 decision 2 / §D Q3): `/contents` returns bearer URLs (and in
	// raw mode, bearer URLs for plaintext transcripts), so never allow intermediary/browser caches
	// to store the response or the fetched objects.
	w.Header().Set("Cache-Control", "no-store")

	effectiveTTL := a.deps.Storage.URLTTLSeconds()
	hasRaw := false
	hasSealed := false
	presignRead := func(objectKey string, encoding ArchiveChunkEncoding) (string, error) {
		if encoding == EncodingRaw {
			hasRaw = true
		} else {
			hasSealed = true
		}
		if rp, ok := a.deps.Storage.(archiveRawPresigner); ok {
			ttl := a.deps.Storage.URLTTLSeconds()
			if encoding == EncodingRaw {
				ttl = rp.RawURLTTLSeconds()
			}
			signed, usedTTL, err := rp.PresignGetWithOptions(objectKey, PresignGetOptions{
				TTLSeconds:           ttl,
				ResponseCacheControl: "private, no-store",
			})
			if err != nil {
				return "", err
			}
			if usedTTL > 0 && usedTTL < effectiveTTL {
				effectiveTTL = usedTTL
			}
			return signed, nil
		}
		return a.deps.Storage.PresignGet(objectKey)
	}

	presigned := make([]archiveChunkEntry, 0, len(chunks))
	sealedChunks := make([]ArchiveChunk, 0, len(chunks))
	for _, chunk := range chunks {
		enc := chunk.Encoding
		if enc == "" {
			enc = EncodingSealed
		}
		getURL, err := presignRead(chunk.ObjectKey, enc)
		if err != nil {
			a.storeFailure(w, err, "presign a chunk download")
			return
		}
		presigned = append(presigned, archiveChunkEntry{
			Index: chunk.Index, KeyID: chunk.KeyID, Nonce: chunk.Nonce, Size: chunk.Size,
			Encoding: string(enc), SHA256: chunk.SHA256, GetURL: getURL,
		})
		if enc != EncodingRaw {
			sealedChunks = append(sealedChunks, chunk)
		}
	}

	keyIDs := distinctKeyIDs(sealedChunks)

	// The newest confirmed portable transcript, presigned from its stored key like a chunk. Its
	// epoch joins the set the unwraps are gathered for when sealed, or a projection sealed after a
	// rotation whose chunks all predate it would be handed out with no key that opens it.
	projections, err := a.deps.Archives.ListArchiveProjections(ctx, row.ID)
	if err != nil {
		a.storeFailure(w, err, "list an archive's projections")
		return
	}
	var projection *archiveProjectionEntry
	var projectionEncoding ArchiveChunkEncoding
	if latest, ok := latestConfirmedProjection(projections); ok {
		enc := latest.Encoding
		if enc == "" {
			enc = EncodingSealed
		}
		projectionEncoding = enc
		getURL, err := presignRead(latest.ObjectKey, enc)
		if err != nil {
			a.storeFailure(w, err, "presign a projection download")
			return
		}
		projection = &archiveProjectionEntry{
			Revision: latest.Revision, KeyID: latest.KeyID, Nonce: latest.Nonce,
			Size: latest.Size, Encoding: string(enc), SHA256: latest.SHA256,
			CoversBytes: projectionCovers(latest), GetURL: getURL,
		}
		if enc != EncodingRaw {
			// Every epoch from 0 to the projection's own joins the set: the gate below requires a key
			// for each of them, so the unwraps for each have to be gathered or a caller who holds them
			// all would be refused.
			for epoch := 0; epoch <= latest.KeyID; epoch++ {
				keyIDs = withKeyID(keyIDs, epoch)
			}
		}
	}

	unwraps := []archiveUnwrap{}
	// Whether the unwraps came from grants the *caller* chose by machine and session. Those carry
	// matching epoch numbers but nothing ties their boxed keys to this archive -- the fork restore
	// legitimately names the new session's id -- so they can open whatever chunks they really open,
	// but they cannot vouch for the projection, where an epoch number alone is the whole check.
	callerChoseGrants := false
	if grantMachineID != "" && grantSessionID != "" {
		// The caller names the machine whose grants to read, so that machine's permissions apply
		// (#139): grants on a machine that denies the caller are exactly what `/machines/{id}/keys`
		// refuses them, and this must not be a second door to them. Not admitted is not a refusal of
		// the archive -- which the caller may read -- so those grants are simply not consulted.
		// No workspace is named: the grant machine need not be in the archive's workspace, and the
		// lattice widens to the machine's own.
		role, ok := a.resolveRole(w, ctx, principal.ID, RoleScope{MachineID: grantMachineID})
		if !ok {
			return
		}
		if !CanRead(role) {
			grantMachineID = ""
		}
	}
	if grantMachineID != "" && grantSessionID != "" {
		grants, err := a.deps.Archives.ListKeyGrants(ctx, grantMachineID, principal.ID)
		if err != nil {
			a.storeFailure(w, err, "list a grantee's key grants")
			return
		}
		unwraps = append(unwraps, grantUnwrapsFor(grants, grantSessionID, keyIDs)...)
		callerChoseGrants = len(unwraps) > 0
	}
	if len(unwraps) == 0 && principal.ID == row.OwnerUserID {
		for _, keyID := range keyIDs {
			wrap, err := a.deps.Archives.FindArchiveKeyWrap(ctx, row.ID, WrapOwner, keyID)
			if errors.Is(err, ErrNotFound) {
				continue
			}
			if err != nil {
				a.storeFailure(w, err, "read an owner key wrap")
				return
			}
			unwraps = append(unwraps, archiveUnwrap{
				Kind: "owner", Boxed: wrap.Boxed, Nonce: wrap.Nonce,
				SenderPublicKey: wrap.SenderPublicKey, KeyID: wrap.KeyID,
			})
		}
	}
	// Which device each consulted grant was sealed to, by epoch: a grant opens on its own device
	// only, so the relay re-seal below must not count one device's grant as covering another's.
	grantDevices := map[int]map[string]bool{}
	if len(unwraps) == 0 {
		machineID := ""
		if row.MachineID != nil {
			machineID = *row.MachineID
		} else if session, err := a.deps.Store.FindSession(ctx, sessionID); err == nil {
			// Legacy archives may predate a persisted `machineId`; keep the fallback, but new
			// archives must not depend on live Session rows (spec §9.1).
			machineID = session.MachineID
		}
		if machineID != "" {
			grants, err := a.deps.Archives.ListKeyGrants(ctx, machineID, principal.ID)
			if err != nil {
				a.storeFailure(w, err, "list a grantee's key grants")
				return
			}
			unwraps = append(unwraps, grantUnwrapsFor(grants, sessionID, keyIDs)...)
			for _, grant := range grants {
				if grant.Scope != "session" || grant.Session() != sessionID || grant.GranteeDeviceID == "" {
					continue
				}
				if grantDevices[grant.Epoch()] == nil {
					grantDevices[grant.Epoch()] = map[string]bool{}
				}
				grantDevices[grant.Epoch()][grant.GranteeDeviceID] = true
			}
		}
	}

	// Relay-held archive keys (issue #980, design note 2026-10-26 addendum D): every epoch the
	// caller holds no grant for is re-sealed from the relay's wrap to the caller's live devices.
	// Only after the whole admission above -- the machine gate in findArchive, then `CanRead` --
	// and decided again on every read, because nothing is stored.
	if !namedGrants {
		served, err := a.relayUnwraps(ctx, principal, row, keyIDs, grantDevices)
		if err != nil {
			a.storeFailure(w, err, "re-seal the relay's archive keys")
			return
		}
		unwraps = append(unwraps, served...)
	}

	// Mechanism C: a workspace manager holding the reconstructed org secret can read any archive
	// whose chunks carry org wraps. Without this the org wraps the daemon writes were never handed
	// back, so org recovery could be provisioned but never used.
	//
	// Deliberately not gated on `unwraps` being empty -- an admin who owns the archive but has lost
	// their USK still needs the org material, and their owner wraps would otherwise crowd it out --
	// nor on the workspace's *current* recovery mode, since archives written while org-key was
	// active keep their wraps and break-glass has to keep working after the mode changes.
	recoveryRole := role
	if (row.MachineID == nil || *row.MachineID == "") && machineID != "" {
		// A legacy archive's organization recovery wraps are governed by its workspace.
		recoveryRole, ok = a.resolveRole(w, ctx, principal.ID, RoleScope{WorkspaceID: row.WorkspaceID})
		if !ok {
			return
		}
	}
	if CanManage(recoveryRole) {
		for _, keyID := range keyIDs {
			wrap, err := a.deps.Archives.FindArchiveKeyWrap(ctx, row.ID, WrapOrg, keyID)
			if errors.Is(err, ErrNotFound) {
				continue
			}
			if err != nil {
				a.storeFailure(w, err, "read an org key wrap")
				return
			}
			unwraps = append(unwraps, archiveUnwrap{
				Kind: "org", Boxed: wrap.Boxed, Nonce: wrap.Nonce,
				SenderPublicKey: wrap.SenderPublicKey, KeyID: wrap.KeyID,
			})
		}
	}

	// **The projection goes only to a caller who holds a key for every epoch it can contain.** The
	// daemon seals the whole reconstructed history under the epoch it was writing at, so a grantee
	// keyed from a later epoch -- holding no wrap for an earlier one -- would otherwise read the
	// earlier epochs' messages through it. The required epochs are **every epoch from 0 to the
	// projection's own**: a run whose chunks never confirmed still put its history into the
	// projection, so the confirmed chunks alone would not name every epoch it holds. A caller
	// refused here gets the chunks, each behind its own epoch, which is exactly what its keys cover.
	if projection != nil && projectionEncoding != EncodingRaw &&
		(callerChoseGrants || !unwrapsCoverEpochs(unwraps, projectionEpochs(projection.KeyID))) {
		projection = nil
	}

	info, err := a.decorate(ctx, row)
	if err != nil {
		a.storeFailure(w, err, "read an archive's recovery material")
		return
	}
	auditEncoding := "sealed"
	switch {
	case hasRaw && hasSealed:
		auditEncoding = "mixed"
	case hasRaw:
		auditEncoding = "raw"
	}
	auditEvent := ArchiveAuditEvent{
		WorkspaceID: row.WorkspaceID,
		ArchiveID:   pointer(row.ID),
		SessionID:   row.SessionID,
		ActorUserID: principal.ID,
		Action:      "contents.mint",
		Encoding:    auditEncoding,
		ChunkCount:  len(presigned),
		TTLSeconds:  effectiveTTL,
	}
	// Raw presigned GETs are bearer credentials for plaintext transcripts (#169 decision 2):
	// fail closed if recording the audit row fails so an un-audited raw mint is never served.
	if hasRaw {
		if err := a.recordAuditStrict(ctx, auditEvent); err != nil {
			a.storeFailure(w, err, "record raw archive access audit event")
			return
		}
	} else {
		a.recordAudit(ctx, auditEvent)
	}
	writeArchiveJSON(w, http.StatusOK, archiveContentsResponse{
		Archive: info, Chunks: presigned, Unwraps: unwraps,
		URLTTLSeconds: effectiveTTL, Projection: projection,
	})
}

// ---- POST /archives/{sessionId}/projections ----

// registerProjection claims a portable-transcript revision's slot and mints its upload URL.
//
// registerChunk's route, decision for decision -- the same ownership, the same strict lease, the
// same fast `expectedKeyId` rejection in front of the transactional one -- because the projection
// is sealed under the same session key and the epoch invariant applies to it unchanged: the key
// that sealed it must be the key wrapped at `(archiveId, keyId, recipient)`.
func (a *ArchiveRoutes) registerProjection(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	sessionID := r.PathValue("sessionId")
	members, ok := readArchiveBody(w, r, false)
	if !ok {
		return
	}
	revision, coversBytes, expectedKeyID, lease, ok := decodeProjectionRegister(members)
	if !ok {
		writeArchiveJSON(w, http.StatusBadRequest, archiveBadRequest)
		return
	}
	row, settings, ok := a.findActiveArchive(w, ctx, principal.ID, sessionID)
	if !ok {
		return
	}
	role, ok := a.resolveRole(w, ctx, principal.ID, RoleScope{WorkspaceID: row.WorkspaceID, SessionID: sessionID})
	if !ok {
		return
	}
	if !canMutateArchive(principal.ID, row, role) {
		writeArchiveJSON(w, http.StatusForbidden, archiveForbidden)
		return
	}
	admitted, ok := a.refuseWithoutLease(w, ctx, row, lease, leaseStrict)
	if !ok {
		return
	}
	if !a.withinWorkspaceQuota(w, ctx, row.WorkspaceID, settings.ArchiveQuotaBytes, 0) {
		return
	}

	keyID := row.CurrentKeyID
	if expectedKeyID != nil && *expectedKeyID != keyID {
		writeArchiveJSON(w, http.StatusConflict, archiveKeyEpoch)
		return
	}
	encoding := EncodingSealed
	if settings.ArchiveMode == ArchiveModeRaw {
		encoding = EncodingRaw
	}
	objectKey := a.deps.Storage.ObjectKeyFor(ChunkObjectKeyInput{
		WorkspaceID: row.WorkspaceID, SessionID: sessionID,
		KeyID: keyID, Index: revision, FenceEpoch: admitted.FenceEpoch, Projection: true,
	})
	// Absent from the request means "unknown", and the row carries 0 for it -- the same value a
	// daemon that does not send the field has always produced. The *response* is where unknown and
	// zero are told apart: see `readContents`.
	var coversBytesInt int64
	if coversBytes != nil {
		coversBytesInt = int64(*coversBytes)
	}
	projection, err := a.deps.Archives.RegisterArchiveProjection(ctx, RegisterProjectionInput{
		ArchiveID: row.ID, Revision: revision, KeyID: keyID, ObjectKey: objectKey,
		FenceEpoch: admitted.FenceEpoch, Encoding: encoding,
		CoversBytes: coversBytesInt, ExpectedKeyID: expectedKeyID,
	})
	if errors.Is(err, ErrArchiveKeyEpochChanged) {
		writeArchiveJSON(w, http.StatusConflict, archiveKeyEpoch)
		return
	}
	if err != nil {
		a.storeFailure(w, err, "register a projection")
		return
	}
	// A confirmed revision is immutable: its ciphertext is what readers already render.
	if projection.Confirmed {
		writeArchiveJSON(w, http.StatusConflict, archiveProjSealed)
		return
	}
	putURL, err := a.deps.Storage.PresignPut(projection.ObjectKey)
	if err != nil {
		a.storeFailure(w, err, "presign a projection upload")
		return
	}
	var putHeaders map[string]string
	if sse, ok := a.deps.Storage.(archiveSSEHeaders); ok {
		putHeaders = sse.PutHeaders()
	}
	respEncoding := projection.Encoding
	if respEncoding == "" {
		respEncoding = encoding
	}
	writeArchiveJSON(w, http.StatusOK, projectionRegisterResponse{
		Revision: projection.Revision, ObjectKey: projection.ObjectKey, KeyID: projection.KeyID,
		Encoding: string(respEncoding), PutURL: putURL, PutHeaders: putHeaders,
		TTLSeconds: a.deps.Storage.URLTTLSeconds(),
	})
}

// ---- PUT /archives/{sessionId}/projections/{revision} ----

func (a *ArchiveRoutes) confirmProjection(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	sessionID := r.PathValue("sessionId")
	revision, err := strconv.Atoi(r.PathValue("revision"))
	if err != nil || revision < 1 {
		writeArchiveJSON(w, http.StatusBadRequest, archiveBadRequest)
		return
	}
	members, ok := readArchiveBody(w, r, false)
	if !ok {
		return
	}
	// `ProjectionConfirmRequest` is `ChunkConfirmRequest`'s shape exactly.
	confirm, ok := decodeChunkConfirm(members)
	if !ok {
		writeArchiveJSON(w, http.StatusBadRequest, archiveBadRequest)
		return
	}
	row, _, ok := a.findActiveArchive(w, ctx, principal.ID, sessionID)
	if !ok {
		return
	}
	role, ok := a.resolveRole(w, ctx, principal.ID, RoleScope{WorkspaceID: row.WorkspaceID, SessionID: sessionID})
	if !ok {
		return
	}
	if !canMutateArchive(principal.ID, row, role) {
		writeArchiveJSON(w, http.StatusForbidden, archiveForbidden)
		return
	}
	admitted, ok := a.refuseWithoutLease(w, ctx, row, confirm.Lease, leaseStrict)
	if !ok {
		return
	}
	if settings, err := a.deps.Archives.FindWorkspaceArchiveSettings(ctx, row.WorkspaceID); err == nil && settings.ArchiveQuotaBytes > 0 {
		if !a.withinWorkspaceQuota(w, ctx, row.WorkspaceID, settings.ArchiveQuotaBytes, int64(confirm.Size)) {
			return
		}
	}
	projection, err := a.deps.Archives.ConfirmArchiveProjection(ctx, ConfirmProjectionInput{
		ArchiveID: row.ID, Revision: revision, Nonce: confirm.Nonce, Size: confirm.Size,
		ExpectedKeyID: confirm.ExpectedKeyID, FenceEpoch: admitted.FenceEpoch,
		Encoding: confirm.Encoding, SHA256: confirm.SHA256,
	})
	if errors.Is(err, ErrNotFound) {
		writeArchiveJSON(w, http.StatusNotFound, archiveNotFound)
		return
	}
	if err != nil {
		a.storeFailure(w, err, "confirm a projection")
		return
	}
	if confirm.ExpectedKeyID != nil && projection.KeyID != *confirm.ExpectedKeyID {
		writeArchiveJSON(w, http.StatusConflict, archiveKeyEpoch)
		return
	}
	if admitted.FenceEpoch != nil && (projection.FenceEpoch == nil || *projection.FenceEpoch != *admitted.FenceEpoch) {
		writeArchiveJSON(w, http.StatusConflict, archiveFenceMismatch)
		return
	}
	if projection.Encoding != "" && projection.Encoding != confirm.Encoding {
		writeArchiveJSON(w, http.StatusConflict, archiveEncodingMismatch)
		return
	}
	writeArchiveJSON(w, http.StatusOK, projectionInfo{
		Revision: projection.Revision, KeyID: projection.KeyID, Nonce: projection.Nonce,
		Size: projection.Size, Confirmed: projection.Confirmed,
		Encoding: string(projection.Encoding), SHA256: projection.SHA256,
	})
}

// projectionCovers is what the contents route reports for a confirmed revision's coverage.
//
// `nil` -- the member omitted -- for a row carrying 0, because 0 is what the column defaults to and
// both "the daemon said nothing" and "there was no raw transcript yet" land there. Reporting 0 would
// tell a browser the projection covers no bytes of a non-empty archive, which would send it to the
// raw reader for an archive that is perfectly current. `.optional()` on the wire is where unknown
// lives, and a projection whose coverage is unknown is preferred, not distrusted.
func projectionCovers(projection ArchiveProjection) *int64 {
	if projection.CoversBytes <= 0 {
		return nil
	}
	value := projection.CoversBytes
	return &value
}

// withKeyID adds one epoch to an ascending set, keeping it ascending and distinct.
func withKeyID(keyIDs []int, keyID int) []int {
	for _, existing := range keyIDs {
		if existing == keyID {
			return keyIDs
		}
	}
	keyIDs = append(keyIDs, keyID)
	sort.Ints(keyIDs)
	return keyIDs
}

// ---- relay-held archive keys (issue #980) ----

// relayHolds reports whether the relay may hold and serve this archive's keys: it has a grant key,
// and the archive's workspace is `trusted`. A workspace that cannot be read is an error, not a no.
func (a *ArchiveRoutes) relayHolds(ctx context.Context, row SessionArchive) (bool, error) {
	if a.deps.GrantKey == nil {
		return false, nil
	}
	settings, err := a.deps.Archives.FindWorkspaceArchiveSettings(ctx, row.WorkspaceID)
	if errors.Is(err, ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return settings.Trusted, nil
}

// admitRelayWrap applies addendum C's deposit rules to a `recipient: "relay"` wrap, answering the
// refusal itself. Runs after findArchive and the workspace `CanWrite`, so the caller is already
// someone the producing machine admits.
//
//  1. The relay must hold a grant key and the workspace must be trusted -- otherwise 403 and
//     nothing is stored, so an untrusted workspace never has a relay wrap at all.
//  2. Only the archive's owner (the user the daemon authenticates as) may deposit it. A relay wrap
//     is what every reader is served, so a workspace manager -- who may deposit an org wrap --
//     must not be able to name the key behind it.
//  3. The box must open under the relay's current key against the sender it names, to exactly a
//     32-byte session key, or the answer is 400. A wrap for a retired key, or garbage, is refused
//     rather than stored and skipped (or served).
func (a *ArchiveRoutes) admitRelayWrap(w http.ResponseWriter, ctx context.Context, principal auth.Principal, row SessionArchive, wrap UpsertKeyWrapInput) bool {
	holds, err := a.relayHolds(ctx, row)
	if err != nil {
		a.storeFailure(w, err, "read a workspace's trust mode")
		return false
	}
	if !holds || principal.ID != row.OwnerUserID {
		writeArchiveJSON(w, http.StatusForbidden, archiveForbidden)
		return false
	}
	key, ok := a.deps.GrantKey.openBox(wrap.Boxed, wrap.Nonce, wrap.SenderPublicKey)
	defer clear(key)
	// An authenticated box is not yet a session key: anything else would be re-sealed to every
	// reader, and the archive reader takes the first unwrap that opens as the epoch's key.
	if !ok || len(key) != archiveSessionKeyBytes {
		writeArchiveJSON(w, http.StatusBadRequest, archiveBadRequest)
		return false
	}
	return true
}

// archiveSessionKeyBytes is the length of K_s, a secretbox key.
const archiveSessionKeyBytes = 32

// relayUnwraps re-seals the relay's archive wraps to the caller's live devices, for every
// (epoch, device) in `keyIDs` that `held` -- the devices the daemon's own grants were sealed to, by
// epoch -- does not already cover. Coverage is per device, as on `/keys`: device A's grant does not
// open on device B. And only a grant counts, because it is the only kind a device opens on its
// own: an owner wrap needs the account root and an org wrap the reconstructed org secret, and an
// owner who has lost their root is exactly the reader this exists for (#649). Returns nothing for
// a caller that is not a user, a relay with no grant key, or an archive outside a trusted
// workspace.
//
// Each re-seal is a `grant` unwrap whose sender is the relay's grant key -- the archive reader opens
// a grant with the device key against the sender it is given -- and is never stored. A wrap that
// does not open (sealed before a key replacement) is skipped and logged rather than failing a read
// the caller's other material may still serve.
func (a *ArchiveRoutes) relayUnwraps(ctx context.Context, principal auth.Principal, row SessionArchive, keyIDs []int, held map[int]map[string]bool) ([]archiveUnwrap, error) {
	if !principal.IsUser() || len(keyIDs) == 0 {
		return nil, nil
	}
	holds, err := a.relayHolds(ctx, row)
	if err != nil || !holds {
		return nil, err
	}
	var devices []DeviceKey
	resolved := false
	key := a.deps.GrantKey
	var out []archiveUnwrap
	for _, keyID := range keyIDs {
		wrap, err := a.deps.Archives.FindArchiveKeyWrap(ctx, row.ID, WrapRelay, keyID)
		if errors.Is(err, ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if !resolved {
			resolved = true
			user, err := a.deps.Store.FindUser(ctx, principal.ID)
			if errors.Is(err, ErrNotFound) {
				return nil, nil
			}
			if err != nil {
				return nil, err
			}
			devices = readerDevices(user.Devices, principal.DeviceID)
		}
		if len(devices) == 0 {
			return nil, nil
		}
		sessionKey, ok := key.openBox(wrap.Boxed, wrap.Nonce, wrap.SenderPublicKey)
		if !ok || len(sessionKey) != archiveSessionKeyBytes {
			clear(sessionKey)
			a.deps.log().Warn("relay: a relay-held archive wrap did not open to a session key under the current grant key",
				"archive", row.ID, "keyId", keyID)
			continue
		}
		for _, device := range devices {
			if held[keyID][device.DeviceID] {
				continue
			}
			boxed, nonce, ok := key.sealTo(sessionKey, device.PublicKey)
			if !ok {
				continue
			}
			out = append(out, archiveUnwrap{
				Kind: "grant", Boxed: boxed, Nonce: nonce, SenderPublicKey: key.PublicKey(), KeyID: keyID,
			})
		}
		clear(sessionKey)
	}
	return out, nil
}

// ---- shared handler helpers ----

// findArchive reads an archive the producing machine lets this caller reach, or answers 404.
//
// Every route that names an existing archive comes through here, so this is where the owner
// decision on issue #139 (2026-10-26) is applied once rather than ten times: **a machine-level deny
// also covers that machine's archives.** A caller the producing machine does not admit -- an
// explicit `denied` share, a role-grid `none` with no by-name grant to override it, or a machine
// whose sharing switch is off -- is answered exactly as if the archive did not exist: the same 404,
// byte for byte, that a miss gets. That is this plane's spelling of the machine plane's
// concealment (machines.go, `conceal`): a refusal a caller can tell apart from not-found would
// confirm that the session was archived at all.
//
// It runs **before** anything else the route reads, because each later refusal is an oracle of its
// own: patchArchive's `archive disabled` 403, findActiveArchive's 409 for a finished archive, and
// the routes' own 403s would all tell a denied caller the row is there.
//
// # What the 404 does not hide, stated rather than left to be discovered
//
// Two routes take a session id as an id to *claim* rather than one to read: createArchive's
// idempotent insert and the fork's `newSessionId` collision check. Both key on a globally unique
// column, so an admitted caller who probes them still learns the one bit "some archive holds this
// id" -- the occupancy bit createArchive's comment already concedes for the cross-workspace case.
// Nothing else about the archive is disclosed, and the probe needs a session id, which is random.
// Nor is the gate constant-time: a denied hit does lattice reads a miss does not, and a failure in
// those reads is a 500 where a miss is a 404. Both fail closed; neither reveals contents.
//
// It does not replace the routes' own checks. Being admitted by the machine is necessary, not
// sufficient: the workspace role still decides who may manage, rotate or write, exactly as before.
// See archiveMachineAdmits for the scope, and for archives with no recorded machine.
func (a *ArchiveRoutes) findArchive(w http.ResponseWriter, ctx context.Context, principalID, sessionID string) (SessionArchive, bool) {
	row, err := a.deps.Archives.FindSessionArchive(ctx, sessionID)
	if errors.Is(err, ErrNotFound) {
		writeArchiveJSON(w, http.StatusNotFound, archiveNotFound)
		return SessionArchive{}, false
	}
	if err != nil {
		a.storeFailure(w, err, "read an archive")
		return SessionArchive{}, false
	}
	admitted, ok := a.archiveMachineAdmits(w, ctx, principalID, row)
	if !ok {
		return SessionArchive{}, false
	}
	if !admitted {
		writeArchiveJSON(w, http.StatusNotFound, archiveNotFound)
		return SessionArchive{}, false
	}
	return row, true
}

// producingMachine names the machine an archive came from, or "" when nothing records it.
//
// The row's own `machineId` first. An archive written before T4 persisted none, and for those the
// live `Session` row is consulted -- the fallback rotateKey uses to address `session.rotate-key` and
// readContents uses to find key grants, so the machine whose permissions gate a route is the machine
// that route acts on. Unlike those two, a failed Session read here is an error rather than a silent
// "no machine": reading an outage as "unrecorded" would fall back to the workspace role and fail
// open past a deny.
func (a *ArchiveRoutes) producingMachine(ctx context.Context, recorded *string, sessionID string) (string, error) {
	if recorded != nil && *recorded != "" {
		return *recorded, nil
	}
	session, err := a.deps.Store.FindSession(ctx, sessionID)
	if errors.Is(err, ErrNotFound) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return session.MachineID, nil
}

// archiveMachineAdmits reports whether the producing machine's permissions let this user reach its
// archives, answering 500 itself (and `ok == false`) when that could not be read.
//
// The archive's stored workspace supplies the role used in the machine grid even when the machine
// moves. Live machine operations resolve against the current workspace instead.
// Archive access admits the machine's owner
// first, then honours the sharing switch, then a `denied` share, then the union of a by-name grant
// and the grid -- so a by-name Read or Write still admits somebody whose role the grid set to `none`.
//
// # An archive with no recorded machine falls back to the workspace role
//
// When neither the row nor a live Session names a machine there is no machine permission to apply,
// and the answer is `CanRead` of the workspace role -- what these routes required before #139.
// Refusing every non-owner instead was considered and rejected:
//
//  1. Such rows are legacy. The daemon has recorded `machineId` on every archive since T4 (see
//     SessionArchive.MachineID), so a NULL here is an archive older than that whose Session row has
//     also gone.
//  2. A NULL cannot be used to launder a deny. createArchive checks the machine
//     the request names, or failing that to the one the live Session names, before it writes a row.
//  3. Refusing would land on legitimate people: a workspace manager's org-recovery read of an old
//     archive (`/contents`, Mechanism C) would stop working with no way back.
//
// Nothing is sent to a machine for such an archive either: rotateKey emits `session.rotate-key` only
// when it can locate a writer in the archive's workspace. A deleted machine leaves the archive
// under its stored workspace's role.
func (a *ArchiveRoutes) archiveMachineAdmits(w http.ResponseWriter, ctx context.Context, userID string, row SessionArchive) (bool, bool) {
	machineID, err := a.producingMachine(ctx, row.MachineID, row.SessionID)
	if err != nil {
		a.storeFailure(w, err, "read the archive's producing machine")
		return false, false
	}
	role, ok := a.resolveArchiveRole(w, ctx, userID, row, machineID)
	if !ok {
		return false, false
	}
	return CanRead(role), true
}

func (a *ArchiveRoutes) resolveArchiveRole(w http.ResponseWriter, ctx context.Context, userID string, row SessionArchive, machineID string) (Role, bool) {
	role, err := rolelattice.ResolveArchive(ctx, latticeReader{store: a.deps.Store}, userID, row.WorkspaceID, machineID)
	if err != nil {
		a.storeFailure(w, err, "resolve the archive role")
		return RoleNone, false
	}
	return Role(role), true
}

// findActiveArchive is findArchive plus the two gates the chunk routes share: archiving must be on
// for the workspace, and the archive must still be accepting writes.
func (a *ArchiveRoutes) findActiveArchive(w http.ResponseWriter, ctx context.Context, principalID, sessionID string) (SessionArchive, WorkspaceArchiveSettings, bool) {
	row, ok := a.findArchive(w, ctx, principalID, sessionID)
	if !ok {
		return SessionArchive{}, WorkspaceArchiveSettings{}, false
	}
	settings, err := a.deps.Archives.FindWorkspaceArchiveSettings(ctx, row.WorkspaceID)
	if errors.Is(err, ErrNotFound) || (err == nil && !settings.ArchiveEnabled) {
		writeArchiveJSON(w, http.StatusForbidden, archiveDisabled)
		return SessionArchive{}, WorkspaceArchiveSettings{}, false
	}
	if err != nil {
		a.storeFailure(w, err, "read a workspace's archive settings")
		return SessionArchive{}, WorkspaceArchiveSettings{}, false
	}
	if row.Status != ArchiveActive {
		// 409 with the *bad request* body, which is what routes.ts sends. Odd-looking and kept:
		// a client branching on the body must read the same thing from both relays.
		writeArchiveJSON(w, http.StatusConflict, archiveBadRequest)
		return SessionArchive{}, WorkspaceArchiveSettings{}, false
	}
	return row, settings, true
}

// withinWorkspaceQuota enforces `Workspace.archiveQuotaBytes` (#169 §D Q8). Zero means unlimited.
// When `delta > 0` (at confirmation time, where size is known), refuses if `used + delta > quota`.
func (a *ArchiveRoutes) withinWorkspaceQuota(w http.ResponseWriter, ctx context.Context, workspaceID string, quotaBytes int64, delta int64) bool {
	if quotaBytes <= 0 {
		return true
	}
	wsStore, ok := a.deps.Archives.(archiveWorkspaceStore)
	if !ok {
		return true
	}
	used, err := wsStore.WorkspaceArchiveBytes(ctx, workspaceID)
	if err != nil {
		a.storeFailure(w, err, "read workspace archive usage")
		return false
	}
	if (delta == 0 && used >= quotaBytes) || (delta > 0 && used+delta > quotaBytes) {
		writeArchiveJSON(w, http.StatusRequestEntityTooLarge, archiveQuotaExceeded)
		return false
	}
	return true
}

// recordAudit writes one ArchiveAuditEvent when the store supports auditing. Errors are logged
// rather than failing the request so a non-critical audit hiccup does not mask an already-completed
// delete, except on raw contents minting where audit failure is logged loudly.
func (a *ArchiveRoutes) recordAudit(ctx context.Context, event ArchiveAuditEvent) {
	if err := a.recordAuditStrict(ctx, event); err != nil {
		a.deps.Logger.Warn("relay: failed to write archive audit event",
			"action", event.Action, "sessionId", event.SessionID, "error", err)
	}
}

func (a *ArchiveRoutes) recordAuditStrict(ctx context.Context, event ArchiveAuditEvent) error {
	writer, ok := a.deps.Archives.(archiveAuditWriter)
	if !ok {
		return nil
	}
	return writer.RecordArchiveAuditEvent(ctx, event)
}

type machineDecommissionResponse struct {
	MachineID      string `json:"machineId"`
	SealedArchives int    `json:"sealedArchives"`
	FenceEpoch     int    `json:"fenceEpoch"`
}

// decommissionMachine marks a machine as gone (#169 §B Q4): advances its writer fence so no
// lingering daemon can continue appending, disconnects any live uplink, and seals its `active`
// archives to `partial`. Allowed for the machine's owner or a workspace manager (`CanManage`).
func (a *ArchiveRoutes) decommissionMachine(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	machineID := r.PathValue("id")
	machine, err := a.deps.Store.FindMachine(ctx, machineID)
	if errors.Is(err, ErrNotFound) {
		writeArchiveJSON(w, http.StatusNotFound, archiveNotFound)
		return
	}
	if err != nil {
		a.storeFailure(w, err, "read machine to decommission")
		return
	}
	authorized := machine.OwnerUserID == principal.ID
	if !authorized && machine.WorkspaceID != "" {
		role, ok := a.resolveRole(w, ctx, principal.ID, RoleScope{WorkspaceID: machine.WorkspaceID})
		if !ok {
			return
		}
		authorized = CanManage(role)
	}
	if !authorized {
		writeArchiveJSON(w, http.StatusForbidden, archiveForbidden)
		return
	}

	nextEpoch := 1
	fences, err := a.deps.Fence.ReadMachineFences(ctx, []string{machineID})
	if err != nil {
		a.storeFailure(w, err, "read machine fence before decommission")
		return
	}
	if current, ok := fences[machineID]; ok && current.FenceEpoch >= 1 {
		nextEpoch = current.FenceEpoch + 1
	}
	if claimer, ok := a.deps.Fence.(interface {
		ClaimMachineFence(ctx context.Context, input FenceClaimInput) (*FenceClaimResult, error)
	}); ok {
		claim, err := claimer.ClaimMachineFence(ctx, FenceClaimInput{
			MachineID:  machineID,
			FenceEpoch: nextEpoch,
			WriterID:   "decommissioned-" + strconv.FormatInt(a.deps.now().UTC().UnixMilli(), 10),
			Now:        a.deps.now(),
		})
		if err != nil {
			a.storeFailure(w, err, "advance machine fence on decommission")
			return
		}
		if claim != nil && claim.Fence.FenceEpoch > nextEpoch {
			nextEpoch = claim.Fence.FenceEpoch
		}
	}
	if fencer, ok := a.deps.Emitter.(interface {
		fenceOtherUplinks(machineID, exceptConnID string, event machineFencedEvent) int
	}); ok {
		fencer.fenceOtherUplinks(machineID, "", machineFencedEvent{
			Type: "machine.fenced", MachineID: machineID, Reason: "machine-decommissioned",
			FenceEpoch: nextEpoch,
		})
	}

	sealedCount := 0
	if sealer, ok := a.deps.Archives.(archiveMachineSealer); ok {
		n, err := sealer.SealActiveMachineArchives(ctx, machineID)
		if err != nil {
			a.storeFailure(w, err, "seal active archives for decommissioned machine")
			return
		}
		sealedCount = n
	}
	a.recordAudit(ctx, ArchiveAuditEvent{
		WorkspaceID: machine.WorkspaceID,
		SessionID:   machineID,
		ActorUserID: principal.ID,
		Action:      "machine.decommission",
		ChunkCount:  sealedCount,
	})
	writeArchiveJSON(w, http.StatusOK, machineDecommissionResponse{
		MachineID:      machineID,
		SealedArchives: sealedCount,
		FenceEpoch:     nextEpoch,
	})
}

// resolveRole answers the lattice, or 500 when it could not be read.
//
// **Not** 403, which the first version answered and which an independent review caught. `routes.ts`
// lets the store's rejection propagate, so a lattice read that fails is a server error there -- and
// the difference is not cosmetic on this plane: a daemon told 403 has been told it is not allowed
// to archive this session and stops, while 500 is a transient it retries. Turning a Postgres blip
// into a permanent-looking denial is the worse of the two failures.
//
// The room path's opposite convention (role.go: "errors deny") is not contradicted. There the
// verdict is a single boolean on a socket with no other channel to say "try again"; here the status
// code carries it.
func (a *ArchiveRoutes) resolveRole(w http.ResponseWriter, ctx context.Context, userID string, scope RoleScope) (Role, bool) {
	role, err := EffectiveRole(ctx, a.deps.Store, userID, scope)
	if err != nil {
		a.storeFailure(w, err, "resolve the effective role")
		return RoleNone, false
	}
	return role, true
}

// ownerRecoveryKey reads the owner's recovery public key.
//
// nil means **there is none**, which is `ownerRec?.recoveryPublicKey ?? null`: an archive is still
// readable metadata when its owner has no recovery key. A read that *failed* is an error, not a
// nil -- collapsing the two would answer 200 with `ownerRecoveryPublicKey: null` during an outage,
// and a client cannot tell that from an owner who really has no recovery key.
func (a *ArchiveRoutes) ownerRecoveryKey(ctx context.Context, userID string) (*string, error) {
	key, err := a.deps.Archives.FindUserRecoveryPublicKey(ctx, userID)
	if errors.Is(err, ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &key, nil
}

// decorate builds the `ArchiveInfo` the read routes return, with both recovery keys resolved.
//
// A workspace that is gone answers nil for the org key, matching `ws?.orgRecoveryPublicKey ?? null`;
// anything else is an error, for the reason above.
func (a *ArchiveRoutes) decorate(ctx context.Context, row SessionArchive) (archiveInfo, error) {
	var orgKey *string
	var archiveMode ArchiveMode
	settings, err := a.deps.Archives.FindWorkspaceArchiveSettings(ctx, row.WorkspaceID)
	switch {
	case err == nil:
		orgKey = settings.OrgRecoveryPublicKey
		archiveMode = settings.ArchiveMode
	case !errors.Is(err, ErrNotFound):
		return archiveInfo{}, err
	}
	ownerKey, err := a.ownerRecoveryKey(ctx, row.OwnerUserID)
	if err != nil {
		return archiveInfo{}, err
	}
	info := toArchiveInfo(row, ownerKey, orgKey)
	if archiveMode != "" {
		info.ArchiveMode = string(archiveMode)
	}
	// A resuming daemon seals the revision after this one, so the read routes have to say which
	// is newest. An error is an error rather than "none": answering "none" would have the daemon
	// register a revision that is already confirmed.
	projections, err := a.deps.Archives.ListArchiveProjections(ctx, row.ID)
	if err != nil {
		return archiveInfo{}, err
	}
	if latest, ok := latestConfirmedProjection(projections); ok {
		info.ProjectionRevision = pointer(latest.Revision)
	}
	return info, nil
}

// storeFailure answers 500 and records what failed.
//
// Separate from the deny paths on purpose: "the database is unreachable" and "you may not do that"
// are one answer on some routes and must never be one line in the log.
func (a *ArchiveRoutes) storeFailure(w http.ResponseWriter, err error, what string) {
	a.deps.Logger.Warn("relay: an archive route failed", "operation", what, "error", err)
	writeArchiveJSON(w, http.StatusInternalServerError, errorBody{Error: "internal error"})
}

// refuseWithoutLease runs the lease check and writes the refusal, reporting whether the route may
// go on.
//
// One helper rather than four inline blocks, because there are now two ways to stop: a *verdict*
// that refuses (409 with the code the daemon branches on) and a store failure (500). Spreading
// that across four call sites is how one of them ends up treating an outage as a denial.
func (a *ArchiveRoutes) refuseWithoutLease(
	w http.ResponseWriter, ctx context.Context, row SessionArchive, lease presentedLease, mode leaseMode,
) (leaseCheck, bool) {
	verdict, err := checkWriterLease(ctx, a.deps, row, lease, mode)
	if err != nil {
		a.storeFailure(w, err, "check the archive writer lease")
		return leaseCheck{}, false
	}
	if body, refused := leaseRefusal(verdict.Verdict); refused {
		writeArchiveJSON(w, http.StatusConflict, body)
		return leaseCheck{}, false
	}
	return verdict, true
}

// leaseRefusal maps a lease verdict onto its reply, so every route refuses identically.
func leaseRefusal(verdict leaseVerdict) (errorBody, bool) {
	switch verdict {
	case leaseFenced:
		return archiveIdentityFence, true
	case leaseUnestablished:
		return archiveNoLease, true
	default:
		return errorBody{}, false
	}
}

// toArchiveInfo shapes a row for the wire.
func toArchiveInfo(row SessionArchive, ownerKey, orgKey *string) archiveInfo {
	return archiveInfo{
		ID: row.ID, SessionID: row.SessionID, WorkspaceID: row.WorkspaceID,
		OwnerUserID: row.OwnerUserID, MachineID: row.MachineID, Vendor: string(row.Vendor),
		Status: string(row.Status), CurrentKeyID: row.CurrentKeyID, ChunkCount: row.ChunkCount,
		TotalBytes: row.TotalBytes, ParentSessionID: row.ParentSessionID,
		CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
		OwnerRecoveryPublicKey: ownerKey, OrgRecoveryPublicKey: orgKey,
	}
}

// distinctKeyIDs is the set of epochs an archive's chunks actually span, ascending.
func distinctKeyIDs(chunks []ArchiveChunk) []int {
	seen := map[int]struct{}{}
	keyIDs := []int{}
	for _, chunk := range chunks {
		if _, ok := seen[chunk.KeyID]; ok {
			continue
		}
		seen[chunk.KeyID] = struct{}{}
		keyIDs = append(keyIDs, chunk.KeyID)
	}
	sort.Ints(keyIDs)
	return keyIDs
}

// writeArchiveJSON emits one response body.
func writeArchiveJSON(w http.ResponseWriter, status int, body any) {
	encoded, err := json.Marshal(body)
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_, _ = w.Write(encoded)
}

// maxArchiveBodyBytes bounds a request body. Every body on this plane is a handful of short
// strings and integers; the largest legitimate one -- a key wrap -- is a few hundred bytes of
// base64. Generous by three orders of magnitude and still finite, because an unbounded
// `io.ReadAll` on an authenticated route is a memory exhaustion any user with a token can reach.
const maxArchiveBodyBytes = 64 * 1024

// readArchiveBody decodes a request body into its members.
//
// Through objectMembers rather than a struct decode, for the two reasons jsonmembers.go gives:
// `encoding/json` matches field names case-insensitively where JavaScript does not, and it cannot
// tell an absent member from a `null` one -- and zod's `.optional()` accepts the first and refuses
// the second. On this plane that difference is the writer lease: `{"fenceEpoch":null}` must be a
// 400, not a request that reads as presenting no lease and is served leniently.
//
// `allowEmpty` is for the one route whose schema parses `request.body ?? {}`.
func readArchiveBody(w http.ResponseWriter, r *http.Request, allowEmpty bool) (map[string]json.RawMessage, bool) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxArchiveBodyBytes+1))
	if err != nil || len(raw) > maxArchiveBodyBytes {
		writeArchiveJSON(w, http.StatusBadRequest, archiveBadRequest)
		return nil, false
	}
	if len(raw) == 0 {
		if allowEmpty {
			return map[string]json.RawMessage{}, true
		}
		writeArchiveJSON(w, http.StatusBadRequest, archiveBadRequest)
		return nil, false
	}
	members, err := objectMembers(raw)
	if err != nil {
		writeArchiveJSON(w, http.StatusBadRequest, archiveBadRequest)
		return nil, false
	}
	return members, true
}

// unwrapsCoverEpochs reports whether the material handed back opens every one of `epochs`
// **with one kind of secret** -- which is the question, because the projection is sealed under a
// single epoch's key and anyone who opens that key reads every epoch the projection holds.
//
// Owner and grant wraps are one class: the caller opens them with a key they already hold. Org wraps
// are another: they open only with the org secret a quorum ceremony reconstructs. Pooling the two
// let a manager who is also a later-epoch grantee pass the check on org wraps for the earlier epochs
// -- then open the projection with their *grant* key and read those epochs without the ceremony.
//
// So the projection goes to a caller whose personal material alone covers every epoch, or to a
// caller who holds **no** personal material and whose org material covers every epoch: there the
// only key that opens the projection's epoch is an org wrap, so reading it already needs the
// ceremony the earlier epochs need. A caller with partial personal material and org wraps for the
// rest is refused the projection and keeps the raw chunks, each behind the secret its own wrap needs.
func unwrapsCoverEpochs(unwraps []archiveUnwrap, epochs []int) bool {
	personal := map[int]bool{}
	org := map[int]bool{}
	for _, unwrap := range unwraps {
		if unwrap.Kind == "org" {
			org[unwrap.KeyID] = true
		} else {
			personal[unwrap.KeyID] = true
		}
	}
	covers := func(held map[int]bool) bool {
		for _, epoch := range epochs {
			if !held[epoch] {
				return false
			}
		}
		return true
	}
	if covers(personal) {
		return true
	}
	return len(personal) == 0 && covers(org)
}

// projectionEpochs is every epoch a projection sealed at `projectionKeyID` can hold history from:
// 0 up to its own. Chunks confirmed under a *later* epoch are not in it -- the daemon seals the
// history it had -- so they do not raise what its reader must hold.
func projectionEpochs(projectionKeyID int) []int {
	epochs := make([]int, 0, projectionKeyID+1)
	for epoch := 0; epoch <= projectionKeyID; epoch++ {
		epochs = append(epochs, epoch)
	}
	return epochs
}
