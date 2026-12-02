package relay

import (
	"context"
	"encoding/json"
	"math"
	"time"
)

// The uplink half of `packages/protocol/src/relay.ts`: what a machine says, and what the relay
// says back about it.
//
// Same rules as payloads.go -- exact member names through jsonmembers.go, pointers where zod
// distinguishes absent from empty, and a re-marshal from a struct so unknown members are stripped
// exactly as zod strips them. The uplink is the one seam where a *stripped* member would be
// invisible until a client somewhere failed to render a machine, so the strip is reproduced rather
// than approximated.

// Vendor is `z.enum(["claude","codex","gemini"])`.
//
// `gemini` is driven over the Agent Client Protocol rather than by a native driver (ACP alignment
// design D11). The relay does not care which -- it copies the value and matches capabilities on
// it -- but the member has to be *known* here, or a machine that advertises a gemini capability is
// rejected at the uplink and disappears from every client's machine list.
type Vendor string

// PathStyle is `z.enum(["windows","posix"])` -- how a machine spells its paths.
//
// The relay copies it and never interprets it. It exists because a client may be on a different
// machine than the daemon, so reading the *reader's* platform is the bug rather than the answer
// (issue #33): a Linux client attached to a Windows machine decided `C:/work` was not absolute and
// refused to open any file under it.
type PathStyle string

// SessionMode is `z.enum(["sdk","pty","acp"])`.
type SessionMode string

// SessionState is `z.enum(["dead","alive","occupied"])`, defaulted to `dead`.
//
// The default is the design's requirement that a machine which does not report a state is **not
// assumed alive**, and it is why the zero value here is never written: an absent `state` decodes to
// SessionStateDead explicitly.
const (
	SessionStateDead     = "dead"
	SessionStateAlive    = "alive"
	SessionStateOccupied = "occupied"
)

// The three `RegistrySessionStatus` values.
const (
	SessionStatusRunning = "running"
	SessionStatusEnded   = "ended"
	SessionStatusError   = "error"
)

// RegistrySession is the relay's index row for one session: routing and liveness in the clear,
// everything else in an opaque blob it never decrypts.
type RegistrySession struct {
	SessionID     string `json:"sessionId"`
	MachineID     string `json:"machineId"`
	State         string `json:"state"`
	Status        string `json:"status"`
	EncryptedMeta string `json:"encryptedMeta"`
	// UpdatedAt is carried as the **string the daemon sent**, not as a time.Time re-formatted on
	// the way out.
	//
	// The schema is `z.string().datetime({offset:true})`, which admits `+02:00` as readily as `Z`
	// and admits any number of fractional digits. Parsing to a time.Time and formatting it back
	// would normalise all of that, so a client comparing the `updatedAt` it sent with the one the
	// registry echoes would see a different string from the same instant. Parsed once for the
	// database (see parsedUpdatedAt), never for the wire.
	UpdatedAt string `json:"updatedAt"`
}

// parsedUpdatedAt is the instant UpdatedAt names. Only DecodeRegistrySession builds a
// RegistrySession, and it refuses anything that does not parse, so this cannot fail here.
func (s RegistrySession) parsedUpdatedAt() time.Time {
	parsed, err := time.Parse(time.RFC3339, s.UpdatedAt)
	if err != nil {
		return time.Time{}
	}
	return parsed
}

// DecodeRegistrySession reads one `RegistrySession`.
//
// The zod schema runs a `preprocess` first, and it is ported rather than dropped: a daemon older
// than the liveness model reports only `class`, and mapping it is the difference between showing
// that machine's sessions and showing none of them.
func DecodeRegistrySession(raw json.RawMessage) (RegistrySession, error) {
	members, err := objectMembers(raw)
	if err != nil {
		return RegistrySession{}, err
	}

	sessionID, ok := requiredString(members, "sessionId", 1)
	if !ok {
		return RegistrySession{}, ErrMalformedPayload
	}
	machineID, ok := requiredString(members, "machineId", 1)
	if !ok {
		return RegistrySession{}, ErrMalformedPayload
	}
	status, ok := requiredString(members, "status", 1)
	if !ok || !isSessionStatus(status) {
		return RegistrySession{}, ErrMalformedPayload
	}
	encryptedMeta, ok := requiredString(members, "encryptedMeta", 0)
	if !ok {
		return RegistrySession{}, ErrMalformedPayload
	}
	updatedAt, ok := requiredString(members, "updatedAt", 1)
	if !ok {
		return RegistrySession{}, ErrMalformedPayload
	}
	if _, err := time.Parse(time.RFC3339, updatedAt); err != nil {
		// `z.string().datetime({offset:true})`. Refused rather than defaulted: `updatedAt` is what
		// orders a machine's sessions, and a row with an unparseable one would sort arbitrarily.
		return RegistrySession{}, ErrMalformedPayload
	}

	state, err := decodeSessionState(members)
	if err != nil {
		return RegistrySession{}, err
	}

	return RegistrySession{
		SessionID: sessionID, MachineID: machineID, State: state, Status: status,
		EncryptedMeta: encryptedMeta, UpdatedAt: updatedAt,
	}, nil
}

// decodeSessionState applies the schema's `preprocess` and then its `.default("dead")`.
//
// Order matters and it is the schema's: `state` present wins outright; otherwise a legacy `class`
// is mapped through stateFromLegacyClass; otherwise the default. A daemon that sends both is
// treated as one that sends `state`, which is what the preprocess's `row.state !== undefined`
// guard does.
func decodeSessionState(members map[string]json.RawMessage) (string, error) {
	if raw, present := members["state"]; present {
		state, ok := stringMember(raw)
		if !ok || !isSessionState(state) {
			return "", ErrMalformedPayload
		}
		return state, nil
	}
	legacy, present := members["class"]
	if !present {
		return SessionStateDead, nil
	}
	class, ok := stringMember(legacy)
	if !ok {
		// The preprocess reads `row.class` untyped and passes anything that is not one of the two
		// known strings as `undefined`, so a non-string is not a refusal there either.
		class = ""
	}
	status, _ := requiredString(members, "status", 1)
	return stateFromLegacyClass(class, status), nil
}

// stateFromLegacyClass is `events.ts`'s function of the same name: what a daemon that reports only
// who *started* a session must be assumed to be running.
func stateFromLegacyClass(sessionClass, status string) string {
	running := status == SessionStatusRunning
	if sessionClass == "human-started" {
		if running {
			return SessionStateOccupied
		}
		return SessionStateDead
	}
	if running {
		return SessionStateAlive
	}
	return SessionStateDead
}

func isSessionState(value string) bool {
	return value == SessionStateDead || value == SessionStateAlive || value == SessionStateOccupied
}

func isSessionStatus(value string) bool {
	return value == SessionStatusRunning || value == SessionStatusEnded || value == SessionStatusError
}

func isVendor(value string) bool {
	return value == "claude" || value == "codex" || value == "gemini"
}

func isPathStyle(value string) bool { return value == "windows" || value == "posix" }

func isSessionMode(value string) bool {
	return value == "sdk" || value == "pty" || value == "acp"
}

// MachineCapability is one `(vendor, mode)` pair a machine can actually execute.
type MachineCapability struct {
	Vendor Vendor      `json:"vendor"`
	Mode   SessionMode `json:"mode"`
}

// UplinkKind is the discriminant of `UplinkMessage`.
type UplinkKind string

const (
	UplinkHelloKind          UplinkKind = "uplink.hello"
	UplinkSessionUpsertKind  UplinkKind = "uplink.session.upsert"
	UplinkSessionRemovedKind UplinkKind = "uplink.session.removed"
	UplinkPresenceKind       UplinkKind = "uplink.presence"
	UplinkKeyGrantKind       UplinkKind = "uplink.key.grant"
	UplinkMentionStateKind   UplinkKind = "uplink.mention.state"
	UplinkMachineNameKind    UplinkKind = "uplink.machine.name"
)

// UplinkMessage is the decoded union. One struct with the discriminant checked, like RoomRequest:
// the arms differ only in which members they carry, and every unserved arm has to produce one
// answer that is not "silently accepted".
type UplinkMessage struct {
	Kind UplinkKind

	// Hello.
	Sessions     []RegistrySession
	Capabilities []Vendor
	// Adapters is nil when the hello did not carry the member, and non-nil-but-empty when it
	// carried `[]`. The distinction is the whole reason `MachineAdvertisement.adapters` is
	// optional: absent means "this daemon predates mode advertisement, fall back to what you
	// assumed", and empty means "this daemon advertises modes and has none".
	Adapters []MachineCapability
	// Models is nil when the hello did not carry the member, and non-nil-but-empty when it carried
	// `[]`. The same distinction `Adapters` documents, and it matters more here: a machine's model
	// lists are harvested from sessions rather than probed, so a freshly started daemon genuinely
	// has nothing to say and every client must read that as "unknown" rather than as "no model can
	// be run here".
	Models []MachineModel
	// PathStyle is nil when the hello did not carry the member **or** carried a value this build
	// does not recognise; both mean "did not say" to every reader downstream. See the decode.
	PathStyle *PathStyle
	// FenceEpoch and WriterID are the F1 lease, both optional and both required *together* --
	// `live-core.ts` claims only when neither is undefined.
	FenceEpoch *int
	WriterID   *string

	// SessionUpsert.
	Session RegistrySession
	// SessionRemoved.
	SessionID string
	// Presence.
	Viewers []PresenceViewer
	// KeyGrant.
	Grant KeyGrant
	// MentionState. Pending is complete for the session -- anybody absent is owed nothing -- which
	// is what makes the relay's write a replace rather than a merge. A **non-nil empty** map is
	// therefore meaningful and must not be conflated with absent: it is how a session says every
	// badge is cleared, and dropping it would leave counts standing for ever.
	Pending map[string]int
	// MentionFrom is who sent the message that caused the change; "" when not stated.
	MentionFrom string
	// DefaultName is the name the daemon advertises for itself, carried by Hello and by
	// MachineName. **nil is not "no name"** -- it is "this daemon is not steering its name", which
	// is what an unconfigured daemon and every daemon older than the field both say, and the relay
	// answers by leaving the stored default alone.
	//
	// On a MachineName frame a non-nil pointer to `""` is impossible (the schema is
	// `.min(1).nullable()`), so the pointer alone carries the whole distinction.
	DefaultName *string
}

// KeyGrant is `packages/protocol/src/relay.ts`'s `KeyGrant`: one symmetric scope key, boxed from a
// machine to a grantee user.
//
// The relay never opens it. `boxedKey`, `nonce` and `senderPublicKey` are opaque strings it stores
// and hands on, which is the whole of what a zero-knowledge relay may do with key material.
type KeyGrant struct {
	// Scope is `machine` or `session`, the same two-value `FrameScope` a frame carries.
	Scope     string `json:"scope"`
	MachineID string `json:"machineId"`
	// SessionID is present iff scope is `session`. A pointer because the schema makes it optional
	// and the column defaults to `""`: absent and `""` are the same row, and must stay the same
	// row, or a rotation would write a second grant nothing looks for.
	SessionID     *string `json:"sessionId,omitempty"`
	GranteeUserID string  `json:"granteeUserId"`
	// GranteeDeviceID names *which of the grantee's devices* this box was sealed for, and it is
	// part of the row's identity exactly as KeyID is: `KeyGrant`'s primary key carries
	// `granteeDeviceId`, so a machine sealing one box per live device writes one row per device.
	//
	// This is the storage half of issue #180. A user signed in on two machines holds two device
	// keypairs; the relay now serves both (see MachineShareInfo.Devices), and without this member
	// the two boxes a machine seals from them would collide on one row -- the second silently
	// replacing the first, so exactly one of the two devices could still read anything. Which is
	// the bug, moved rather than fixed.
	//
	// Optional on the wire, and `""` is a *real value* rather than a missing one: it is the row a
	// daemon that predates per-device grants writes, and the row every grant written before this
	// change occupies. Absent and `""` are the same row, like `sessionId` and `keyId`.
	GranteeDeviceID string `json:"granteeDeviceId,omitempty"`
	BoxedKey        string `json:"boxedKey"`
	Nonce           string `json:"nonce"`
	SenderPubKey    string `json:"senderPublicKey"`
	// KeyID is the archive key epoch, and it is **part of the row's identity**, not an attribute of
	// it: `KeyGrant`'s composite primary key includes it, so a rotation *adds* a grant beside the
	// old one. Collapsing that -- keying the upsert without it, or defaulting a rotation onto epoch
	// 0 -- silently revokes the grantee's ability to read every chunk written before the rotation,
	// with nothing anywhere to say so.
	//
	// Optional on the wire, because a daemon older than per-epoch grants omits it, and such a grant
	// is epoch 0. Absent and `0` are therefore the same row, like `sessionId`.
	KeyID *int `json:"keyId,omitempty"`
}

// Session is the `sessionId` this grant names, as the column stores it: `""` for a machine-scoped
// grant. One spelling, so the write and the primary key cannot disagree.
func (g KeyGrant) Session() string {
	if g.SessionID == nil {
		return ""
	}
	return *g.SessionID
}

// Epoch is the archive key epoch this grant belongs to, defaulted to 0 for a daemon that predates
// them.
func (g KeyGrant) Epoch() int {
	if g.KeyID == nil {
		return 0
	}
	return *g.KeyID
}

// DecodeKeyGrant reads `KeyGrant`.
//
// Same rules as every other payload here: exact member names, the schema's minimum lengths, and a
// refusal rather than a default for anything malformed. A grant is the one message on this seam
// whose failure is silent on every client -- a grantee that never receives it simply cannot read an
// archive -- so nothing here is repaired on the way through.
func DecodeKeyGrant(raw json.RawMessage) (KeyGrant, error) {
	members, err := objectMembers(raw)
	if err != nil {
		return KeyGrant{}, err
	}
	scope, ok := requiredString(members, "scope", 1)
	if !ok || (scope != "machine" && scope != "session") {
		return KeyGrant{}, ErrMalformedPayload
	}
	machineID, ok := requiredString(members, "machineId", 1)
	if !ok {
		return KeyGrant{}, ErrMalformedPayload
	}
	granteeUserID, ok := requiredString(members, "granteeUserId", 1)
	if !ok {
		return KeyGrant{}, ErrMalformedPayload
	}
	boxedKey, ok := requiredString(members, "boxedKey", 1)
	if !ok {
		return KeyGrant{}, ErrMalformedPayload
	}
	nonce, ok := requiredString(members, "nonce", 1)
	if !ok {
		return KeyGrant{}, ErrMalformedPayload
	}
	senderPublicKey, ok := requiredString(members, "senderPublicKey", 1)
	if !ok {
		return KeyGrant{}, ErrMalformedPayload
	}
	sessionID, ok := optionalString(members, "sessionId", 1)
	if !ok {
		return KeyGrant{}, ErrMalformedPayload
	}
	// Absent collapses to `""` here rather than travelling as a pointer, unlike `sessionId`. The
	// difference is that `sessionId` round-trips out again through `Session()` and an absent one
	// must serialise back to absent; a device id is only ever a primary-key component, and the
	// column's default *is* `""`, so there is nothing for the distinction to carry.
	granteeDeviceID, ok := optionalString(members, "granteeDeviceId", 1)
	if !ok {
		return KeyGrant{}, ErrMalformedPayload
	}
	// `z.number().int().nonnegative().optional()`, bounded here so a corrupt epoch is refused at
	// the edge rather than failing an INSERT against an `integer` column.
	keyID, ok := optionalNonNegativeInt(members, "keyId")
	if !ok || (keyID != nil && *keyID > 2147483647) {
		return KeyGrant{}, ErrMalformedPayload
	}
	// Neither half of "sessionId is present iff scope=session" is enforced, and that is the schema's
	// choice rather than an omission here: `KeyGrant` carries no `.refine`, unlike `RelayFrame`,
	// which has one for exactly this. So a session-scoped grant with no session id lands on the `""`
	// row and a machine-scoped grant carrying one lands on that session's row -- in both cases
	// precisely where `store-prisma.ts`'s `sessionId ?? ""` puts it. Adding the refinement here
	// would refuse grants the TypeScript relay stores, which is a divergence in the direction of
	// losing a grantee's key over a field the reader (`listKeyGrants`, keyed on machine and grantee)
	// does not consult. Raised by an independent review and left as parity; the place to fix it, if
	// it is worth fixing, is the shared schema.
	//
	// Note the two cannot collide with each other: `scope` is itself part of the primary key, so a
	// machine-scoped and a session-scoped grant for one (machine, grantee, epoch) are two rows.
	return KeyGrant{
		Scope: scope, MachineID: machineID, SessionID: sessionID, GranteeUserID: granteeUserID,
		GranteeDeviceID: derefString(granteeDeviceID),
		BoxedKey:        boxedKey, Nonce: nonce, SenderPubKey: senderPublicKey, KeyID: keyID,
	}, nil
}

// keyGrantEvent is the `key.grant` event, as `live-core.ts` emits it to the grantee.
type keyGrantEvent struct {
	Type  string   `json:"type"`
	Grant KeyGrant `json:"grant"`
}

// DecodeUplinkMessage parses one `uplink` payload.
//
// An unknown `type` is ErrMalformedPayload, which the caller drops with a log line. That is the
// same answer zod's discriminated union gives, and it is deliberately *not* silence: a machine
// speaking an uplink message this relay does not serve is a thing an operator has to be able to
// find out about, since the symptom on the client is an empty registry.
func DecodeUplinkMessage(data json.RawMessage) (UplinkMessage, error) {
	members, err := objectMembers(data)
	if err != nil {
		return UplinkMessage{}, err
	}
	kind, ok := requiredString(members, "type", 1)
	if !ok {
		return UplinkMessage{}, ErrMalformedPayload
	}

	switch UplinkKind(kind) {
	case UplinkHelloKind:
		return decodeUplinkHello(members)
	case UplinkSessionUpsertKind:
		session, err := DecodeRegistrySession(members["session"])
		if err != nil {
			return UplinkMessage{}, err
		}
		return UplinkMessage{Kind: UplinkSessionUpsertKind, Session: session}, nil
	case UplinkSessionRemovedKind:
		sessionID, ok := requiredString(members, "sessionId", 1)
		if !ok {
			return UplinkMessage{}, ErrMalformedPayload
		}
		return UplinkMessage{Kind: UplinkSessionRemovedKind, SessionID: sessionID}, nil
	case UplinkPresenceKind:
		sessionID, ok := requiredString(members, "sessionId", 1)
		if !ok {
			return UplinkMessage{}, ErrMalformedPayload
		}
		viewers, err := decodeViewers(members["viewers"])
		if err != nil {
			return UplinkMessage{}, err
		}
		return UplinkMessage{Kind: UplinkPresenceKind, SessionID: sessionID, Viewers: viewers}, nil
	case UplinkKeyGrantKind:
		grant, err := DecodeKeyGrant(members["grant"])
		if err != nil {
			return UplinkMessage{}, err
		}
		return UplinkMessage{Kind: UplinkKeyGrantKind, Grant: grant}, nil
	case UplinkMentionStateKind:
		sessionID, ok := requiredString(members, "sessionId", 1)
		if !ok {
			return UplinkMessage{}, ErrMalformedPayload
		}
		pending, err := decodeMentionPending(members["pending"])
		if err != nil {
			return UplinkMessage{}, err
		}
		// Strict, like every other optional member in this decoder: absent is fine, present-and-wrong
		// fails the payload. Being lenient here would be a second contract for one helper -- see
		// `optionalString`, whose whole docstring is about not reading a malformed member as absent.
		from, ok := optionalString(members, "from", 1)
		if !ok {
			return UplinkMessage{}, ErrMalformedPayload
		}
		message := UplinkMessage{
			Kind: UplinkMentionStateKind, SessionID: sessionID, Pending: pending,
		}
		if from != nil {
			message.MentionFrom = *from
		}
		return message, nil
	case UplinkMachineNameKind:
		// `z.string().min(1).nullable()`: required, and `null` is a real value meaning "stop
		// steering". Absent is not the same thing and is refused -- a frame whose whole content is
		// one member must carry it.
		raw, present := members["name"]
		if !present {
			return UplinkMessage{}, ErrMalformedPayload
		}
		if string(raw) == "null" {
			return UplinkMessage{Kind: UplinkMachineNameKind}, nil
		}
		var name string
		if err := json.Unmarshal(raw, &name); err != nil || name == "" {
			return UplinkMessage{}, ErrMalformedPayload
		}
		return UplinkMessage{Kind: UplinkMachineNameKind, DefaultName: &name}, nil
	default:
		return UplinkMessage{}, ErrMalformedPayload
	}
}

// decodeMentionPending reads `z.record(z.number().int().positive())`.
//
// **Absent and `{}` are different, and both are legal.** An absent member is a message that says
// nothing about mentions; an empty object says every badge in this session is cleared, which is the
// one payload that must never be treated as "nothing to do" -- it is how a count reaches zero. So
// absent yields a nil map and `{}` yields a non-nil empty one, and the dispatch below distinguishes
// them.
//
// A non-positive or fractional count is refused rather than clamped. The writer drops zeroes anyway,
// so a zero arriving here means the sender and this decoder disagree about the contract, and
// silently repairing that would hide the disagreement until it mattered.
func decodeMentionPending(raw json.RawMessage) (map[string]int, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, nil
	}
	var members map[string]json.Number
	if err := json.Unmarshal(raw, &members); err != nil {
		return nil, ErrMalformedPayload
	}
	pending := make(map[string]int, len(members))
	for userID, value := range members {
		if userID == "" {
			return nil, ErrMalformedPayload
		}
		count, err := value.Int64()
		if err != nil || count <= 0 || count > math.MaxInt32 {
			return nil, ErrMalformedPayload
		}
		pending[userID] = int(count)
	}
	return pending, nil
}

func decodeUplinkHello(members map[string]json.RawMessage) (UplinkMessage, error) {
	message := UplinkMessage{Kind: UplinkHelloKind}

	// `z.array(RegistrySession)`: required, and one bad row fails the whole hello rather than
	// being skipped. A partially applied hello is worse than a refused one -- it looks like a
	// machine with fewer sessions than it has.
	var rawSessions []json.RawMessage
	if err := json.Unmarshal(members["sessions"], &rawSessions); err != nil {
		return UplinkMessage{}, ErrMalformedPayload
	}
	message.Sessions = make([]RegistrySession, 0, len(rawSessions))
	for _, raw := range rawSessions {
		session, err := DecodeRegistrySession(raw)
		if err != nil {
			return UplinkMessage{}, err
		}
		message.Sessions = append(message.Sessions, session)
	}

	// `.default([])`: an absent member is an empty list, a present one must be an array of
	// vendors.
	message.Capabilities = []Vendor{}
	if raw, present := members["capabilities"]; present {
		var vendors []string
		if err := json.Unmarshal(raw, &vendors); err != nil {
			return UplinkMessage{}, ErrMalformedPayload
		}
		for _, vendor := range vendors {
			if !isVendor(vendor) {
				return UplinkMessage{}, ErrMalformedPayload
			}
			message.Capabilities = append(message.Capabilities, Vendor(vendor))
		}
	}

	// `.optional()` with **no** default. nil stays nil.
	if raw, present := members["adapters"]; present {
		var pairs []json.RawMessage
		if err := json.Unmarshal(raw, &pairs); err != nil {
			return UplinkMessage{}, ErrMalformedPayload
		}
		message.Adapters = make([]MachineCapability, 0, len(pairs))
		for _, pair := range pairs {
			fields, err := objectMembers(pair)
			if err != nil {
				return UplinkMessage{}, err
			}
			vendor, ok := requiredString(fields, "vendor", 1)
			if !ok || !isVendor(vendor) {
				return UplinkMessage{}, ErrMalformedPayload
			}
			mode, ok := requiredString(fields, "mode", 1)
			if !ok || !isSessionMode(mode) {
				return UplinkMessage{}, ErrMalformedPayload
			}
			message.Adapters = append(message.Adapters, MachineCapability{Vendor: Vendor(vendor), Mode: SessionMode(mode)})
		}
	}

	// `.optional()` with **no** default, exactly as `adapters` above. nil stays nil.
	//
	// Every member is validated and a bad one fails the whole hello, which is the same choice the
	// vendor list makes and for the same reason: this is a closed contract both ends ship together,
	// not a hint a newer peer may extend. A malformed model would otherwise be copied onto a
	// MachineInfo and handed to every client as a spawnable option.
	if raw, present := members["models"]; present {
		var entries []json.RawMessage
		if err := json.Unmarshal(raw, &entries); err != nil {
			return UplinkMessage{}, ErrMalformedPayload
		}
		message.Models = make([]MachineModel, 0, len(entries))
		for _, entry := range entries {
			fields, err := objectMembers(entry)
			if err != nil {
				return UplinkMessage{}, err
			}
			vendor, ok := requiredString(fields, "vendor", 1)
			if !ok || !isVendor(vendor) {
				return UplinkMessage{}, ErrMalformedPayload
			}
			id, ok := requiredString(fields, "id", 1)
			if !ok {
				return UplinkMessage{}, ErrMalformedPayload
			}
			label, ok := requiredString(fields, "label", 1)
			if !ok {
				return UplinkMessage{}, ErrMalformedPayload
			}
			source, ok := requiredString(fields, "source", 1)
			if !ok || !isModelSource(source) {
				return UplinkMessage{}, ErrMalformedPayload
			}
			model := MachineModel{Vendor: Vendor(vendor), ID: id, Label: label, Source: ModelSource(source)}
			// Optional, and absent stays absent: an empty string would render as a blank line
			// under the model's name rather than as no description at all.
			if raw, present := fields["description"]; present {
				var description string
				if err := json.Unmarshal(raw, &description); err != nil {
					return UplinkMessage{}, ErrMalformedPayload
				}
				if description != "" {
					model.Description = &description
				}
			}
			// Optional and open (`ModelOrigin.optional()`), so any string is kept as sent -- a
			// newer daemon's origin must reach clients that understand it -- and anything that is
			// not a non-empty string is dropped rather than failing the hello: it is a hint about
			// one row, and a client reads its absence as "the daemon did not say".
			if raw, present := fields["origin"]; present {
				var origin string
				if err := json.Unmarshal(raw, &origin); err == nil && origin != "" {
					model.Origin = &origin
				}
			}
			message.Models = append(message.Models, model)
		}
	}

	// `PathStyle.optional().catch(undefined)`, and the `.catch` is the load-bearing half.
	//
	// An enum is a closed set on the wire, so a style added later -- by a newer daemon talking to
	// an older relay -- would otherwise fail the *whole* hello and take a machine's entire row
	// with it. Degrading an unrecognised value to "did not say" keeps the additive rule true in
	// the direction that is easy to forget (decisions §8), and it is why an unknown string here
	// is **not** ErrMalformedPayload while an unknown vendor above is: the vendor list is a
	// closed contract both ends ship together, this is a hint a newer peer may extend.
	//
	// `.catch()` swallows **every** failure, not only an unknown enum member, and that is measured
	// rather than assumed: `PathStyleField.parse` answers `undefined` for `123`, `null`, `{}`,
	// `[]` and `true` alike, and `UplinkHello.safeParse` still succeeds with any of them in place.
	// So a non-string is dropped here too. Refusing it would make this relay stricter than the
	// TypeScript one it replaces, on a field whose entire purpose is to be safe to not understand
	// -- and a client would see a machine's whole row vanish over a member no reader needs.
	if raw, present := members["pathStyle"]; present {
		var style string
		if err := json.Unmarshal(raw, &style); err == nil && isPathStyle(style) {
			parsed := PathStyle(style)
			message.PathStyle = &parsed
		}
	}

	// `WriterLeaseFields`: `fenceEpoch` is a positive int32, `writerId` is 1..64 characters.
	// Bounded at the edge so a corrupt counter file is refused here rather than failing an INSERT
	// against an `integer` column.
	epoch, ok := optionalNonNegativeInt(members, "fenceEpoch")
	if !ok || (epoch != nil && (*epoch < 1 || *epoch > 2147483647)) {
		return UplinkMessage{}, ErrMalformedPayload
	}
	writerID, ok := optionalString(members, "writerId", 1)
	if !ok || (writerID != nil && len(*writerID) > 64) {
		return UplinkMessage{}, ErrMalformedPayload
	}
	message.FenceEpoch = epoch
	message.WriterID = writerID

	// `z.string().min(1).optional()`. Strict like every other optional member here: absent is fine,
	// present-and-wrong fails the hello rather than being read as absent. `""` is present-and-wrong
	// -- an empty default would render as a blank machine row.
	defaultName, ok := optionalString(members, "defaultName", 1)
	if !ok {
		return UplinkMessage{}, ErrMalformedPayload
	}
	message.DefaultName = defaultName
	return message, nil
}

// PresenceViewer is one entry in a session's viewer list.
type PresenceViewer struct {
	UserID string `json:"userId"`
	Name   string `json:"name"`
	// Verified is true for a relay-authenticated principal and false for a daemon-local
	// self-declared one (3a). A pointer because the schema's third state -- absent -- means a
	// legacy local viewer, and a daemon still sends those.
	Verified *bool `json:"verified,omitempty"`
	// Avatar names which profile picture this person has; absent for somebody with none, and absent
	// on every viewer a daemon declared. A pointer for the same reason `Verified` is one: the
	// schema's absence is meaningful, and `omitempty` on a plain string would make "" and "unset"
	// the same wire value -- which happens to be right here, but only by accident.
	Avatar *string `json:"avatar,omitempty"`
}

// optionalAvatar turns a possibly-empty version token into the pointer the wire uses.
//
// "" and absent mean the same thing to a client -- render their initials -- so this exists to keep
// the *encoding* honest: a roster carrying `"avatar": ""` would satisfy no reader and would fail the
// schema's `z.string().min(1)`.
func optionalAvatar(version string) *string {
	if version == "" {
		return nil
	}
	return &version
}

// decodeViewers reads `z.array(PresenceViewer)`.
//
// Only `userId` and `name` survive: `live-core.ts` maps the array down to those two before handing
// it to the tracker, because `verified` is the relay's own verdict and a daemon that claimed it
// would be claiming its local viewers are relay-authenticated.
func decodeViewers(raw json.RawMessage) ([]PresenceViewer, error) {
	var entries []json.RawMessage
	if err := json.Unmarshal(raw, &entries); err != nil {
		return nil, ErrMalformedPayload
	}
	viewers := make([]PresenceViewer, 0, len(entries))
	for _, entry := range entries {
		fields, err := objectMembers(entry)
		if err != nil {
			return nil, err
		}
		userID, ok := requiredString(fields, "userId", 1)
		if !ok {
			return nil, ErrMalformedPayload
		}
		name, ok := requiredString(fields, "name", 1)
		if !ok {
			return nil, ErrMalformedPayload
		}
		viewers = append(viewers, PresenceViewer{UserID: userID, Name: name})
	}
	return viewers, nil
}

// MachineInfo is what a client is told about a machine.
type MachineInfo struct {
	MachineID string `json:"machineId"`
	// Name is the *effective* name -- `Machine.EffectiveName()`, not the `name` column. The relay
	// resolves the override here so that no client has to know the rule.
	Name string `json:"name"`
	// DefaultName is the daemon's own advertised name, which every workspace that has not renamed
	// this machine follows. Always sent, including when it equals Name: a UI that offers "reset to
	// default" has to be able to say what the default *is*.
	DefaultName string `json:"defaultName"`
	// NameOverridden says whether Name is this workspace's choice rather than DefaultName. Sent
	// unconditionally rather than `omitempty`, because `false` is a real answer here and dropping
	// the key would make "not overridden" indistinguishable from "relay too old to know".
	NameOverridden bool   `json:"nameOverridden"`
	Online         bool   `json:"online"`
	LastSeenAt     string `json:"lastSeenAt"`
	// OwnerUserID and OwnerName are who owns this machine. **Not the disclosure
	// `GET /machines/{id}/owner` withholds** -- that route is owner-only because it serves the key
	// material a daemon seals grants to, and this is a name and an id sent only to principals
	// `ListMachinesForUser` already admits. A mirrored session records no author (the vendor
	// transcript files carry none) and only the owner can reach that machine's keyboard, so this is
	// what lets a reader be told whose words they are.
	//
	// Both `omitempty`, and the empties mean different things a reader must not conflate: an empty
	// OwnerUserID is a machine row with no owner at all (only the fixtures have one), while an
	// empty OwnerName is an owner whose user row could not be read. Neither is an error here --
	// see `ownerNames.of`.
	OwnerUserID  string   `json:"ownerUserId,omitempty"`
	OwnerName    string   `json:"ownerName,omitempty"`
	Capabilities []Vendor `json:"capabilities"`
	// Adapters is omitted entirely when the machine never advertised modes. Never `[]` in that
	// case: `omitempty` on a nil slice drops the key, which is the only spelling that means "not
	// advertised" identically on both implementations.
	Adapters []MachineCapability `json:"adapters,omitempty"`
	// Models is omitted entirely when the machine never advertised any, and never `[]` -- the same
	// `omitempty`-on-nil spelling `adapters` uses. Absent means "did not say", which for models is
	// the ordinary state of a daemon that has not run a session of that vendor yet.
	Models []MachineModel `json:"models,omitempty"`
	// PathStyle is omitted when the machine did not say, and **absent means "did not say" rather
	// than "posix"** -- readers answer that case from the path's own shape, never from their own
	// platform. Same `omitempty` reasoning as `adapters`: the missing key is the message.
	PathStyle *PathStyle `json:"pathStyle,omitempty"`
}

// toMachineInfo is `advertisements.ts`'s builder: the one place a MachineInfo is made, so the
// registry broadcast and any future REST list cannot drift apart.
func toMachineInfo(machine Machine, advertised MachineAdvertisement, online bool, ownerName string) MachineInfo {
	capabilities := advertised.Capabilities
	if capabilities == nil {
		capabilities = []Vendor{}
	}
	return MachineInfo{
		MachineID: machine.ID,
		// The one place the override is resolved. Every reader -- `GET /machines`,
		// `registry.machine.online`, `registry.machine.updated` -- comes through here.
		Name:           machine.EffectiveName(),
		DefaultName:    machine.Name,
		NameOverridden: machine.NameOverride != "",
		Online:         online,
		// UTC with a `Z` offset, which is what `new Date(ms).toISOString()` produces and what
		// `Timestamp`'s `{offset:true}` requires. Millisecond precision, matching the column.
		LastSeenAt:   machine.LastSeenAt.UTC().Format("2006-01-02T15:04:05.000Z07:00"),
		OwnerUserID:  machine.OwnerUserID,
		OwnerName:    ownerName,
		Capabilities: capabilities,
		Adapters:     advertised.Adapters,
		// Copied verbatim and never interpreted, exactly as `adapters` is: which models a machine
		// can run is the machine's statement, and a relay that filtered it would be answering a
		// question only the machine can answer.
		Models:    advertised.Models,
		PathStyle: advertised.PathStyle,
	}
}

// ownerNames resolves the display name `MachineInfo.OwnerName` carries, memoized across one batch.
//
// The memo is the reason this is a type rather than a function. `GET /machines` builds a row per
// machine and a person's machines almost all share an owner, so a per-row read would be the same
// statement N times for one answer. A batch is short-lived by construction -- one request, or one
// broadcast -- which is also what makes the staleness question moot: nothing here outlives the
// response it is building.
//
// **A failed lookup is an empty name, never an error.** A missing user row is a real state (an
// owner deleted while their machine survives, and the fixtures' unowned machines), and the
// alternative is a roster that fails to load because one display name could not be read. The
// posture matches `permission_routes.go`, which skips a row whose user is gone rather than failing
// the pane, and `server.go`'s presence join, which falls back rather than refusing.
type ownerNames struct {
	store Store
	seen  map[string]string
}

func newOwnerNames(store Store) *ownerNames {
	return &ownerNames{store: store, seen: map[string]string{}}
}

// of answers the display name for a machine's owner, or "" when there is none to have.
func (o *ownerNames) of(ctx context.Context, machine Machine) string {
	if machine.OwnerUserID == "" {
		return ""
	}
	if name, cached := o.seen[machine.OwnerUserID]; cached {
		return name
	}
	name, err := o.store.FindUserDisplayName(ctx, machine.OwnerUserID)
	if err != nil {
		// Cached as empty deliberately: a batch that could not read this owner once will not read
		// it on the next row either, and retrying per machine turns one missing row into N queries.
		name = ""
	}
	o.seen[machine.OwnerUserID] = name
	return name
}

// MachineAdvertisement is what one machine's uplink last said it can run. See
// `packages/relay/src/advertisements.ts` for why both halves are here and why a missing `adapters`
// must never be substituted with `[]`.
type MachineAdvertisement struct {
	Capabilities []Vendor
	Adapters     []MachineCapability
	Models       []MachineModel
	PathStyle    *PathStyle
}

// ModelSource is where a model id came from -- `MachineModel.source` on the wire.
type ModelSource string

const (
	ModelSourceVendor ModelSource = "vendor"
	ModelSourceCustom ModelSource = "custom"
)

func isModelSource(value string) bool {
	return ModelSource(value) == ModelSourceVendor || ModelSource(value) == ModelSourceCustom
}

// MachineModel is one model a machine can start a vendor with. Carried on `uplink.hello` and copied
// onto MachineInfo; the relay stores and forwards it and interprets none of it.
type MachineModel struct {
	Vendor      Vendor      `json:"vendor"`
	ID          string      `json:"id"`
	Label       string      `json:"label"`
	Description *string     `json:"description,omitempty"`
	Source      ModelSource `json:"source"`
	// Origin is `ModelOrigin` (binding.ts), an open enum: which side of the vendor listed the
	// model, "cli" or "endpoint". Carried verbatim, including a value this build has never heard
	// of, because the relay forwards it rather than reading it.
	Origin *string `json:"origin,omitempty"`
}

// The registry events, as they go on the wire. Each is the payload of an envelope whose `type` is
// `registry`, exactly as on the socket.io side -- the envelope carries the event name and the
// payload carries the domain type.
type registrySessionUpsert struct {
	Type    string          `json:"type"`
	Session RegistrySession `json:"session"`
}

type registrySessionRemoved struct {
	Type      string `json:"type"`
	SessionID string `json:"sessionId"`
}

type registryMachineOnline struct {
	Type    string      `json:"type"`
	Machine MachineInfo `json:"machine"`
}

// registryMachineUpdated is `registry.machine.updated`: a machine's row changed without its
// liveness changing. Same payload as the online event, different claim -- see the schema.
type registryMachineUpdated struct {
	Type    string      `json:"type"`
	Machine MachineInfo `json:"machine"`
}

type registryMachineOffline struct {
	Type      string `json:"type"`
	MachineID string `json:"machineId"`
}

type registryUserPresence struct {
	Type   string `json:"type"`
	UserID string `json:"userId"`
}

// presenceEvent is the `presence` event: a session's merged viewer list.
type presenceEvent struct {
	Type          string           `json:"type"`
	SessionID     string           `json:"sessionId"`
	Viewers       []PresenceViewer `json:"viewers"`
	RelayAudience *relayAudience   `json:"relayAudience,omitempty"`
}

// mentionStateEvent is the badge push: `mention.state`, addressed to the people it names.
//
// `machineId` is carried even though the daemon's own event has no need of it, because a client
// reached through a relay holds sessions from several machines at once and a bare `sessionId` would
// not say which conversation to badge if two machines ever minted the same id. It is also what lets
// a client drop a push for a machine it has since lost access to.
type mentionStateEvent struct {
	Type      string         `json:"type"`
	MachineID string         `json:"machineId"`
	SessionID string         `json:"sessionId"`
	Pending   map[string]int `json:"pending"`
}

// machineFencedEvent is F1's terminal reason.
type machineFencedEvent struct {
	Type       string `json:"type"`
	MachineID  string `json:"machineId"`
	Reason     string `json:"reason"`
	FenceEpoch int    `json:"fenceEpoch"`
}

// relayViewerLeft tells a machine that a relay-attached viewer is gone.
//
// The relay is the only party that can see this: a relay attach registers a daemon-side connection
// keyed `relay:<machineId>:<userId>`, and the daemon's own disconnect handler never fires for it.
// Without this event the daemon believes someone is still watching, which is the condition it uses
// to decide *not* to escalate an unanswered permission prompt.
type relayViewerLeft struct {
	Type      string `json:"type"`
	MachineID string `json:"machineId"`
	SessionID string `json:"sessionId"`
	UserID    string `json:"userId"`
}
