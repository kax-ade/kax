// Package accountexport builds the self-service data export (#992 §5, #753 item 5): everything the
// relay's database holds about one account, as one JSON document.
//
// # The rule for what goes in
//
// The export is scoped by the **caller's own ids** -- the user id from the bearer token, the ids of
// the devices that user holds and the machines it enrolled -- and nothing else. Every query below is
// keyed by one of those three sets; none takes an id from the request. That is what makes "export
// someone else's account" impossible rather than merely refused.
//
// Within that scope three kinds of value are handled differently:
//
//   - **The account's own data** is included as stored: profile, memberships, devices, machines,
//     sessions' metadata, shares, invites, audit events.
//   - **Ciphertext the relay cannot read** is included as-is (base64 or the stored text), marked in
//     the field name or the format notes: session metadata, recovery wraps, key grants sealed to the
//     account's devices, recovery shares sealed to its devices. Only ciphertext *sealed to this
//     account* (or written by it) is included; material sealed to someone else is not.
//   - **Secrets and secret-equivalents** are never included: password hash, refresh-token hashes,
//     email-verification and reclaim token hashes, auth-key token hashes, device-code hashes and user
//     codes, workspace invite codes. Their *existence* and timestamps are, so the person can see what
//     credentials exist.
//
// Other people appear only as opaque user ids, and only where the row describes a relationship with
// this account (who it shared a machine with, who redeemed an invite it created, who last mentioned
// it). No other person's name, email, key, device or avatar is ever read.
//
// # Table by table
//
// The list in Excluded below and the queries in Build together cover every table in the schema;
// TestTheExportCoversEveryTable (server package) fails when a migration adds a table this file does
// not mention.
package accountexport

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/schema"
)

// FormatName and FormatVersion identify the document. A consumer checks both.
const (
	FormatName    = "cadre.account-export"
	FormatVersion = 1
)

// ErrAccountNotFound reports that the account no longer exists (a concurrent deletion won).
var ErrAccountNotFound = errors.New("accountexport: no such account")

// Exporter reads an account's data through the read-only pool.
type Exporter struct {
	reader *sql.DB
	schema string
}

// New builds an exporter over `db.DB.Reader` and the schema `cadre-api` owns (where the audit log
// and the suspension table live).
func New(reader *sql.DB, apiSchema string) *Exporter {
	if reader == nil {
		panic("accountexport.New: a read-only *sql.DB is required (db.DB.Reader)")
	}
	schema.MustBeUsable("accountexport.New", apiSchema)
	return &Exporter{reader: reader, schema: apiSchema}
}

// Exclusion is one thing the export deliberately leaves out, with the reason. Shipped inside the
// document so the file explains itself.
type Exclusion struct {
	What string `json:"what"`
	Why  string `json:"why"`
}

// Excluded is every table (or column group) left out, and why. Kept in step with Build by
// TestTheExportCoversEveryTable.
var Excluded = []Exclusion{
	{"User.passwordHash", "A password hash is a secret-equivalent; the export says only whether one is set."},
	{"RefreshToken.tokenHash, EmailVerification.tokenHash, AuthKey.tokenHash",
		"Token hashes are secret-equivalents. The rows' timestamps and state are included."},
	{"DeviceAuthRequest.deviceCodeHash, DeviceAuthRequest.userCode",
		"The device-sign-in code and its hash are credentials. The request's state and times are included."},
	{"WorkspaceInvite.code, WorkspaceInviteLink.code",
		"Invite codes are bearer credentials for joining a workspace. The invites' other fields are included."},
	{"EmailReclaim", "Keyed by an email address, not an account: its rows can predate your account holding that " +
		"address (a previous, deleted sign-up), so they are not attributable to you."},
	{"api.authorization_epoch", "Internal revocation counters with no information beyond the ids already exported."},
	{"api.resource_tombstone, api.tombstone_confirmation",
		"Deletion bookkeeping for workspaces, projects and checkouts; holds no personal data."},
	{"api.goose_db_version", "Schema migration bookkeeping."},
	{"AltchaSolution", "Spent proof-of-work puzzles; not linked to any account."},
	{"Machine fence columns, MachineFence, ArchiveChunk.fenceEpoch, ArchiveProjection.fenceEpoch",
		"Internal writer-fencing leases that decide which daemon process may write; no personal data."},
	{"MachineShareManifest",
		"Owner-signed cryptographic share-list manifests for private workspaces; the underlying sharing relationships are exported under SharesGranted, SharesReceived and MachineRolePolicies."},
	{"KeyGrant rows sealed to other people, ArchiveKeyWrap rows for the workspace (recipient \"org\") or the relay (recipient \"relay\")",
		"Ciphertext sealed to someone else's key: other people's data, and unreadable by this account."},
	{"RecoveryShare.sealedShare of this account's own recovery shares",
		"Sealed to the guardians' devices, so only the guardian can open it; the share's metadata is included."},
	{"Other members of your workspaces and projects, other people's machines' details",
		"Other people's data. Workspaces, projects and machines appear only as your membership or share in them."},
	{"Session archive contents (object storage)",
		"End-to-end encrypted transcript chunks are stored outside the database; this lists their metadata. " +
			"Open an archive in the app to read it."},
	{"Plugin registry publishers",
		"Held by the separate plugin registry service, not this database; GET /registry/v1/publishers/mine lists them."},
	{"Rate-limit counters, presence and logs",
		"Transient operational state that is not stored per account in the database."},
}

// Build reads the account's whole export in one read-only, repeatable-read transaction, so the
// document is one consistent snapshot. ErrAccountNotFound when there is no such user.
func (e *Exporter) Build(ctx context.Context, userID string, now time.Time) (*Document, error) {
	tx, err := e.reader.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return nil, fmt.Errorf("accountexport: begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	b := &builder{ctx: ctx, tx: tx, user: userID, schema: e.schema}

	doc := &Document{
		Format:     FormatName,
		Version:    FormatVersion,
		ExportedAt: iso(now),
		UserID:     userID,
		Notes:      formatNotes,
		Excluded:   Excluded,
	}
	if doc.Account, err = b.account(); err != nil {
		return nil, err
	}
	for _, step := range []func(*Document) error{
		b.suspension, b.clerkIdentities, b.selectionMemory, b.devices, b.deviceSignIns, b.refreshTokens,
		b.emailVerifications, b.rootWraps, b.recoveryWraps, b.recoverySharesOfAccount, b.recoverySharesHeld,
		b.orgRecoverySharesHeld, b.workspaces, b.projects, b.invitesCreated, b.invitesRedeemed,
		b.workspaceInvitations, b.workspaceJoinRequests, b.inviteLinksCreated, b.inviteLinksRedeemed,
		b.authKeys, b.machines, b.machineRolePolicies, b.checkouts, b.sessions, b.sharesReceived,
		b.sharesGranted, b.keyGrants, b.mentions, b.archives, b.archiveChunks, b.archiveProjections,
		b.archiveKeyWraps, b.archiveAuditEvents, b.auditEvents,
	} {
		if err := step(doc); err != nil {
			return nil, err
		}
	}
	return doc, nil
}

// formatNotes is the document's own description of its conventions.
var formatNotes = []string{
	"Timestamps are RFC 3339 in UTC. Null means the value is not set.",
	"Fields named encrypted*, boxed*, sealed*, wrap or ciphertext hold end-to-end encrypted data the relay " +
		"cannot read. They are exported exactly as stored, and can only be opened with keys on your devices " +
		"(or your recovery code / password, for the recovery wraps).",
	"Other people appear only as opaque user ids where a row records a relationship with you. Their names, " +
		"addresses and keys are not included.",
	"See \"excluded\" for what this export leaves out and why.",
}

// Document is the export. Every list is non-nil, so it marshals as `[]` rather than `null`.
type Document struct {
	Format     string      `json:"format"`
	Version    int         `json:"version"`
	ExportedAt string      `json:"exportedAt"`
	UserID     string      `json:"userId"`
	Notes      []string    `json:"notes"`
	Excluded   []Exclusion `json:"excluded"`

	Account         Account          `json:"account"`
	Suspension      *Suspension      `json:"suspension"`
	ClerkIdentities []ClerkIdentity  `json:"clerkIdentities"`
	SelectionMemory *SelectionMemory `json:"selectionMemory"`

	Devices               []Device               `json:"devices"`
	DeviceSignInRequests  []DeviceSignIn         `json:"deviceSignInRequests"`
	RefreshTokens         []RefreshToken         `json:"refreshTokens"`
	EmailVerifications    []EmailVerification    `json:"emailVerifications"`
	RecoveryRootWraps     []RootWrap             `json:"recoveryRootWraps"`
	RecoveryDeviceWraps   []RecoveryWrap         `json:"recoveryDeviceWraps"`
	RecoveryShares        []RecoveryShare        `json:"recoveryShares"`
	RecoverySharesHeld    []RecoveryShareHeld    `json:"recoverySharesHeld"`
	OrgRecoverySharesHeld []OrgRecoveryShare     `json:"orgRecoverySharesHeld"`
	Workspaces            []Workspace            `json:"workspaces"`
	Projects              []Project              `json:"projects"`
	InvitesCreated        []InviteCreated        `json:"invitesCreated"`
	InvitesRedeemed       []InviteRedeemed       `json:"invitesRedeemed"`
	WorkspaceInvitations  []WorkspaceInvitation  `json:"workspaceInvitations"`
	WorkspaceJoinRequests []WorkspaceJoinRequest `json:"workspaceJoinRequests"`
	InviteLinksCreated    []InviteLinkCreated    `json:"inviteLinksCreated"`
	InviteLinksRedeemed   []InviteLinkRedeemed   `json:"inviteLinksRedeemed"`
	AuthKeys              []AuthKey              `json:"authKeys"`
	Machines              []Machine              `json:"machines"`
	MachineRolePolicies   []MachineRolePolicy    `json:"machineRolePolicies"`
	Checkouts             []Checkout             `json:"checkouts"`
	Sessions              []Session              `json:"sessions"`
	SharesReceived        []ShareReceived        `json:"sharesReceived"`
	SharesGranted         []ShareGranted         `json:"sharesGranted"`
	KeyGrants             []KeyGrant             `json:"keyGrants"`
	Mentions              []Mention              `json:"mentions"`
	SessionArchives       []SessionArchive       `json:"sessionArchives"`
	ArchiveChunks         []ArchiveChunk         `json:"archiveChunks"`
	ArchiveProjections    []ArchiveProjection    `json:"archiveProjections"`
	ArchiveKeyWraps       []ArchiveKeyWrap       `json:"archiveKeyWraps"`
	ArchiveAuditEvents    []ArchiveAuditEvent    `json:"archiveAuditEvents"`
	AuditEvents           []AuditEvent           `json:"auditEvents"`
}

// Account is the `User` row, without the password hash.
type Account struct {
	DisplayName        string  `json:"displayName"`
	Email              *string `json:"email"`
	EmailVerifiedAt    *string `json:"emailVerifiedAt"`
	IsAdmin            bool    `json:"isAdmin"`
	CreatedAt          string  `json:"createdAt"`
	PasswordSet        bool    `json:"passwordSet"`
	SecureTierChosenAt *string `json:"secureTierChosenAt"`
	// RecoveryCodeWrap is ciphertext under the account's recovery code.
	RecoveryCodeWrap  *string `json:"recoveryCodeWrap"`
	RecoveryPublicKey *string `json:"recoveryPublicKey"`
	Avatar            *Avatar `json:"avatar"`
}

type ClerkIdentity struct {
	Issuer    string `json:"issuer"`
	Subject   string `json:"subject"`
	CreatedAt string `json:"createdAt"`
}

func (b *builder) clerkIdentities(d *Document) (err error) {
	d.ClerkIdentities, err = collect(b, "Clerk identities", `SELECT issuer, subject, "createdAt" FROM public."ClerkIdentity" WHERE "userId"=$1 ORDER BY issuer, subject`,
		func(r *sql.Rows) (ClerkIdentity, error) {
			var v ClerkIdentity
			var created time.Time
			err := r.Scan(&v.Issuer, &v.Subject, &created)
			v.CreatedAt = iso(created)
			return v, err
		}, b.user)
	return err
}

// SelectionMemory is this account's roaming scope selection snapshot.
type SelectionMemory struct {
	Version   int             `json:"version"`
	State     json.RawMessage `json:"state"`
	UpdatedAt string          `json:"updatedAt"`
}

func (b *builder) selectionMemory(d *Document) error {
	var m SelectionMemory
	var raw []byte
	var updated time.Time
	err := b.tx.QueryRowContext(b.ctx, `
		SELECT "version", "state", "updatedAt"
		  FROM public."UserSelectionMemory" WHERE "userId" = $1`, b.user).Scan(&m.Version, &raw, &updated)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("accountexport: reading selection memory: %w", err)
	}
	m.State = json.RawMessage(raw)
	m.UpdatedAt = iso(updated)
	d.SelectionMemory = &m
	return nil
}

// Avatar is the profile picture, base64.
type Avatar struct {
	Mime    string `json:"mime"`
	Version string `json:"version"`
	Base64  string `json:"base64"`
}

// Suspension is set when an operator has suspended the account.
type Suspension struct {
	SuspendedAt string `json:"suspendedAt"`
	Reason      string `json:"reason"`
}

type Device struct {
	ID         string  `json:"id"`
	PublicKey  string  `json:"publicKey"`
	Kind       string  `json:"kind"`
	Name       string  `json:"name"`
	CreatedAt  string  `json:"createdAt"`
	LastSeenAt string  `json:"lastSeenAt"`
	RevokedAt  *string `json:"revokedAt"`
	Cert       *string `json:"cert"`
	CertSig    *string `json:"certSig"`
}

type DeviceSignIn struct {
	ID              string  `json:"id"`
	Status          string  `json:"status"`
	DeviceKind      string  `json:"deviceKind"`
	DevicePublicKey *string `json:"devicePublicKey"`
	RequestedFrom   *string `json:"requestedFrom"`
	UserAgent       *string `json:"userAgent"`
	CreatedAt       string  `json:"createdAt"`
	ExpiresAt       string  `json:"expiresAt"`
}

type RefreshToken struct {
	DeviceID  *string `json:"deviceId"`
	CreatedAt string  `json:"createdAt"`
	ExpiresAt string  `json:"expiresAt"`
	RevokedAt *string `json:"revokedAt"`
}

type EmailVerification struct {
	ExpiresAt  string  `json:"expiresAt"`
	ConsumedAt *string `json:"consumedAt"`
}

type RootWrap struct {
	Kind      string `json:"kind"`
	Wrap      string `json:"wrap"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

type RecoveryWrap struct {
	DeviceID        string `json:"deviceId"`
	Boxed           string `json:"boxed"`
	Nonce           string `json:"nonce"`
	SenderPublicKey string `json:"senderPublicKey"`
	CreatedAt       string `json:"createdAt"`
}

// RecoveryShare is one share of this account's recovery secret, held by a guardian. Metadata only:
// the sealed share is sealed to the guardian's device.
type RecoveryShare struct {
	ID               string `json:"id"`
	GuardianDeviceID string `json:"guardianDeviceId"`
	Threshold        int    `json:"threshold"`
	TotalShares      int    `json:"totalShares"`
	CreatedAt        string `json:"createdAt"`
}

// RecoveryShareHeld is a share of someone else's recovery secret sealed to one of this account's
// devices: this account is the guardian.
type RecoveryShareHeld struct {
	ID               string `json:"id"`
	ForUserID        string `json:"forUserId"`
	GuardianDeviceID string `json:"guardianDeviceId"`
	Threshold        int    `json:"threshold"`
	TotalShares      int    `json:"totalShares"`
	SealedShare      string `json:"sealedShare"`
	Nonce            string `json:"nonce"`
	SenderPublicKey  string `json:"senderPublicKey"`
	CreatedAt        string `json:"createdAt"`
}

type OrgRecoveryShare struct {
	ID                   string  `json:"id"`
	WorkspaceID          string  `json:"workspaceId"`
	AdminDeviceID        string  `json:"adminDeviceId"`
	Threshold            int     `json:"threshold"`
	TotalShares          int     `json:"totalShares"`
	SealedShare          string  `json:"sealedShare"`
	Nonce                string  `json:"nonce"`
	SenderPublicKey      string  `json:"senderPublicKey"`
	OrgRecoveryPublicKey *string `json:"orgRecoveryPublicKey"`
	CreatedAt            string  `json:"createdAt"`
}

// Workspace is one membership, with the workspace's own settings.
type Workspace struct {
	ID                   string  `json:"id"`
	Name                 string  `json:"name"`
	Role                 string  `json:"role"`
	JoinedAt             string  `json:"joinedAt"`
	CreatedAt            string  `json:"createdAt"`
	ArchiveEnabled       bool    `json:"archiveEnabled"`
	ArchiveMode          string  `json:"archiveMode"`
	ArchiveQuotaBytes    int64   `json:"archiveQuotaBytes"`
	ArchiveRetentionDays int     `json:"archiveRetentionDays"`
	RecoveryMode         string  `json:"recoveryMode"`
	TrustMode            string  `json:"trustMode"`
	OrgRecoveryPublicKey *string `json:"orgRecoveryPublicKey"`
}

// Project is one project membership.
type Project struct {
	ID          string `json:"id"`
	WorkspaceID string `json:"workspaceId"`
	Name        string `json:"name"`
	Role        string `json:"role"`
	CreatedAt   string `json:"createdAt"`
}

type InviteCreated struct {
	WorkspaceID  string  `json:"workspaceId"`
	Role         string  `json:"role"`
	CreatedAt    string  `json:"createdAt"`
	ExpiresAt    string  `json:"expiresAt"`
	UsedByUserID *string `json:"usedByUserId"`
}

type InviteRedeemed struct {
	WorkspaceID     string `json:"workspaceId"`
	Role            string `json:"role"`
	CreatedByUserID string `json:"createdByUserId"`
	CreatedAt       string `json:"createdAt"`
}

type WorkspaceInvitation struct {
	ID              string  `json:"id"`
	WorkspaceID     string  `json:"workspaceId"`
	InvitedUserID   string  `json:"invitedUserId"`
	Role            string  `json:"role"`
	InvitedByUserID string  `json:"invitedByUserId"`
	Status          string  `json:"status"`
	CreatedAt       string  `json:"createdAt"`
	DecidedAt       *string `json:"decidedAt"`
}

type WorkspaceJoinRequest struct {
	ID              string  `json:"id"`
	WorkspaceID     string  `json:"workspaceId"`
	Status          string  `json:"status"`
	Message         *string `json:"message"`
	CreatedAt       string  `json:"createdAt"`
	DecidedByUserID *string `json:"decidedByUserId"`
	DecidedAt       *string `json:"decidedAt"`
}

type InviteLinkCreated struct {
	ID          string  `json:"id"`
	WorkspaceID string  `json:"workspaceId"`
	Role        string  `json:"role"`
	MaxUses     int     `json:"maxUses"`
	UseCount    int     `json:"useCount"`
	ExpiresAt   string  `json:"expiresAt"`
	RevokedAt   *string `json:"revokedAt"`
	CreatedAt   string  `json:"createdAt"`
}

type InviteLinkRedeemed struct {
	LinkID          string `json:"linkId"`
	WorkspaceID     string `json:"workspaceId"`
	Role            string `json:"role"`
	CreatedByUserID string `json:"createdByUserId"`
	RedeemedAt      string `json:"redeemedAt"`
}

type AuthKey struct {
	ID          string  `json:"id"`
	WorkspaceID string  `json:"workspaceId"`
	Role        string  `json:"role"`
	Name        string  `json:"name"`
	MaxUses     int     `json:"maxUses"`
	Uses        int     `json:"uses"`
	CreatedAt   string  `json:"createdAt"`
	ExpiresAt   string  `json:"expiresAt"`
	RevokedAt   *string `json:"revokedAt"`
}

type Machine struct {
	ID           string  `json:"id"`
	PublicKey    string  `json:"publicKey"`
	Name         string  `json:"name"`
	NameOverride *string `json:"nameOverride"`
	WorkspaceID  *string `json:"workspaceId"`
	Shared       bool    `json:"shared"`
	CreatedAt    string  `json:"createdAt"`
	LastSeenAt   string  `json:"lastSeenAt"`
}

type MachineRolePolicy struct {
	MachineID     string `json:"machineId"`
	WorkspaceRole string `json:"workspaceRole"`
	Permission    string `json:"permission"`
	CreatedAt     string `json:"createdAt"`
	UpdatedAt     string `json:"updatedAt"`
}

type Checkout struct {
	ID              string  `json:"id"`
	ProjectID       string  `json:"projectId"`
	WorkspaceID     string  `json:"workspaceId"`
	MachineID       string  `json:"machineId"`
	Path            string  `json:"path"`
	DaemonProjectID *string `json:"daemonProjectId"`
	CreatedAt       string  `json:"createdAt"`
}

// Session is a session on one of this account's machines. EncryptedMeta is ciphertext.
type Session struct {
	ID            string  `json:"id"`
	MachineID     string  `json:"machineId"`
	Status        string  `json:"status"`
	State         string  `json:"state"`
	ProjectID     *string `json:"projectId"`
	CheckoutID    *string `json:"checkoutId"`
	EncryptedMeta string  `json:"encryptedMeta"`
	UpdatedAt     string  `json:"updatedAt"`
}

// ShareReceived is access to someone else's machine.
type ShareReceived struct {
	MachineID string `json:"machineId"`
	Role      string `json:"role"`
	CreatedAt string `json:"createdAt"`
}

// ShareGranted is access this account gave someone to one of its machines.
type ShareGranted struct {
	MachineID string `json:"machineId"`
	UserID    string `json:"userId"`
	Role      string `json:"role"`
	CreatedAt string `json:"createdAt"`
}

// KeyGrant is a session or machine key sealed to this account (or one of its devices).
type KeyGrant struct {
	MachineID       string `json:"machineId"`
	Scope           string `json:"scope"`
	SessionID       string `json:"sessionId"`
	GranteeDeviceID string `json:"granteeDeviceId"`
	KeyID           int    `json:"keyId"`
	BoxedKey        string `json:"boxedKey"`
	Nonce           string `json:"nonce"`
	SenderPublicKey string `json:"senderPublicKey"`
}

// Mention is an unread-mention counter for this account.
type Mention struct {
	MachineID      string  `json:"machineId"`
	SessionID      string  `json:"sessionId"`
	Count          int     `json:"count"`
	LastFromUserID *string `json:"lastFromUserId"`
	LastAt         *string `json:"lastAt"`
	UpdatedAt      string  `json:"updatedAt"`
}

type SessionArchive struct {
	ID              string  `json:"id"`
	SessionID       string  `json:"sessionId"`
	WorkspaceID     string  `json:"workspaceId"`
	MachineID       *string `json:"machineId"`
	Vendor          string  `json:"vendor"`
	Status          string  `json:"status"`
	ChunkCount      int     `json:"chunkCount"`
	TotalBytes      int64   `json:"totalBytes"`
	ParentSessionID *string `json:"parentSessionId"`
	CurrentKeyID    int     `json:"currentKeyId"`
	CreatedAt       string  `json:"createdAt"`
	UpdatedAt       string  `json:"updatedAt"`
}

type ArchiveChunk struct {
	ArchiveID   string  `json:"archiveId"`
	Index       int     `json:"index"`
	KeyID       int     `json:"keyId"`
	ObjectKey   string  `json:"objectKey"`
	Nonce       string  `json:"nonce"`
	Encoding    string  `json:"encoding"`
	SHA256      string  `json:"sha256"`
	Size        int     `json:"size"`
	Confirmed   bool    `json:"confirmed"`
	CreatedAt   string  `json:"createdAt"`
	ConfirmedAt *string `json:"confirmedAt"`
}

type ArchiveProjection struct {
	ArchiveID   string  `json:"archiveId"`
	Revision    int     `json:"revision"`
	KeyID       int     `json:"keyId"`
	ObjectKey   string  `json:"objectKey"`
	Nonce       string  `json:"nonce"`
	Encoding    string  `json:"encoding"`
	SHA256      string  `json:"sha256"`
	Size        int     `json:"size"`
	CoversBytes int64   `json:"coversBytes"`
	Confirmed   bool    `json:"confirmed"`
	CreatedAt   string  `json:"createdAt"`
	ConfirmedAt *string `json:"confirmedAt"`
}

// ArchiveKeyWrap is an archive key sealed to this account (recipient "owner").
type ArchiveKeyWrap struct {
	ArchiveID       string `json:"archiveId"`
	KeyID           int    `json:"keyId"`
	Boxed           string `json:"boxed"`
	Nonce           string `json:"nonce"`
	SenderPublicKey string `json:"senderPublicKey"`
	CreatedAt       string `json:"createdAt"`
}

// ArchiveAuditEvent is one entry in the archive audit log for an archive owned by this account or
// an action this account performed.
type ArchiveAuditEvent struct {
	ID          string  `json:"id"`
	WorkspaceID string  `json:"workspaceId"`
	ArchiveID   *string `json:"archiveId"`
	SessionID   *string `json:"sessionId"`
	Actor       string  `json:"actor"`
	Action      string  `json:"action"`
	Encoding    string  `json:"encoding"`
	ChunkCount  int     `json:"chunkCount"`
	TTLSeconds  int     `json:"ttlSeconds"`
	CreatedAt   string  `json:"createdAt"`
}

// AuditEvent is one entry of the relay's lifecycle log about this account, its devices or its
// machines, or one this account caused.
type AuditEvent struct {
	Seq         int64  `json:"seq"`
	Type        string `json:"type"`
	SubjectKind string `json:"subjectKind"`
	// SubjectID is omitted when the subject is not this account, one of its devices or machines:
	// an event this account caused to someone else is listed without naming them.
	SubjectID   *string `json:"subjectId"`
	Reason      string  `json:"reason"`
	Actor       string  `json:"actor"`
	FromScopeID string  `json:"fromScopeId,omitempty"`
	ToScopeID   string  `json:"toScopeId,omitempty"`
	RecordedAt  string  `json:"recordedAt"`
}

// --- the reads -------------------------------------------------------------------------------

type builder struct {
	ctx    context.Context
	tx     *sql.Tx
	user   string
	schema string
}

// collect runs a query and appends one scanned value per row. Never returns a nil slice.
func collect[T any](b *builder, what, query string, scan func(*sql.Rows) (T, error), args ...any) ([]T, error) {
	rows, err := b.tx.QueryContext(b.ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("accountexport: reading %s: %w", what, err)
	}
	defer func() { _ = rows.Close() }()
	out := []T{}
	for rows.Next() {
		value, err := scan(rows)
		if err != nil {
			return nil, fmt.Errorf("accountexport: scanning %s: %w", what, err)
		}
		out = append(out, value)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("accountexport: reading %s: %w", what, err)
	}
	return out, nil
}

// The three id sets every query is scoped by, as SQL fragments. Written inline in each query rather
// than read into Go first, so the scope is visible beside the table it scopes.
const (
	ownDevices  = `(SELECT "id" FROM public."Device" WHERE "userId" = $1)`
	ownMachines = `(SELECT "id" FROM public."Machine" WHERE "ownerUserId" = $1)`
	ownArchives = `(SELECT "id" FROM public."SessionArchive" WHERE "ownerUserId" = $1)`
)

func (b *builder) account() (Account, error) {
	var (
		a                                                           Account
		email, recoveryWrap, recoveryKey, avatarMime, avatarVersion sql.NullString
		verified, tier                                              sql.NullTime
		created                                                     time.Time
		avatar                                                      []byte
	)
	err := b.tx.QueryRowContext(b.ctx, `
		SELECT "displayName", "email", "emailVerifiedAt", "isAdmin", "createdAt",
		       "passwordHash" IS NOT NULL, "secureTierChosenAt", "recoveryCodeWrap", "recoveryPublicKey",
		       "avatarData", "avatarMime", "avatarVersion"
		  FROM public."User" WHERE "id" = $1`, b.user).Scan(
		&a.DisplayName, &email, &verified, &a.IsAdmin, &created, &a.PasswordSet, &tier,
		&recoveryWrap, &recoveryKey, &avatar, &avatarMime, &avatarVersion)
	if errors.Is(err, sql.ErrNoRows) {
		return a, ErrAccountNotFound
	}
	if err != nil {
		return a, fmt.Errorf("accountexport: reading the account: %w", err)
	}
	a.Email, a.EmailVerifiedAt, a.CreatedAt = str(email), isoNull(verified), iso(created)
	a.SecureTierChosenAt, a.RecoveryCodeWrap, a.RecoveryPublicKey = isoNull(tier), str(recoveryWrap), str(recoveryKey)
	if avatar != nil {
		a.Avatar = &Avatar{Mime: avatarMime.String, Version: avatarVersion.String,
			Base64: base64.StdEncoding.EncodeToString(avatar)}
	}
	return a, nil
}

func (b *builder) suspension(d *Document) error {
	var s Suspension
	var at time.Time
	err := b.tx.QueryRowContext(b.ctx,
		`SELECT suspended_at, reason FROM `+b.schema+`.account_suspension WHERE user_id = $1`, b.user).Scan(&at, &s.Reason)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("accountexport: reading the suspension: %w", err)
	}
	s.SuspendedAt = iso(at)
	d.Suspension = &s
	return nil
}

func (b *builder) devices(d *Document) (err error) {
	d.Devices, err = collect(b, "devices", `
		SELECT "id", "publicKey", "kind", "name", "createdAt", "lastSeenAt", "revokedAt", "cert", "certSig"
		  FROM public."Device" WHERE "userId" = $1 ORDER BY "createdAt", "id"`,
		func(r *sql.Rows) (Device, error) {
			var v Device
			var created, seen time.Time
			var revoked sql.NullTime
			var cert, sig sql.NullString
			err := r.Scan(&v.ID, &v.PublicKey, &v.Kind, &v.Name, &created, &seen, &revoked, &cert, &sig)
			v.CreatedAt, v.LastSeenAt, v.RevokedAt, v.Cert, v.CertSig = iso(created), iso(seen), isoNull(revoked), str(cert), str(sig)
			return v, err
		}, b.user)
	return err
}

func (b *builder) deviceSignIns(d *Document) (err error) {
	d.DeviceSignInRequests, err = collect(b, "device sign-in requests", `
		SELECT "id", "status", "deviceKind", "devicePublicKey", "requestedFrom", "userAgent", "createdAt", "expiresAt"
		  FROM public."DeviceAuthRequest" WHERE "userId" = $1 ORDER BY "createdAt", "id"`,
		func(r *sql.Rows) (DeviceSignIn, error) {
			var v DeviceSignIn
			var key, requestedFrom, userAgent sql.NullString
			var created, expires time.Time
			err := r.Scan(&v.ID, &v.Status, &v.DeviceKind, &key, &requestedFrom, &userAgent, &created, &expires)
			v.DevicePublicKey, v.RequestedFrom, v.UserAgent = str(key), str(requestedFrom), str(userAgent)
			v.CreatedAt, v.ExpiresAt = iso(created), iso(expires)
			return v, err
		}, b.user)
	return err
}

func (b *builder) refreshTokens(d *Document) (err error) {
	d.RefreshTokens, err = collect(b, "refresh tokens", `
		SELECT "deviceId", "createdAt", "expiresAt", "revokedAt"
		  FROM public."RefreshToken" WHERE "userId" = $1 ORDER BY "createdAt"`,
		func(r *sql.Rows) (RefreshToken, error) {
			var v RefreshToken
			var device sql.NullString
			var created, expires time.Time
			var revoked sql.NullTime
			err := r.Scan(&device, &created, &expires, &revoked)
			v.DeviceID, v.CreatedAt, v.ExpiresAt, v.RevokedAt = str(device), iso(created), iso(expires), isoNull(revoked)
			return v, err
		}, b.user)
	return err
}

func (b *builder) emailVerifications(d *Document) (err error) {
	d.EmailVerifications, err = collect(b, "email verifications", `
		SELECT "expiresAt", "consumedAt" FROM public."EmailVerification" WHERE "userId" = $1 ORDER BY "expiresAt"`,
		func(r *sql.Rows) (EmailVerification, error) {
			var v EmailVerification
			var expires time.Time
			var consumed sql.NullTime
			err := r.Scan(&expires, &consumed)
			v.ExpiresAt, v.ConsumedAt = iso(expires), isoNull(consumed)
			return v, err
		}, b.user)
	return err
}

func (b *builder) rootWraps(d *Document) (err error) {
	d.RecoveryRootWraps, err = collect(b, "root wraps", `
		SELECT "kind", "wrap", "createdAt", "updatedAt" FROM public."UserRootWrap" WHERE "userId" = $1 ORDER BY "kind"`,
		func(r *sql.Rows) (RootWrap, error) {
			var v RootWrap
			var created, updated time.Time
			err := r.Scan(&v.Kind, &v.Wrap, &created, &updated)
			v.CreatedAt, v.UpdatedAt = iso(created), iso(updated)
			return v, err
		}, b.user)
	return err
}

func (b *builder) recoveryWraps(d *Document) (err error) {
	d.RecoveryDeviceWraps, err = collect(b, "recovery wraps", `
		SELECT "deviceId", "boxed", "nonce", "senderPublicKey", "createdAt"
		  FROM public."UserRecoveryWrap" WHERE "userId" = $1 ORDER BY "deviceId"`,
		func(r *sql.Rows) (RecoveryWrap, error) {
			var v RecoveryWrap
			var created time.Time
			err := r.Scan(&v.DeviceID, &v.Boxed, &v.Nonce, &v.SenderPublicKey, &created)
			v.CreatedAt = iso(created)
			return v, err
		}, b.user)
	return err
}

func (b *builder) recoverySharesOfAccount(d *Document) (err error) {
	d.RecoveryShares, err = collect(b, "recovery shares", `
		SELECT "id", "guardianDeviceId", "threshold", "totalShares", "createdAt"
		  FROM public."RecoveryShare" WHERE "userId" = $1 ORDER BY "id"`,
		func(r *sql.Rows) (RecoveryShare, error) {
			var v RecoveryShare
			var created time.Time
			err := r.Scan(&v.ID, &v.GuardianDeviceID, &v.Threshold, &v.TotalShares, &created)
			v.CreatedAt = iso(created)
			return v, err
		}, b.user)
	return err
}

func (b *builder) recoverySharesHeld(d *Document) (err error) {
	d.RecoverySharesHeld, err = collect(b, "recovery shares held", `
		SELECT "id", "userId", "guardianDeviceId", "threshold", "totalShares", "sealedShare", "nonce",
		       "senderPublicKey", "createdAt"
		  FROM public."RecoveryShare" WHERE "guardianDeviceId" IN `+ownDevices+` ORDER BY "id"`,
		func(r *sql.Rows) (RecoveryShareHeld, error) {
			var v RecoveryShareHeld
			var created time.Time
			err := r.Scan(&v.ID, &v.ForUserID, &v.GuardianDeviceID, &v.Threshold, &v.TotalShares,
				&v.SealedShare, &v.Nonce, &v.SenderPublicKey, &created)
			v.CreatedAt = iso(created)
			return v, err
		}, b.user)
	return err
}

func (b *builder) orgRecoverySharesHeld(d *Document) (err error) {
	d.OrgRecoverySharesHeld, err = collect(b, "organisation recovery shares", `
		SELECT "id", "workspaceId", "adminDeviceId", "threshold", "totalShares", "sealedShare", "nonce",
		       "senderPublicKey", "orgRecoveryPublicKey", "createdAt"
		  FROM public."OrgRecoveryShare" WHERE "adminDeviceId" IN `+ownDevices+` ORDER BY "id"`,
		func(r *sql.Rows) (OrgRecoveryShare, error) {
			var v OrgRecoveryShare
			var key sql.NullString
			var created time.Time
			err := r.Scan(&v.ID, &v.WorkspaceID, &v.AdminDeviceID, &v.Threshold, &v.TotalShares,
				&v.SealedShare, &v.Nonce, &v.SenderPublicKey, &key, &created)
			v.OrgRecoveryPublicKey, v.CreatedAt = str(key), iso(created)
			return v, err
		}, b.user)
	return err
}

func (b *builder) workspaces(d *Document) (err error) {
	d.Workspaces, err = collect(b, "workspaces", `
		SELECT w."id", w."name", m."role", m."createdAt", w."createdAt", w."archiveEnabled",
		       w."archiveMode", w."archiveQuotaBytes", w."archiveRetentionDays",
		       w."recoveryMode", w."trustMode", w."orgRecoveryPublicKey"
		  FROM public."WorkspaceMember" m JOIN public."Workspace" w ON w."id" = m."workspaceId"
		 WHERE m."userId" = $1 ORDER BY w."createdAt", w."id"`,
		func(r *sql.Rows) (Workspace, error) {
			var v Workspace
			var joined, created time.Time
			var key sql.NullString
			err := r.Scan(&v.ID, &v.Name, &v.Role, &joined, &created, &v.ArchiveEnabled,
				&v.ArchiveMode, &v.ArchiveQuotaBytes, &v.ArchiveRetentionDays,
				&v.RecoveryMode, &v.TrustMode, &key)
			v.JoinedAt, v.CreatedAt, v.OrgRecoveryPublicKey = iso(joined), iso(created), str(key)
			return v, err
		}, b.user)
	return err
}

func (b *builder) projects(d *Document) (err error) {
	d.Projects, err = collect(b, "projects", `
		SELECT p."id", p."workspaceId", p."name", m."role", p."createdAt"
		  FROM public."WorkspaceProjectMember" m JOIN public."WorkspaceProject" p ON p."id" = m."projectId"
		 WHERE m."userId" = $1 ORDER BY p."createdAt", p."id"`,
		func(r *sql.Rows) (Project, error) {
			var v Project
			var created time.Time
			err := r.Scan(&v.ID, &v.WorkspaceID, &v.Name, &v.Role, &created)
			v.CreatedAt = iso(created)
			return v, err
		}, b.user)
	return err
}

func (b *builder) invitesCreated(d *Document) (err error) {
	d.InvitesCreated, err = collect(b, "invites created", `
		SELECT "workspaceId", "role", "createdAt", "expiresAt", "usedByUserId"
		  FROM public."WorkspaceInvite" WHERE "createdByUserId" = $1 ORDER BY "createdAt"`,
		func(r *sql.Rows) (InviteCreated, error) {
			var v InviteCreated
			var created, expires time.Time
			var used sql.NullString
			err := r.Scan(&v.WorkspaceID, &v.Role, &created, &expires, &used)
			v.CreatedAt, v.ExpiresAt, v.UsedByUserID = iso(created), iso(expires), str(used)
			return v, err
		}, b.user)
	return err
}

func (b *builder) invitesRedeemed(d *Document) (err error) {
	d.InvitesRedeemed, err = collect(b, "invites redeemed", `
		SELECT "workspaceId", "role", "createdByUserId", "createdAt"
		  FROM public."WorkspaceInvite" WHERE "usedByUserId" = $1 ORDER BY "createdAt"`,
		func(r *sql.Rows) (InviteRedeemed, error) {
			var v InviteRedeemed
			var created time.Time
			err := r.Scan(&v.WorkspaceID, &v.Role, &v.CreatedByUserID, &created)
			v.CreatedAt = iso(created)
			return v, err
		}, b.user)
	return err
}

func (b *builder) workspaceInvitations(d *Document) (err error) {
	d.WorkspaceInvitations, err = collect(b, "workspace invitations", `
		SELECT "id", "workspaceId", "invitedUserId", "role", "invitedByUserId", "status", "createdAt", "decidedAt"
		  FROM public."WorkspaceInvitation"
		 WHERE "invitedUserId" = $1 OR "invitedByUserId" = $1
		 ORDER BY "createdAt", "id"`,
		func(r *sql.Rows) (WorkspaceInvitation, error) {
			var v WorkspaceInvitation
			var created time.Time
			var decided sql.NullTime
			err := r.Scan(&v.ID, &v.WorkspaceID, &v.InvitedUserID, &v.Role, &v.InvitedByUserID,
				&v.Status, &created, &decided)
			v.CreatedAt, v.DecidedAt = iso(created), isoNull(decided)
			return v, err
		}, b.user)
	return err
}

func (b *builder) workspaceJoinRequests(d *Document) (err error) {
	d.WorkspaceJoinRequests, err = collect(b, "workspace join requests", `
		SELECT "id", "workspaceId", "status", "message", "createdAt", "decidedByUserId", "decidedAt"
		  FROM public."WorkspaceJoinRequest"
		 WHERE "userId" = $1
		 ORDER BY "createdAt", "id"`,
		func(r *sql.Rows) (WorkspaceJoinRequest, error) {
			var v WorkspaceJoinRequest
			var msg, decidedBy sql.NullString
			var created time.Time
			var decidedAt sql.NullTime
			err := r.Scan(&v.ID, &v.WorkspaceID, &v.Status, &msg, &created, &decidedBy, &decidedAt)
			v.Message, v.CreatedAt, v.DecidedByUserID, v.DecidedAt = str(msg), iso(created), str(decidedBy), isoNull(decidedAt)
			return v, err
		}, b.user)
	return err
}

func (b *builder) inviteLinksCreated(d *Document) (err error) {
	d.InviteLinksCreated, err = collect(b, "invite links created", `
		SELECT "id", "workspaceId", "role", "maxUses", "useCount", "expiresAt", "revokedAt", "createdAt"
		  FROM public."WorkspaceInviteLink"
		 WHERE "createdByUserId" = $1
		 ORDER BY "createdAt", "id"`,
		func(r *sql.Rows) (InviteLinkCreated, error) {
			var v InviteLinkCreated
			var expires, created time.Time
			var revoked sql.NullTime
			err := r.Scan(&v.ID, &v.WorkspaceID, &v.Role, &v.MaxUses, &v.UseCount, &expires, &revoked, &created)
			v.ExpiresAt, v.RevokedAt, v.CreatedAt = iso(expires), isoNull(revoked), iso(created)
			return v, err
		}, b.user)
	return err
}

func (b *builder) inviteLinksRedeemed(d *Document) (err error) {
	d.InviteLinksRedeemed, err = collect(b, "invite links redeemed", `
		SELECT r."linkId", l."workspaceId", l."role", l."createdByUserId", r."redeemedAt"
		  FROM public."WorkspaceInviteLinkRedemption" r
		  JOIN public."WorkspaceInviteLink" l ON l."id" = r."linkId"
		 WHERE r."userId" = $1
		 ORDER BY r."redeemedAt", r."id"`,
		func(r *sql.Rows) (InviteLinkRedeemed, error) {
			var v InviteLinkRedeemed
			var redeemed time.Time
			err := r.Scan(&v.LinkID, &v.WorkspaceID, &v.Role, &v.CreatedByUserID, &redeemed)
			v.RedeemedAt = iso(redeemed)
			return v, err
		}, b.user)
	return err
}

func (b *builder) authKeys(d *Document) (err error) {
	d.AuthKeys, err = collect(b, "auth keys", `
		SELECT "id", "workspaceId", "role", "name", "maxUses", "uses", "createdAt", "expiresAt", "revokedAt"
		  FROM public."AuthKey" WHERE "createdByUserId" = $1 ORDER BY "createdAt", "id"`,
		func(r *sql.Rows) (AuthKey, error) {
			var v AuthKey
			var created, expires time.Time
			var revoked sql.NullTime
			err := r.Scan(&v.ID, &v.WorkspaceID, &v.Role, &v.Name, &v.MaxUses, &v.Uses, &created, &expires, &revoked)
			v.CreatedAt, v.ExpiresAt, v.RevokedAt = iso(created), iso(expires), isoNull(revoked)
			return v, err
		}, b.user)
	return err
}

func (b *builder) machines(d *Document) (err error) {
	d.Machines, err = collect(b, "machines", `
		SELECT "id", "publicKey", "name", "nameOverride", "workspaceId", "shared", "createdAt", "lastSeenAt"
		  FROM public."Machine" WHERE "ownerUserId" = $1 ORDER BY "createdAt", "id"`,
		func(r *sql.Rows) (Machine, error) {
			var v Machine
			var override, workspace sql.NullString
			var created, seen time.Time
			err := r.Scan(&v.ID, &v.PublicKey, &v.Name, &override, &workspace, &v.Shared, &created, &seen)
			v.NameOverride, v.WorkspaceID, v.CreatedAt, v.LastSeenAt = str(override), str(workspace), iso(created), iso(seen)
			return v, err
		}, b.user)
	return err
}

func (b *builder) machineRolePolicies(d *Document) (err error) {
	d.MachineRolePolicies, err = collect(b, "machine role policies", `
		SELECT "machineId", "workspaceRole", "permission", "createdAt", "updatedAt"
		  FROM public."MachineRolePolicy" WHERE "machineId" IN `+ownMachines+`
		 ORDER BY "machineId", "workspaceRole"`,
		func(r *sql.Rows) (MachineRolePolicy, error) {
			var v MachineRolePolicy
			var created, updated time.Time
			err := r.Scan(&v.MachineID, &v.WorkspaceRole, &v.Permission, &created, &updated)
			v.CreatedAt, v.UpdatedAt = iso(created), iso(updated)
			return v, err
		}, b.user)
	return err
}

func (b *builder) checkouts(d *Document) (err error) {
	d.Checkouts, err = collect(b, "checkouts", `
		SELECT "id", "projectId", "workspaceId", "machineId", "path", "daemonProjectId", "createdAt"
		  FROM public."ProjectCheckout" WHERE "machineId" IN `+ownMachines+` ORDER BY "createdAt", "id"`,
		func(r *sql.Rows) (Checkout, error) {
			var v Checkout
			var daemon sql.NullString
			var created time.Time
			err := r.Scan(&v.ID, &v.ProjectID, &v.WorkspaceID, &v.MachineID, &v.Path, &daemon, &created)
			v.DaemonProjectID, v.CreatedAt = str(daemon), iso(created)
			return v, err
		}, b.user)
	return err
}

func (b *builder) sessions(d *Document) (err error) {
	d.Sessions, err = collect(b, "sessions", `
		SELECT "id", "machineId", "status", "state", "projectId", "checkoutId", "encryptedMeta", "updatedAt"
		  FROM public."Session" WHERE "machineId" IN `+ownMachines+` ORDER BY "machineId", "id"`,
		func(r *sql.Rows) (Session, error) {
			var v Session
			var project, checkout sql.NullString
			var updated time.Time
			err := r.Scan(&v.ID, &v.MachineID, &v.Status, &v.State, &project, &checkout, &v.EncryptedMeta, &updated)
			v.ProjectID, v.CheckoutID, v.UpdatedAt = str(project), str(checkout), iso(updated)
			return v, err
		}, b.user)
	return err
}

func (b *builder) sharesReceived(d *Document) (err error) {
	d.SharesReceived, err = collect(b, "shares received", `
		SELECT "machineId", "role", "createdAt" FROM public."Share" WHERE "userId" = $1 ORDER BY "machineId"`,
		func(r *sql.Rows) (ShareReceived, error) {
			var v ShareReceived
			var created time.Time
			err := r.Scan(&v.MachineID, &v.Role, &created)
			v.CreatedAt = iso(created)
			return v, err
		}, b.user)
	return err
}

func (b *builder) sharesGranted(d *Document) (err error) {
	d.SharesGranted, err = collect(b, "shares granted", `
		SELECT "machineId", "userId", "role", "createdAt"
		  FROM public."Share" WHERE "machineId" IN `+ownMachines+` ORDER BY "machineId", "userId"`,
		func(r *sql.Rows) (ShareGranted, error) {
			var v ShareGranted
			var created time.Time
			err := r.Scan(&v.MachineID, &v.UserID, &v.Role, &created)
			v.CreatedAt = iso(created)
			return v, err
		}, b.user)
	return err
}

// keyGrants are the grants sealed to this account: the legacy per-user row (granteeDeviceId "") and
// the per-device rows for its own devices. A grant naming this user but another person's device
// cannot exist through the daemon; it is excluded anyway, so the filter does not rely on that.
func (b *builder) keyGrants(d *Document) (err error) {
	d.KeyGrants, err = collect(b, "key grants", `
		SELECT "machineId", "scope", "sessionId", "granteeDeviceId", "keyId", "boxedKey", "nonce", "senderPublicKey"
		  FROM public."KeyGrant"
		 WHERE "granteeUserId" = $1 AND ("granteeDeviceId" = '' OR "granteeDeviceId" IN `+ownDevices+`)
		 ORDER BY "machineId", "scope", "sessionId", "keyId", "granteeDeviceId"`,
		func(r *sql.Rows) (KeyGrant, error) {
			var v KeyGrant
			err := r.Scan(&v.MachineID, &v.Scope, &v.SessionID, &v.GranteeDeviceID, &v.KeyID, &v.BoxedKey,
				&v.Nonce, &v.SenderPublicKey)
			return v, err
		}, b.user)
	return err
}

func (b *builder) mentions(d *Document) (err error) {
	d.Mentions, err = collect(b, "mentions", `
		SELECT "machineId", "sessionId", "count", "lastFromUserId", "lastAt", "updatedAt"
		  FROM public."Mention" WHERE "userId" = $1 ORDER BY "machineId", "sessionId"`,
		func(r *sql.Rows) (Mention, error) {
			var v Mention
			var from sql.NullString
			var last sql.NullTime
			var updated time.Time
			err := r.Scan(&v.MachineID, &v.SessionID, &v.Count, &from, &last, &updated)
			v.LastFromUserID, v.LastAt, v.UpdatedAt = str(from), isoNull(last), iso(updated)
			return v, err
		}, b.user)
	return err
}

func (b *builder) archives(d *Document) (err error) {
	d.SessionArchives, err = collect(b, "session archives", `
		SELECT "id", "sessionId", "workspaceId", "machineId", "vendor", "status", "chunkCount", "totalBytes",
		       "parentSessionId", "currentKeyId", "createdAt", "updatedAt"
		  FROM public."SessionArchive" WHERE "ownerUserId" = $1 ORDER BY "createdAt", "id"`,
		func(r *sql.Rows) (SessionArchive, error) {
			var v SessionArchive
			var machine, parent sql.NullString
			var created, updated time.Time
			err := r.Scan(&v.ID, &v.SessionID, &v.WorkspaceID, &machine, &v.Vendor, &v.Status, &v.ChunkCount,
				&v.TotalBytes, &parent, &v.CurrentKeyID, &created, &updated)
			v.MachineID, v.ParentSessionID, v.CreatedAt, v.UpdatedAt = str(machine), str(parent), iso(created), iso(updated)
			return v, err
		}, b.user)
	return err
}

func (b *builder) archiveChunks(d *Document) (err error) {
	d.ArchiveChunks, err = collect(b, "archive chunks", `
		SELECT "archiveId", "index", "keyId", "objectKey", "nonce", "encoding", "sha256", "size",
		       "confirmed", "createdAt", "confirmedAt"
		  FROM public."ArchiveChunk" WHERE "archiveId" IN `+ownArchives+` ORDER BY "archiveId", "index"`,
		func(r *sql.Rows) (ArchiveChunk, error) {
			var v ArchiveChunk
			var created time.Time
			var confirmed sql.NullTime
			err := r.Scan(&v.ArchiveID, &v.Index, &v.KeyID, &v.ObjectKey, &v.Nonce, &v.Encoding,
				&v.SHA256, &v.Size, &v.Confirmed, &created, &confirmed)
			v.CreatedAt, v.ConfirmedAt = iso(created), isoNull(confirmed)
			return v, err
		}, b.user)
	return err
}

func (b *builder) archiveProjections(d *Document) (err error) {
	d.ArchiveProjections, err = collect(b, "archive projections", `
		SELECT "archiveId", "revision", "keyId", "objectKey", "nonce", "encoding", "sha256", "size",
		       "coversBytes", "confirmed", "createdAt", "confirmedAt"
		  FROM public."ArchiveProjection" WHERE "archiveId" IN `+ownArchives+` ORDER BY "archiveId", "revision"`,
		func(r *sql.Rows) (ArchiveProjection, error) {
			var v ArchiveProjection
			var created time.Time
			var confirmed sql.NullTime
			err := r.Scan(&v.ArchiveID, &v.Revision, &v.KeyID, &v.ObjectKey, &v.Nonce, &v.Encoding,
				&v.SHA256, &v.Size, &v.CoversBytes, &v.Confirmed, &created, &confirmed)
			v.CreatedAt, v.ConfirmedAt = iso(created), isoNull(confirmed)
			return v, err
		}, b.user)
	return err
}

func (b *builder) archiveKeyWraps(d *Document) (err error) {
	d.ArchiveKeyWraps, err = collect(b, "archive key wraps", `
		SELECT "archiveId", "keyId", "boxed", "nonce", "senderPublicKey", "createdAt"
		  FROM public."ArchiveKeyWrap" WHERE "recipient" = 'owner' AND "archiveId" IN `+ownArchives+`
		 ORDER BY "archiveId", "keyId"`,
		func(r *sql.Rows) (ArchiveKeyWrap, error) {
			var v ArchiveKeyWrap
			var created time.Time
			err := r.Scan(&v.ArchiveID, &v.KeyID, &v.Boxed, &v.Nonce, &v.SenderPublicKey, &created)
			v.CreatedAt = iso(created)
			return v, err
		}, b.user)
	return err
}

// archiveAuditEvents reads archive audit rows for archives this account owns and actions this
// account performed. Like auditEvents for deleted devices/machines, an archive that has already
// been deleted no longer appears in SessionArchive (the audit table does not record ownerUserId),
// so its events are listed only if this account caused them and without archive/session ids.
func (b *builder) archiveAuditEvents(d *Document) (err error) {
	d.ArchiveAuditEvents, err = collect(b, "archive audit events", `
		SELECT "id", "workspaceId", "archiveId", "sessionId", "actorUserId", "action",
		       "encoding", "chunkCount", "ttlSeconds", "createdAt",
		       COALESCE("archiveId" IN `+ownArchives+`, false) AS own
		  FROM public."ArchiveAuditEvent"
		 WHERE "actorUserId" = $1 OR "archiveId" IN `+ownArchives+`
		 ORDER BY "createdAt", "id"`,
		func(r *sql.Rows) (ArchiveAuditEvent, error) {
			var v ArchiveAuditEvent
			var archiveID sql.NullString
			var sessionID, actor string
			var created time.Time
			var own bool
			err := r.Scan(&v.ID, &v.WorkspaceID, &archiveID, &sessionID, &actor, &v.Action,
				&v.Encoding, &v.ChunkCount, &v.TTLSeconds, &created, &own)
			if own {
				v.ArchiveID = str(archiveID)
				v.SessionID = &sessionID
			}
			if actor == b.user {
				v.Actor = "you"
			} else {
				v.Actor = "another account"
			}
			v.CreatedAt = iso(created)
			return v, err
		}, b.user)
	return err
}

// auditEvents reads the lifecycle log: events whose subject is this account, one of its devices or
// one of its machines, and events this account caused. The subject id is withheld unless it is one
// of the account's own; the actor is reported as self, another account, or the system (an operator
// or a sweep) -- never as another person's id.
//
// A device or machine already deleted (a machine removed, say) is no longer in the id sets, so its
// events are listed only if this account caused them. That is the scope's honest limit: the log
// does not record whose a deleted subject was.
func (b *builder) auditEvents(d *Document) (err error) {
	d.AuditEvents, err = collect(b, "audit events", `
		SELECT seq, event_type, subject_kind, subject_id, reason, detail->>'actorUserId',
		       COALESCE(detail->>'fromScopeId', ''), COALESCE(detail->>'toScopeId', ''), recorded_at,
		       ((subject_kind = 'user' AND subject_id = $1)
		         OR (subject_kind = 'device' AND subject_id IN `+ownDevices+`)
		         OR (subject_kind = 'machine' AND subject_id IN `+ownMachines+`)) AS own
		  FROM `+b.schema+`.lifecycle_event
		 WHERE (subject_kind = 'user' AND subject_id = $1)
		    OR (subject_kind = 'device' AND subject_id IN `+ownDevices+`)
		    OR (subject_kind = 'machine' AND subject_id IN `+ownMachines+`)
		    OR detail->>'actorUserId' = $1
		 ORDER BY seq`,
		func(r *sql.Rows) (AuditEvent, error) {
			var v AuditEvent
			var subject string
			var actor sql.NullString
			var recorded time.Time
			var own bool
			err := r.Scan(&v.Seq, &v.Type, &v.SubjectKind, &subject, &v.Reason, &actor, &v.FromScopeID,
				&v.ToScopeID, &recorded, &own)
			if own {
				v.SubjectID = &subject
			} else {
				// An event this account caused to someone else: nothing that locates them either.
				v.FromScopeID, v.ToScopeID = "", ""
			}
			switch {
			case actor.String == b.user:
				v.Actor = "you"
			case actor.String == "":
				v.Actor = "system"
			default:
				v.Actor = "another account"
			}
			v.RecordedAt = iso(recorded)
			return v, err
		}, b.user)
	return err
}

// --- formatting ------------------------------------------------------------------------------

// iso formats a timestamp the way the rest of the API does: RFC 3339, UTC, milliseconds. A
// `timestamp without time zone` is scanned with a zero offset and the relay writes UTC, so the
// conversion is a relabelling (see server.isoTimestamp).
func iso(at time.Time) string { return at.UTC().Format("2006-01-02T15:04:05.000Z") }

func isoNull(at sql.NullTime) *string {
	if !at.Valid {
		return nil
	}
	s := iso(at.Time)
	return &s
}

func str(v sql.NullString) *string {
	if !v.Valid {
		return nil
	}
	s := v.String
	return &s
}
