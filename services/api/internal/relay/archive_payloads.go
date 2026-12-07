package relay

import (
	"encoding/json"
)

// The archive plane's request bodies, decoded the way zod decodes them.
//
// Every function here is a transcription of a schema in `packages/protocol/src/relay.ts`, and each
// returns `false` for exactly what `safeParse` rejects -- which the routes turn into the same 400
// `{"error":"bad request"}` the TypeScript relay sends. Two rules from jsonmembers.go apply
// throughout and are the reason these are not struct decodes:
//
//   - member names are matched **exactly**, where `encoding/json` matches case-insensitively;
//   - a member that is present and `null` is a **failure**, not an absence.
//
// The second is the one with teeth on this plane. `{"fenceEpoch":null}` must be a 400. Decoded into
// a `*int` it would be nil, indistinguishable from a request presenting no lease at all -- and a
// request presenting no lease is served *leniently* on four of these routes, so a superseded writer
// could have skipped the fence by sending a null.

// writerLeaseFields decodes `WriterLeaseFields`: both halves optional, so an older daemon and every
// user device present neither.
//
// `fenceEpoch` is `.int().positive().max(2147483647)` -- **positive**, so a presented epoch of 0 is
// a 400 rather than a lease. That is not pedantry: 0 is the unclaimed sentinel, and admitting it as
// a presentation would let a caller assert the state "nothing holds this lease".
//
// The two are independently optional in the schema and are therefore independently optional here.
// A request carrying only `fenceEpoch` presents a lease with no writer id, which `verifyPresentedLease`
// answers `not-holder` for whenever anything holds the mark -- the same answer the TypeScript relay
// gives it.
func writerLeaseFields(members map[string]json.RawMessage) (presentedLease, bool) {
	epoch, ok := optionalBoundedInt(members, "fenceEpoch", 1, 2147483647)
	if !ok {
		return presentedLease{}, false
	}
	writerID, ok := optionalBoundedString(members, "writerId", 1, 64)
	if !ok {
		return presentedLease{}, false
	}
	return presentedLease{FenceEpoch: epoch, WriterID: writerID}, true
}

// decodeCreateArchive decodes `ArchiveCreateRequest`.
func decodeCreateArchive(members map[string]json.RawMessage) (CreateArchiveInput, bool) {
	sessionID, ok := requiredString(members, "sessionId", 1)
	if !ok {
		return CreateArchiveInput{}, false
	}
	workspaceID, ok := requiredString(members, "workspaceId", 1)
	if !ok {
		return CreateArchiveInput{}, false
	}
	ownerUserID, ok := requiredString(members, "ownerUserId", 1)
	if !ok {
		return CreateArchiveInput{}, false
	}
	// `z.string().optional()` with no minimum, so `""` is a legitimate value and is carried rather
	// than folded into "absent". The two are different rows: an empty machine id would fail the
	// foreign key, where absent stores NULL.
	machineID, ok := optionalString(members, "machineId", 0)
	if !ok {
		return CreateArchiveInput{}, false
	}
	parentSessionID, ok := optionalString(members, "parentSessionId", 0)
	if !ok {
		return CreateArchiveInput{}, false
	}
	vendor, ok := archiveVendorMember(members, "vendor")
	if !ok {
		return CreateArchiveInput{}, false
	}
	return CreateArchiveInput{
		SessionID: sessionID, WorkspaceID: workspaceID, OwnerUserID: ownerUserID,
		MachineID: machineID, Vendor: vendor, ParentSessionID: parentSessionID,
	}, true
}

// decodeStatusPatch decodes `ArchiveStatusPatch`.
func decodeStatusPatch(members map[string]json.RawMessage) (SessionArchiveStatus, presentedLease, bool) {
	status, ok := stringMember(members["status"])
	if !ok {
		return "", presentedLease{}, false
	}
	switch SessionArchiveStatus(status) {
	case ArchiveActive, ArchiveComplete, ArchivePartial, ArchiveFailed:
	default:
		return "", presentedLease{}, false
	}
	lease, ok := writerLeaseFields(members)
	if !ok {
		return "", presentedLease{}, false
	}
	return SessionArchiveStatus(status), lease, true
}

// decodeRotateKey decodes `ArchiveRotateKeyRequest`.
//
// `reason` is read and discarded. The route has no use for it, and validating a member nothing
// consumes is the point: a body the TypeScript relay refuses must not be served here.
func decodeRotateKey(members map[string]json.RawMessage) (*string, presentedLease, bool) {
	if _, ok := optionalString(members, "reason", 0); !ok {
		return nil, presentedLease{}, false
	}
	operationID, ok := optionalBoundedString(members, "operationId", 1, 200)
	if !ok {
		return nil, presentedLease{}, false
	}
	lease, ok := writerLeaseFields(members)
	if !ok {
		return nil, presentedLease{}, false
	}
	return operationID, lease, true
}

// decodeFork decodes `ArchiveForkRequest`.
func decodeFork(members map[string]json.RawMessage) (targetMachineID, newSessionID string, cwd *string, ok bool) {
	targetMachineID, ok = requiredString(members, "targetMachineId", 1)
	if !ok {
		return "", "", nil, false
	}
	newSessionID, ok = requiredString(members, "newSessionId", 1)
	if !ok || !isPlainSessionID(newSessionID) {
		return "", "", nil, false
	}
	cwd, ok = optionalString(members, "cwd", 1)
	if !ok {
		return "", "", nil, false
	}
	return targetMachineID, newSessionID, cwd, true
}

// decodeChunkRegister decodes `ChunkRegisterRequest`.
func decodeChunkRegister(members map[string]json.RawMessage) (index int, expectedKeyID *int, lease presentedLease, ok bool) {
	raw, present := members["index"]
	if !present {
		return 0, nil, presentedLease{}, false
	}
	parsed, ok := nonNegativeIntValue(raw)
	if !ok {
		return 0, nil, presentedLease{}, false
	}
	expectedKeyID, ok = optionalNonNegativeInt(members, "expectedKeyId")
	if !ok {
		return 0, nil, presentedLease{}, false
	}
	lease, ok = writerLeaseFields(members)
	if !ok {
		return 0, nil, presentedLease{}, false
	}
	return parsed, expectedKeyID, lease, true
}

// decodedChunkConfirm is `ChunkConfirmRequest` / `ProjectionConfirmRequest`.
type decodedChunkConfirm struct {
	Nonce         string
	Size          int
	ExpectedKeyID *int
	Encoding      ArchiveChunkEncoding
	SHA256        string
	Lease         presentedLease
}

// isHexSHA256 reports whether s is a 64-character lowercase hex SHA-256 digest.
func isHexSHA256(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

// decodeChunkConfirm decodes `ChunkConfirmRequest` (and `ProjectionConfirmRequest`).
//
// `size` is `.int().positive()`: a zero-byte chunk is refused, because a confirmation is what
// advances `totalBytes`. `encoding` defaults to `sealed` when omitted by older daemons; `sealed`
// requires a non-empty `nonce`, while `raw` requires `nonce == ""` and a 64-char hex `sha256`.
func decodeChunkConfirm(members map[string]json.RawMessage) (decodedChunkConfirm, bool) {
	nonce, ok := requiredString(members, "nonce", 0)
	if !ok {
		return decodedChunkConfirm{}, false
	}
	raw, present := members["size"]
	if !present {
		return decodedChunkConfirm{}, false
	}
	size, ok := nonNegativeIntValue(raw)
	if !ok || size < 1 {
		return decodedChunkConfirm{}, false
	}
	expectedKeyID, ok := optionalNonNegativeInt(members, "expectedKeyId")
	if !ok {
		return decodedChunkConfirm{}, false
	}
	encodingStr, ok := optionalString(members, "encoding", 1)
	if !ok {
		return decodedChunkConfirm{}, false
	}
	encoding := EncodingSealed
	if encodingStr != nil {
		switch ArchiveChunkEncoding(*encodingStr) {
		case EncodingRaw, EncodingSealed:
			encoding = ArchiveChunkEncoding(*encodingStr)
		default:
			return decodedChunkConfirm{}, false
		}
	}
	shaStr, ok := optionalString(members, "sha256", 1)
	if !ok {
		return decodedChunkConfirm{}, false
	}
	sha := ""
	if shaStr != nil {
		if !isHexSHA256(*shaStr) {
			return decodedChunkConfirm{}, false
		}
		sha = *shaStr
	}
	// Enforce the encoding-specific invariants (#169 §4.5, §4.6):
	// - sealed chunks MUST carry a non-empty nonce.
	// - raw chunks MUST carry an empty nonce and a valid SHA-256 digest.
	if encoding == EncodingRaw {
		if nonce != "" || sha == "" {
			return decodedChunkConfirm{}, false
		}
	} else if nonce == "" {
		return decodedChunkConfirm{}, false
	}
	lease, ok := writerLeaseFields(members)
	if !ok {
		return decodedChunkConfirm{}, false
	}
	return decodedChunkConfirm{
		Nonce:         nonce,
		Size:          size,
		ExpectedKeyID: expectedKeyID,
		Encoding:      encoding,
		SHA256:        sha,
		Lease:         lease,
	}, true
}

// decodeProjectionRegister decodes `ProjectionRegisterRequest`.
//
// `revision` is `.int().positive().max(2147483647)` and required: zero is refused, because revision
// numbering starts at one and an absent `projectionRevision` means "none", not "revision 0".
//
// `coversBytes` is optional and additive. A daemon that does not send it registers a projection
// whose coverage is unknown, which the contents route reports as absent rather than as zero.
func decodeProjectionRegister(members map[string]json.RawMessage) (revision int, coversBytes *int, expectedKeyID *int, lease presentedLease, ok bool) {
	parsed, ok := optionalBoundedInt(members, "revision", 1, 2147483647)
	if !ok || parsed == nil {
		return 0, nil, nil, presentedLease{}, false
	}
	// A non-negative int with no upper bound in the schema, so it is read through the same helper
	// `expectedKeyId` uses and is *not* given a ceiling: a transcript larger than 2 GiB is a real
	// file, and refusing its coverage would refuse the projection.
	coversBytes, ok = optionalNonNegativeInt(members, "coversBytes")
	if !ok {
		return 0, nil, nil, presentedLease{}, false
	}
	expectedKeyID, ok = optionalNonNegativeInt(members, "expectedKeyId")
	if !ok {
		return 0, nil, nil, presentedLease{}, false
	}
	lease, ok = writerLeaseFields(members)
	if !ok {
		return 0, nil, nil, presentedLease{}, false
	}
	return *parsed, coversBytes, expectedKeyID, lease, true
}

// decodeKeyWrap decodes `ArchiveKeyWrapPostRequest`.
//
// `keyId` carries `.default(0)`, so an absent member is epoch 0 rather than a rejection. That
// default is what keeps a daemon predating per-epoch wraps writing to the row a reader looks for.
func decodeKeyWrap(members map[string]json.RawMessage) (UpsertKeyWrapInput, presentedLease, bool) {
	keyID, ok := optionalNonNegativeInt(members, "keyId")
	if !ok {
		return UpsertKeyWrapInput{}, presentedLease{}, false
	}
	epoch := 0
	if keyID != nil {
		epoch = *keyID
	}
	recipientRaw, ok := stringMember(members["recipient"])
	if !ok {
		return UpsertKeyWrapInput{}, presentedLease{}, false
	}
	recipient := ArchiveKeyWrapRecipient(recipientRaw)
	if recipient != WrapOwner && recipient != WrapOrg && recipient != WrapRelay {
		return UpsertKeyWrapInput{}, presentedLease{}, false
	}
	boxed, ok := requiredString(members, "boxed", 1)
	if !ok {
		return UpsertKeyWrapInput{}, presentedLease{}, false
	}
	nonce, ok := requiredString(members, "nonce", 1)
	if !ok {
		return UpsertKeyWrapInput{}, presentedLease{}, false
	}
	senderPublicKey, ok := requiredString(members, "senderPublicKey", 1)
	if !ok {
		return UpsertKeyWrapInput{}, presentedLease{}, false
	}
	lease, ok := writerLeaseFields(members)
	if !ok {
		return UpsertKeyWrapInput{}, presentedLease{}, false
	}
	return UpsertKeyWrapInput{
		KeyID: epoch, Recipient: recipient, Boxed: boxed, Nonce: nonce, SenderPublicKey: senderPublicKey,
	}, lease, true
}

// archiveVendorMember reads a required `ArchiveVendorSchema` member.
func archiveVendorMember(members map[string]json.RawMessage, name string) (ArchiveVendor, bool) {
	value, ok := stringMember(members[name])
	if !ok {
		return "", false
	}
	vendor := ArchiveVendor(value)
	if vendor != VendorClaude && vendor != VendorCodex && vendor != VendorGemini {
		return "", false
	}
	return vendor, true
}

// ---- the numeric and bounded-string members jsonmembers.go did not already have ----

// nonNegativeIntValue reads one `z.number().int().nonnegative()` value.
//
// Split out of optionalNonNegativeInt so a *required* integer member does not have to be spelled as
// "optional, then check it was there" at four call sites -- and so the quoted-number rule below
// lives in one place.
//
// # `"0"` is not `0`, and encoding/json disagrees
//
// Unmarshalling a JSON **string** into a `json.Number` succeeds whenever the string happens to
// contain a valid number: `{"index":"0"}` fills it with `0`. zod's `z.number()` refuses a string
// outright, so without the check below this reads a payload the TypeScript relay drops -- the same
// class of divergence jsonmembers.go was written for, found the same way (by measuring rather than
// by reading).
func nonNegativeIntValue(raw json.RawMessage) (int, bool) {
	if len(raw) > 0 && raw[0] == '"' {
		return 0, false
	}
	var number *json.Number
	if err := json.Unmarshal(raw, &number); err != nil || number == nil {
		return 0, false
	}
	value, err := number.Int64()
	// `Int64` parses the *literal*, so `1.5`, `1.0` and `1e2` are all refused. `1.5` is a
	// divergence-free rejection; the other two are a **deliberate stricter reading** and are worth
	// naming, because zod sees them after `JSON.parse` -- by which point `1e2` is the number 100 and
	// `.int()` accepts it. This package already made that choice once (jsonmembers.go's
	// optionalNonNegativeInt, and internal/auth's jsonInteger) and this is the same rule rather than
	// a second one: a chunk index written in exponent notation is not a shape any client here
	// produces, and the failure direction is a 400 rather than a silently different index.
	if err != nil || value < 0 || value > maxSafeInt {
		return 0, false
	}
	return int(value), true
}

// optionalBoundedInt reads a `z.number().int().min(lo).max(hi).optional()` member. Absent is
// (nil, true); present and outside the range, or not an integer, is (nil, false).
func optionalBoundedInt(members map[string]json.RawMessage, name string, lo, hi int) (*int, bool) {
	raw, present := members[name]
	if !present {
		return nil, true
	}
	value, ok := nonNegativeIntValue(raw)
	if !ok || value < lo || value > hi {
		return nil, false
	}
	return &value, true
}

// optionalBoundedString reads a `z.string().min(lo).max(hi).optional()` member.
//
// The maximum counts UTF-16 code units, because that is what zod's `.max()` counts: an emoji is two
// there and four bytes here, so a `len()` bound would refuse a writer id the other relay accepts.
func optionalBoundedString(members map[string]json.RawMessage, name string, lo, hi int) (*string, bool) {
	value, ok := optionalString(members, name, lo)
	if !ok {
		return nil, false
	}
	if value != nil && utf16Length(*value) > hi {
		return nil, false
	}
	return value, true
}

// isPlainSessionID reports whether a caller-chosen session id is safe to become a file name
// (issue #875). A fork's new id names the transcript the daemon writes before it resumes the CLI,
// so a separator or a `..` in it is a path outside the vendor's session directory. Letters, digits,
// `-` and `_`, starting with a letter or digit, at most 128 bytes -- which a UUID and every id the
// client mints satisfy. The daemon applies the same rule on its side.
func isPlainSessionID(id string) bool {
	if len(id) == 0 || len(id) > 128 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9':
		case (c == '-' || c == '_') && i > 0:
		default:
			return false
		}
	}
	return true
}
