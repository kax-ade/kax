package relay

import (
	"context"
	"errors"
	"log/slog"
	"sort"
	"time"
)

// The archive control plane's domain: the rows it reads and writes, and the writer-lease check
// every mutating route runs first.
//
// A port of `packages/relay/src/archive/routes.ts`'s non-HTTP half. The HTTP half is
// archive_routes.go and the SQL is archive_pgstore.go; this file is what both of those agree about.
//
// # Why the archive plane is relay-side at all
//
// §6 hands *settings* to `cadre-api` -- `Workspace.archiveEnabled`, the retention window, the
// recovery mode -- and keeps the control plane here. The reason is fence coupling. Every chunk
// operation is authorised against `public."MachineFence"`, which is the relay's own table and is
// advanced only by a machine-authenticated uplink; a service that had to ask another service
// "does this writer still hold the lease?" would be deciding against a value that could have moved
// between the answer and the write. So the settings are *read* here and *enforced* here, and the
// lease is read from the same store the uplink claims it in.

// SessionArchiveStatus is `public."SessionArchive".status`.
type SessionArchiveStatus string

const (
	ArchiveActive   SessionArchiveStatus = "active"
	ArchiveComplete SessionArchiveStatus = "complete"
	ArchivePartial  SessionArchiveStatus = "partial"
	ArchiveFailed   SessionArchiveStatus = "failed"
)

// ArchiveMode is the workspace storage mode inside relay mode (#169 §0).
type ArchiveMode string

const (
	ArchiveModeRaw       ArchiveMode = "raw"
	ArchiveModeEncrypted ArchiveMode = "encrypted"
)

// ArchiveChunkEncoding is the per-chunk / per-projection encoding marker bound at registration (#169 §4.1).
type ArchiveChunkEncoding string

const (
	EncodingRaw    ArchiveChunkEncoding = "raw"
	EncodingSealed ArchiveChunkEncoding = "sealed"
)

// ArchiveVendor is which agent produced the transcript.
type ArchiveVendor string

const (
	VendorClaude ArchiveVendor = "claude"
	VendorCodex  ArchiveVendor = "codex"
	// VendorGemini is an ACP-driven agent (ACP alignment design D11). Nothing about archival is
	// ACP-specific -- an archive stores CADRE's own normalized log -- but the member has to exist
	// here or the daemon's `Vendor` -> `ArchiveVendor` translation is unrepresentable, and the
	// session silently loses its archive.
	VendorGemini ArchiveVendor = "gemini"
)

// ArchiveKeyWrapRecipient is who a wrap is boxed for.
type ArchiveKeyWrapRecipient string

const (
	WrapOwner ArchiveKeyWrapRecipient = "owner"
	WrapOrg   ArchiveKeyWrapRecipient = "org"
	// WrapRelay is the session key sealed to the relay's grant key in a trusted workspace (issue
	// #980, design note 2026-10-26 addendum A). The relay re-seals it to authorised readers on
	// `/contents` and never stores the re-seals; it is not a recovery key.
	WrapRelay ArchiveKeyWrapRecipient = "relay"
)

// SessionArchive is a `public."SessionArchive"` row.
//
// `CreatedAt`/`UpdatedAt` are milliseconds since the epoch rather than `time.Time`, because that is
// what `ArchiveInfo` carries on the wire and a conversion at the edge is one more place the two
// implementations can disagree about a boundary.
type SessionArchive struct {
	ID          string
	SessionID   string
	WorkspaceID string
	OwnerUserID string
	// MachineID is nil for an archive written before T4, which persisted none. That nil is
	// load-bearing: it is the first of checkWriterLease's two fail-open cases.
	MachineID    *string
	Vendor       ArchiveVendor
	Status       SessionArchiveStatus
	CurrentKeyID int
	ChunkCount   int
	TotalBytes   int64
	// ParentSessionID is set on an archive created by a fork.
	ParentSessionID *string
	CreatedAt       int64
	UpdatedAt       int64
}

// ArchiveChunk is a `public."ArchiveChunk"` row.
type ArchiveChunk struct {
	ArchiveID string
	Index     int
	KeyID     int
	// ObjectKey is the address the payload was uploaded to. **Read back, never recomputed.**
	// Recomputing it would break every chunk written under a different key shape -- which is
	// exactly what the epoch segment introduced -- so a chunk uploaded before that change stays
	// readable because its row still names where it went.
	ObjectKey string
	// FenceEpoch is the admitting writer lease epoch persisted at registration (#156 1c.1) and
	// checked in-transaction on confirm. Nil for pre-F1 / fail-open registrations.
	FenceEpoch *int
	// Encoding is `raw` or `sealed`, bound at registration (#169 §4.1) and the sole authority on
	// how a reader decodes this chunk.
	Encoding ArchiveChunkEncoding
	// SHA256 is the lowercase hex digest of the stored object bytes (#169 §4.6).
	SHA256    string
	Nonce     string
	Size      int
	Confirmed bool
	CreatedAt int64
}

// ArchiveProjection is a `public."ArchiveProjection"` row: one revision of the archive's
// portable CADRE transcript (`packages/protocol/src/portable-history.ts`).
//
// Addressed, encoded and epoch-stamped exactly as an ArchiveChunk is, and kept out of that table on
// purpose: the chunk rows are the vendor's transcript reassembled by concatenation, and a projection
// among them would corrupt every reader that predates it. See migration 00022.
type ArchiveProjection struct {
	ArchiveID string
	Revision  int
	KeyID     int
	// ObjectKey is read back, never recomputed, for the reason ArchiveChunk.ObjectKey is.
	ObjectKey  string
	FenceEpoch *int
	Encoding   ArchiveChunkEncoding
	SHA256     string
	Nonce      string
	Size       int
	// CoversBytes is how much of the vendor transcript the daemon had archived when it built this
	// revision. Migration 00022 explains why it is stored: it is what lets a reader tell a **stale**
	// projection -- a resumed session whose own seal failed -- from a current one, and fall back to
	// the raw transcript rather than hiding the turns the resume added.
	CoversBytes int64
	Confirmed   bool
	CreatedAt   int64
}

// RegisterProjectionInput claims one revision's slot.
type RegisterProjectionInput struct {
	ArchiveID  string
	Revision   int
	KeyID      int
	ObjectKey  string
	FenceEpoch *int
	Encoding   ArchiveChunkEncoding
	// CoversBytes is the raw transcript the projection was built from, as the daemon reported it.
	CoversBytes int64
	// ExpectedKeyID makes the claim conditional on the archive's epoch, transactionally, as
	// RegisterChunkInput's does.
	ExpectedKeyID *int
}

// ConfirmProjectionInput is one revision's uploaded report.
type ConfirmProjectionInput struct {
	ArchiveID     string
	Revision      int
	Nonce         string
	Size          int
	ExpectedKeyID *int
	FenceEpoch    *int
	Encoding      ArchiveChunkEncoding
	SHA256        string
}

// latestConfirmedProjection is the newest confirmed revision, or false when there is none.
func latestConfirmedProjection(projections []ArchiveProjection) (ArchiveProjection, bool) {
	var latest ArchiveProjection
	found := false
	for _, projection := range projections {
		if projection.Confirmed && (!found || projection.Revision > latest.Revision) {
			latest, found = projection, true
		}
	}
	return latest, found
}

// ArchiveKeyWrap is a `public."ArchiveKeyWrap"` row: the session key, boxed for one recipient at
// one epoch.
type ArchiveKeyWrap struct {
	ArchiveID       string
	KeyID           int
	Recipient       ArchiveKeyWrapRecipient
	Boxed           string
	Nonce           string
	SenderPublicKey string
}

// WorkspaceArchiveSettings is the §6 half `cadre-api` owns and this service enforces.
type WorkspaceArchiveSettings struct {
	WorkspaceID          string
	ArchiveEnabled       bool
	ArchiveMode          ArchiveMode
	ArchiveRetentionDays int
	ArchiveQuotaBytes    int64
	RecoveryMode         string
	// OrgRecoveryPublicKey is nil when the workspace has none.
	OrgRecoveryPublicKey *string
	// Trusted is `trustMode = 'trusted'` (issue #980): the only workspaces whose archive keys the
	// relay may hold and serve. False is the safe zero value for a store that does not say.
	Trusted bool
}

// CreateArchiveInput is `POST /archives`'s body, after validation.
type CreateArchiveInput struct {
	SessionID       string
	WorkspaceID     string
	OwnerUserID     string
	MachineID       *string
	Vendor          ArchiveVendor
	ParentSessionID *string
}

// RegisterChunkInput is one chunk slot claim.
type RegisterChunkInput struct {
	ArchiveID  string
	Index      int
	KeyID      int
	ObjectKey  string
	FenceEpoch *int
	Encoding   ArchiveChunkEncoding
	// ExpectedKeyID, when set, makes the write conditional on the archive still being at that
	// epoch **inside one serializable transaction**. See RegisterArchiveChunk.
	ExpectedKeyID *int
}

// ConfirmChunkInput is one chunk's uploaded report.
type ConfirmChunkInput struct {
	ArchiveID     string
	Index         int
	Nonce         string
	Size          int
	ExpectedKeyID *int
	FenceEpoch    *int
	Encoding      ArchiveChunkEncoding
	SHA256        string
}

// ArchiveAuditEvent is one row of `public."ArchiveAuditEvent"` (#169 decision 2 / §D Q3).
type ArchiveAuditEvent struct {
	ID          string
	WorkspaceID string
	ArchiveID   *string
	SessionID   string
	ActorUserID string
	Action      string
	Encoding    string
	ChunkCount  int
	TTLSeconds  int
	CreatedAt   int64
}

// archiveEncodingFlags summarises which chunk encodings exist in a SessionArchive.
type archiveEncodingFlags struct {
	HasRaw    bool
	HasSealed bool
}

// Optional extended capabilities implemented by PostgresArchiveStore so ArchiveRoutes can record
// audit rows, check workspace quotas, list workspace archives, delete archives, and seal active
// archives on machine decommission without forcing every minimal unit-test ArchiveStore fake to
// implement all five.
type archiveAuditWriter interface {
	RecordArchiveAuditEvent(ctx context.Context, event ArchiveAuditEvent) error
}

type archiveWorkspaceStore interface {
	WorkspaceArchiveBytes(ctx context.Context, workspaceID string) (int64, error)
	ListWorkspaceArchivesWithEncodings(ctx context.Context, workspaceID string) ([]SessionArchive, map[string]archiveEncodingFlags, error)
}

type archiveDeleter interface {
	DeleteSessionArchiveByID(ctx context.Context, archiveID string) (bool, error)
}

type archiveMachineSealer interface {
	SealActiveMachineArchives(ctx context.Context, machineID string) (int, error)
}

// UpsertKeyWrapInput is one deposited wrap.
type UpsertKeyWrapInput struct {
	ArchiveID       string
	KeyID           int
	Recipient       ArchiveKeyWrapRecipient
	Boxed           string
	Nonce           string
	SenderPublicKey string
}

// ArchiveStore is the archive plane's whole data access.
//
// # It spans both database handles, on purpose, and says which is which
//
// dbhandles.go splits this service's Postgres access in two: an IdentityReader that *cannot* write,
// and a RegistryWriter for the tables the relay owns. The archive plane needs both, and pretending
// otherwise would mean either reading `Workspace` through a write handle or writing `ArchiveChunk`
// through a read-only one.
//
// Reads through the **identity** handle (`cadre-api` owns these; this service never writes them):
// FindWorkspaceArchiveSettings, FindUserRecoveryPublicKey.
//
// Reads and writes through the **registry** handle: everything else. `public."SessionArchive"`,
// `public."ArchiveChunk"` and `public."ArchiveKeyWrap"` join `Session`, `MachineFence` and
// `KeyGrant` on the relay's side of §10.1's split -- `cadre-api` has no route that touches any of
// them, and the archive control plane is the only writer there has ever been.
type ArchiveStore interface {
	// FindWorkspaceArchiveSettings reads §6's settings. ErrNotFound for a workspace that is not
	// there, which is distinct from one that exists with archiving off.
	FindWorkspaceArchiveSettings(ctx context.Context, workspaceID string) (WorkspaceArchiveSettings, error)
	// FindUserRecoveryPublicKey reads the owner's recovery public key. ErrNotFound when the user
	// has none -- an archive cannot be created for an owner who could never recover it.
	FindUserRecoveryPublicKey(ctx context.Context, userID string) (string, error)

	// CreateSessionArchive creates an archive, or returns the existing one for that session id.
	// Idempotent, because a daemon that lost the response retries and must not be told 409.
	//
	// **The row it returns is not necessarily in `input.WorkspaceID`.** Session ids are unique
	// across the table, so a session already archived in another workspace conflicts and that
	// workspace's row is what comes back. Every caller must compare `WorkspaceID` against the one it
	// authorized the request with before putting any of the row on the wire; createArchive does, and
	// answers 404.
	CreateSessionArchive(ctx context.Context, input CreateArchiveInput) (SessionArchive, error)
	// FindSessionArchive reads an archive by session id. ErrNotFound when there is none.
	FindSessionArchive(ctx context.Context, sessionID string) (SessionArchive, error)
	// UpdateSessionArchiveStatus sets the status and returns the updated row.
	UpdateSessionArchiveStatus(ctx context.Context, archiveID string, status SessionArchiveStatus) (SessionArchive, error)
	// IncrementArchiveKeyID advances the key epoch. `operationID` makes a retry idempotent: the
	// same id returns the epoch the first attempt created rather than burning another.
	IncrementArchiveKeyID(ctx context.Context, archiveID string, operationID *string) (int, error)

	// RegisterArchiveChunk claims a chunk slot, comparing ExpectedKeyID transactionally.
	//
	// Returns ErrArchiveKeyEpochChanged when the archive is no longer at the expected epoch --
	// which is a verdict, not a failure, and is why it is a sentinel rather than a nil row.
	RegisterArchiveChunk(ctx context.Context, input RegisterChunkInput) (ArchiveChunk, error)
	// ConfirmArchiveChunk marks a chunk uploaded and advances the archive's counters. ErrNotFound
	// when the slot does not exist.
	ConfirmArchiveChunk(ctx context.Context, input ConfirmChunkInput) (ArchiveChunk, error)
	// ListArchiveChunks reads an archive's chunks, epoch then index ascending.
	ListArchiveChunks(ctx context.Context, archiveID string) ([]ArchiveChunk, error)

	// RegisterArchiveProjection claims a portable-transcript revision's slot, comparing
	// ExpectedKeyID transactionally exactly as RegisterArchiveChunk does, and answering
	// ErrArchiveKeyEpochChanged for the same verdict. A confirmed revision comes back untouched.
	RegisterArchiveProjection(ctx context.Context, input RegisterProjectionInput) (ArchiveProjection, error)
	// ConfirmArchiveProjection marks a revision uploaded. ErrNotFound when the slot does not exist.
	ConfirmArchiveProjection(ctx context.Context, input ConfirmProjectionInput) (ArchiveProjection, error)
	// ListArchiveProjections reads every revision of an archive, confirmed or not, ascending.
	ListArchiveProjections(ctx context.Context, archiveID string) ([]ArchiveProjection, error)

	// UpsertArchiveKeyWrap deposits one wrap. Keyed on (archive, epoch, recipient), so a rotation
	// *adds* a wrap rather than replacing one -- see the note on ArchiveKeyWrap.
	UpsertArchiveKeyWrap(ctx context.Context, input UpsertKeyWrapInput) error
	// FindArchiveKeyWrap reads one wrap. ErrNotFound when there is none for that epoch.
	FindArchiveKeyWrap(ctx context.Context, archiveID string, recipient ArchiveKeyWrapRecipient, keyID int) (ArchiveKeyWrap, error)

	// ListKeyGrants reads every grant a machine has boxed for one grantee, epoch ascending.
	ListKeyGrants(ctx context.Context, machineID, granteeUserID string) ([]KeyGrant, error)
}

// ErrArchiveKeyEpochChanged is the registration verdict "a rotation landed under you".
//
// A sentinel rather than a `nil` row, because the caller must answer 409 `key_epoch_changed` to it
// and 500 to a database failure, and a nil-with-nil-error cannot carry that difference without a
// second return value everybody has to remember to check.
var ErrArchiveKeyEpochChanged = errors.New("relay: the archive key epoch changed")

// ---- what every archive handler is given ----

// archiveEmitter is how a route reaches a machine's uplink. `*Server` is the only implementation;
// the seam exists so the plane can be built and tested without a WebSocket hub.
type archiveEmitter interface {
	emitArchiveEvent(ctx context.Context, machineID, workspaceID, name string, payload any)
}

// archiveDeps is the resolved wiring, shared by every handler and by the lease check.
//
// Beside the domain rather than beside the routes, because checkWriterLease reads three of these
// fields and is the part of the plane most worth testing without an HTTP server in the way.
type archiveDeps struct {
	Store    Store
	Fence    archiveFence
	Archives ArchiveStore
	Verifier Verifier
	// Emitter is nil for a relay with no hub. The two bridges it carries are then dropped rather
	// than the routes refused -- see the fork handler.
	Emitter archiveEmitter
	// Storage is nil for a relay with no object store, which is a supported deployment.
	Storage ArchiveStorage
	// ObjectDeleter is the separate deletion seam used only by owner-authorized DELETE /archives/{id}
	// (#169 §B Q6), kept off ArchiveStorage so the route-facing storage interface never acquires Delete.
	ObjectDeleter ArchiveObjectDeleter
	// GrantKey is the relay's grant identity (issue #980); nil means no archive key is ever
	// deposited for, or served from, the relay.
	GrantKey *GrantKey
	Logger   *slog.Logger
	NowFunc  func() time.Time
}

func (d *archiveDeps) log() *slog.Logger { return d.Logger }
func (d *archiveDeps) now() time.Time    { return d.NowFunc() }

// archiveUnwrap is one branch of `ArchiveUnwrapMaterial`, discriminated by `kind`.
type archiveUnwrap struct {
	Kind            string `json:"kind"`
	Boxed           string `json:"boxed"`
	Nonce           string `json:"nonce"`
	SenderPublicKey string `json:"senderPublicKey"`
	KeyID           int    `json:"keyId"`
}

// ---- F1: the writer lease, as the archive plane presents it ----

// leaseMode picks how hard a route insists on proof of being the writer.
type leaseMode int

const (
	// leaseStrict is for the routes that write archive *data* and that only a daemon ever calls
	// (chunk register/confirm). Being the writer must be proven: the presented epoch has to equal
	// the mark and the writer id has to be the one that claimed it. Since the mark moves only on a
	// machine-authenticated uplink claim, and the writer id is a 128-bit random the relay only ever
	// learns from that claim, a caller holding nothing but the owning user's token cannot write --
	// which is what makes this sound despite the archive routes authenticating as the user.
	leaseStrict leaseMode = iota
	// leaseLenient is for routes a user device legitimately calls with no lease at all
	// (revocation-driven rotation, re-wraps, marking an archive complete). A presented lease is
	// still enforced there, and a stock daemon always presents one, so a superseded host is fenced
	// on those routes too; a lease whose claim has not landed is treated the same as no lease,
	// because refusing it would abort a resuming archiver outright.
	leaseLenient
)

// leaseVerdict is what checkWriterLease decided.
type leaseVerdict string

const (
	// leaseAllow -- this caller may mutate the archive.
	leaseAllow leaseVerdict = "allow"
	// leaseFenced -- a superseded writer: terminal, the daemon must stop rather than retry.
	leaseFenced leaseVerdict = "fenced"
	// leaseUnestablished -- the caller has not (yet) proven it is the writer: retryable, because
	// the usual cause is a daemon whose uplink claim has not landed yet.
	leaseUnestablished leaseVerdict = "unestablished"
)

// leaseCheck is the verdict plus the holder's epoch when one resolved.
//
// The epoch is returned rather than re-fetched by the caller on purpose: a second fence read could
// observe a *different* epoch than the one the verdict was decided against, and stamping that torn
// value into an object key would put the holder's own ciphertext at an address its row does not
// name. FenceEpoch is nil exactly on the two fail-open paths, where there is no fence to stamp.
type leaseCheck struct {
	Verdict    leaseVerdict
	FenceEpoch *int
}

// presentedLease is the `fenceEpoch`/`writerId` pair a request carried. Both optional: an older
// daemon, and every user device, present neither.
type presentedLease struct {
	FenceEpoch *int
	WriterID   *string
}

// archiveFence is the fence half of checkWriterLease's inputs.
//
// Two methods off RegistryStore rather than a second fence implementation: the mark this reads is
// the one `uplink.hello` claims through ClaimMachineFence, on the same handle, so a claim committed
// by this process is visible to the next archive verdict without waiting for anything.
type archiveFence interface {
	ReadMachineFences(ctx context.Context, machineIDs []string) (map[string]MachineFence, error)
	RecordMachineFenceConflict(ctx context.Context, machineID string, now time.Time) (*MachineFence, error)
}

// archiveMachineID resolves which machine identity owns this archive's write path.
//
// `MachineID` is persisted on new archives; the live `Session` row is the fallback for archives
// written before T4. Returns "" when neither resolves, which is checkWriterLease's first fail-open.
//
// # A session that cannot be *read* is not a session that is absent
//
// Only ErrNotFound answers "". Any other store failure is returned as an error, and the caller
// refuses the write rather than entering the fail-open path -- because that path admits a writer
// **with no epoch at all**, so a Postgres blip would otherwise hand a fenced host both an
// admission and the current holder's pre-F1 object key. Found by an independent review; the first
// version collapsed the two and is exactly the "fails open on an outage" defect F1 exists to
// prevent.
func archiveMachineID(ctx context.Context, store Store, row SessionArchive) (string, error) {
	if row.MachineID != nil {
		return *row.MachineID, nil
	}
	session, err := store.FindSession(ctx, row.SessionID)
	if errors.Is(err, ErrNotFound) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return session.MachineID, nil
}

// checkWriterLease is F1's cross-host writer lease as the archive routes apply it -- a port of
// `routes.ts`'s function of the same name, verdict for verdict.
//
// # The two fail-open cases are deliberate and are reproduced exactly
//
//  1. **No machine identity resolves.** Archives written before T4 persisted no `machineId`, and
//     their session row may be long gone. Refusing them would make an existing archive
//     permanently unwritable; instead they keep the pre-F1 behaviour -- contend without
//     corrupting, which is what the epoch compare-and-set on the chunk slot already gives.
//  2. **There is no fence row.** The row is created lazily by the first uplink claim, so its
//     absence means nothing has ever claimed this identity. There is no holder to be superseded
//     by, and refusing would break a daemon whose uplink cannot connect at all (a proxy that
//     blocks WebSockets) even though its archive HTTP works.
//
// In both, `FenceEpoch` comes back nil and the caller stamps the *pre-F1* object key shape, so an
// archive that has always been addressed without an epoch keeps being addressed without one.
//
// This never *raises* the high-water mark: an HTTP caller cannot take the lease by asserting a
// larger number. Only `uplink.hello` moves it (registry.go).
// # A store failure is an error, never a verdict
//
// Both reads this makes -- the archive's machine identity and the fence row -- distinguish "not
// there" from "could not tell". The first is a documented fail-open; the second returns an error
// and the route answers 500, which is what `routes.ts` does by letting the store's rejection
// propagate. Reporting an outage as `lease_not_established` would be a lie about the cause on the
// wire, and reporting it as `allow` would disable F1 for the length of the blip.
func checkWriterLease(
	ctx context.Context,
	deps *archiveDeps,
	row SessionArchive,
	presented presentedLease,
	mode leaseMode,
) (leaseCheck, error) {
	machineID, err := archiveMachineID(ctx, deps.Store, row)
	if err != nil {
		return leaseCheck{}, err
	}
	if machineID == "" {
		return leaseCheck{Verdict: leaseAllow}, nil
	}
	fences, err := deps.Fence.ReadMachineFences(ctx, []string{machineID})
	if err != nil {
		deps.log().Warn("relay: could not read a machine's writer lease, so an archive write failed",
			"machine", machineID, "session", row.SessionID, "error", err)
		return leaseCheck{}, err
	}
	fence, ok := fences[machineID]
	if !ok {
		return leaseCheck{Verdict: leaseAllow}, nil
	}

	now := deps.now()
	epoch := fence.FenceEpoch
	allow := func() (leaseCheck, error) { return leaseCheck{Verdict: leaseAllow, FenceEpoch: &epoch}, nil }
	// recordConflict bumps the operator-visible counter and reports what it reached, or -1.
	//
	// A failure here is logged and **not** propagated, which is a deliberate divergence: routes.ts
	// awaits the same write, so a failed counter update aborts the request there. The counter is
	// evidence, not a decision -- refusing a write the lease already admitted, because a statistic
	// could not be incremented, trades a real archive for a log line.
	recordConflict := func() int {
		updated, err := deps.Fence.RecordMachineFenceConflict(ctx, machineID, now)
		if err != nil {
			deps.log().Warn("relay: could not record a machine fence conflict; the duplicate-identity "+
				"counter is now understated for this machine", "machine", machineID, "error", err)
			return -1
		}
		if updated == nil {
			return -1
		}
		return updated.ConflictCount
	}
	fenceOut := func(why string) (leaseCheck, error) {
		conflicts := recordConflict()
		deps.log().Warn("relay: identity-fenced: refused an archive write. Only the writer holding "+
			"this machine's lease may write - check whether its state dir was copied to another host",
			"session", row.SessionID, "machine", machineID, "why", why,
			"presented", describeEpoch(presented.FenceEpoch), "holder", fence.FenceEpoch, "conflicts", conflicts)
		return leaseCheck{Verdict: leaseFenced, FenceEpoch: &epoch}, nil
	}
	notEstablished := func(why string) (leaseCheck, error) {
		deps.log().Warn("relay: writer lease not established, so an archive write was refused. "+
			"The caller may retry once its uplink has claimed the lease",
			"session", row.SessionID, "machine", machineID, "why", why,
			"presented", describeEpoch(presented.FenceEpoch), "holder", fence.FenceEpoch)
		return leaseCheck{Verdict: leaseUnestablished, FenceEpoch: &epoch}, nil
	}

	if presented.FenceEpoch == nil {
		if mode == leaseLenient || fence.FenceEpoch == 0 {
			return allow()
		}
		// A daemon that has never reached the relay, or one predating F1. Not evidence of a
		// duplicate identity, so no conflict is recorded.
		return notEstablished("no lease presented")
	}

	lease := presentedLease{FenceEpoch: presented.FenceEpoch, WriterID: presented.WriterID}
	switch verifyPresentedLease(fence.state(), lease) {
	case leaseStale:
		return fenceOut("superseded lease")
	case leaseNotHolder:
		return fenceOut("another process holds this epoch")
	case leaseAhead:
		// The claim has not reached the relay. Allowing it on the data routes would let a host
		// whose uplink is partitioned write alongside the holder for as long as the partition
		// lasts, which is exactly the contention this feature exists to remove.
		//
		// Unless nothing has ever claimed this identity: then there is no holder to contend with,
		// and refusing would break a daemon whose uplink cannot connect at all even though its
		// archive HTTP works -- which used to archive fine. The first successful claim moves the
		// mark off 0 and enforcement starts.
		if mode == leaseStrict && fence.FenceEpoch > 0 {
			return notEstablished("lease not claimed over the uplink yet")
		}
		if isDuplicateIdentity(fence.state(), lease) {
			deps.log().Warn("relay: identity-fenced: a machine accepted a control-plane write from a second writer",
				"machine", machineID, "holder", fence.FenceEpoch,
				"presented", describeEpoch(presented.FenceEpoch), "conflicts", recordConflict())
		}
		return allow()
	default: // leaseHolder
		return allow()
	}
}

// describeEpoch renders a presented epoch for a log line, including its absence.
func describeEpoch(epoch *int) any {
	if epoch == nil {
		return "none"
	}
	return *epoch
}

// presentedLeaseVerdict is verifyPresentedLease's answer.
type presentedLeaseVerdict string

const (
	// leaseHolder -- the presented lease is the one on record: allow.
	leaseHolder presentedLeaseVerdict = "holder"
	// leaseAhead -- strictly newer than anything ever claimed, i.e. a lease whose claim has not
	// reached the relay yet. **Not** treated as proof of being the writer.
	leaseAhead presentedLeaseVerdict = "ahead"
	// leaseStale -- an older epoch: the loser of a fence. Refuse, terminally.
	leaseStale presentedLeaseVerdict = "stale"
	// leaseNotHolder -- the current epoch, but a different process claimed it (two hosts copied one
	// counter file, so epochs collide). Refuse, terminally.
	leaseNotHolder presentedLeaseVerdict = "not-holder"
)

// verifyPresentedLease is `fence.ts`'s verifyPresentedLease, line for line.
//
// Beside DecideFenceClaim rather than folded into it: the claim decides whether to *raise* the
// mark and this decides whether a caller may act under it, and the two differ precisely on the
// `ahead` case -- a claim takes the lease, a presentation of the same value does not.
func verifyPresentedLease(current FenceState, presented presentedLease) presentedLeaseVerdict {
	if presented.FenceEpoch == nil {
		// Unreachable from checkWriterLease, which handles the absent case before calling. Written
		// out because a nil dereference here would be a panic on a request path.
		return leaseHolder
	}
	if *presented.FenceEpoch > current.FenceEpoch {
		return leaseAhead
	}
	if *presented.FenceEpoch < current.FenceEpoch {
		return leaseStale
	}
	if current.WriterID == nil || (presented.WriterID != nil && *current.WriterID == *presented.WriterID) {
		return leaseHolder
	}
	return leaseNotHolder
}

// isDuplicateIdentity reports two distinct writer ids seen for one machine id -- the
// duplicate-identity signature.
func isDuplicateIdentity(current FenceState, presented presentedLease) bool {
	return current.WriterID != nil && presented.WriterID != nil && *current.WriterID != *presented.WriterID
}

// ---- authorization and shaping, shared by the routes ----

// canMutateArchive says who may write an archive's control plane (register/confirm chunks, patch
// status).
//
// Deliberately narrower than CanWrite: an ordinary workspace member has no business writing another
// user's transcript archive, and could otherwise pre-confirm the owner's next chunk index or mark
// the archive complete, stalling or corrupting it. The daemon authenticates as the owning user, so
// it is unaffected.
func canMutateArchive(principalID string, row SessionArchive, role Role) bool {
	return principalID == row.OwnerUserID || CanManage(role)
}

// grantUnwrapsFor selects one unwrap per epoch the archive's chunks actually span.
//
// A reader who held the session key across a rotation can then open the whole transcript. Emitting
// a single grant tagged with the current epoch left every earlier chunk undecryptable.
func grantUnwrapsFor(grants []KeyGrant, sessionID string, keyIDs []int) []archiveUnwrap {
	wanted := make(map[int]struct{}, len(keyIDs))
	for _, keyID := range keyIDs {
		wanted[keyID] = struct{}{}
	}
	selected := make([]KeyGrant, 0, len(grants))
	for _, grant := range grants {
		if grant.Scope != "session" || grant.Session() != sessionID {
			continue
		}
		if _, ok := wanted[grant.Epoch()]; !ok {
			continue
		}
		selected = append(selected, grant)
	}
	sort.SliceStable(selected, func(i, j int) bool { return selected[i].Epoch() < selected[j].Epoch() })

	unwraps := make([]archiveUnwrap, 0, len(selected))
	for _, grant := range selected {
		unwraps = append(unwraps, archiveUnwrap{
			Kind: "grant", Boxed: grant.BoxedKey, Nonce: grant.Nonce,
			SenderPublicKey: grant.SenderPubKey, KeyID: grant.Epoch(),
		})
	}
	return unwraps
}
