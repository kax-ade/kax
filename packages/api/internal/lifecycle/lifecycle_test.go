package lifecycle

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

// These tests need no database. They are the pure half of the package -- validation, cursor
// encoding, and reap admissibility -- and they run on a machine with no Postgres, which is the
// reason that logic was kept free of I/O in the first place.

func TestValidateAppend(t *testing.T) {
	principal := Subject{Kind: KindDevice, ID: "dev_1"}

	cases := []struct {
		name    string
		append  appendSpec
		wantErr string // a distinctive fragment, "" for accept
	}{
		{
			name:   "an epoch bump for a principal",
			append: appendSpec{Type: EventEpochBumped, Subject: principal, Reason: ReasonCredentialRotated, Epoch: 7},
		},
		{
			name: "an epoch bump for a workspace is refused: nothing authenticates as a workspace",
			append: appendSpec{Type: EventEpochBumped, Subject: Subject{Kind: KindWorkspace, ID: "ws_1"},
				Reason: ReasonMembershipChanged, Epoch: 7},
			wantErr: "cannot hold an epoch",
		},
		{
			name:    "an epoch bump with no epoch is refused",
			append:  appendSpec{Type: EventEpochBumped, Subject: principal, Reason: ReasonSuspended},
			wantErr: "needs a positive epoch",
		},
		{
			name: "a tombstone carrying an epoch is refused",
			append: appendSpec{Type: EventResourceTombstoned, Subject: principal,
				Reason: ReasonDeleted, Epoch: 3},
			wantErr: "carries no epoch",
		},
		{
			name: "a tombstone for a workspace project is accepted: ON DELETE SET NULL needs it",
			append: appendSpec{Type: EventResourceTombstoned,
				Subject: Subject{Kind: KindWorkspaceProject, ID: "proj_1"}, Reason: ReasonDeleted},
		},
		{
			name:    "an unknown event type is refused",
			append:  appendSpec{Type: "role.changed", Subject: principal, Reason: ReasonMembershipChanged},
			wantErr: "not a known event type",
		},
		{
			name: "an unknown subject kind is refused",
			append: appendSpec{Type: EventResourceTombstoned, Subject: Subject{Kind: "session", ID: "s_1"},
				Reason: ReasonDeleted},
			wantErr: "not a known subject kind",
		},
		{
			name:    "an empty subject id is refused",
			append:  appendSpec{Type: EventResourceTombstoned, Subject: Subject{Kind: KindUser}, Reason: ReasonDeleted},
			wantErr: "needs a subject id",
		},
		{
			name: "an oversized subject id is refused",
			append: appendSpec{Type: EventResourceTombstoned,
				Subject: Subject{Kind: KindUser, ID: strings.Repeat("x", MaxIdentifierLength+1)},
				Reason:  ReasonDeleted},
			wantErr: "the limit is",
		},
		{
			name:    "free-text reasons are refused, so a new lifecycle cause is noticed here",
			append:  appendSpec{Type: EventResourceTombstoned, Subject: principal, Reason: "because"},
			wantErr: "not a known reason",
		},
		{
			name: "an oversized detail field is refused",
			append: appendSpec{Type: EventResourceTombstoned, Subject: principal, Reason: ReasonDeleted,
				Detail: Detail{ActorUserID: strings.Repeat("x", MaxIdentifierLength+1)}},
			wantErr: "detail.actorUserId",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := validateAppend(tc.append)
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("rejected a valid append: %v", err)
				}
				return
			}
			if err == nil {
				t.Fatalf("accepted %+v, want a refusal mentioning %q", tc.append, tc.wantErr)
			}
			if !strings.Contains(err.Error(), tc.wantErr) {
				t.Errorf("error %q does not mention %q", err, tc.wantErr)
			}
		})
	}
}

// §4.3's lifecycle list is meant to be a compile-time artifact rather than a paragraph. This
// asserts every cause it names has a constant, so deleting one is a test failure rather than a
// quietly narrowed revocation surface.
func TestEveryLifecycleCauseFromSection43HasAReason(t *testing.T) {
	required := []Reason{
		ReasonShareRevoked,         // "share revocation"
		ReasonMembershipChanged,    // "workspace/project membership change"
		ReasonOwnershipTransferred, // "machine ownership transfer"
		ReasonScopeMoved,           // "machine workspace/project move"
		ReasonDeleted,              // "machine deletion"
		ReasonSuspended,            // "suspension"
		ReasonCredentialRotated,    // "credential rotation"
	}
	for _, reason := range required {
		if _, ok := knownReasons[reason]; !ok {
			t.Errorf("reason %q is not in knownReasons, so the write path would refuse it", reason)
		}
	}
}

func TestPrincipalKinds(t *testing.T) {
	for _, kind := range []Kind{KindUser, KindDevice, KindMachine} {
		if !kind.IsPrincipal() {
			t.Errorf("%q must be a principal: it authenticates and therefore holds a floor", kind)
		}
	}
	for _, kind := range []Kind{KindWorkspace, KindWorkspaceProject, KindProjectCheckout} {
		if kind.IsPrincipal() {
			t.Errorf("%q must not be a principal: nothing authenticates as one, so a per-%s "+
				"epoch would be a floor no token is ever checked against", kind, kind)
		}
	}
}

func TestPositionRoundTrip(t *testing.T) {
	cases := []Position{
		Start,
		{CommitID: 3, Seq: 1},
		{CommitID: 52694, Seq: 918},
		// xid8 is unsigned 64-bit; the top of its range must survive the round trip, which is
		// why the cursor is text and not an int64 anywhere on the path.
		{CommitID: 1<<64 - 1, Seq: 1<<63 - 1},
	}
	for _, want := range cases {
		got, err := ParsePosition(want.String())
		if err != nil {
			t.Fatalf("ParsePosition(%q): %v", want.String(), err)
		}
		if got != want {
			t.Errorf("round trip of %+v produced %+v via %q", want, got, want.String())
		}
	}
}

func TestParsePositionFailsClosed(t *testing.T) {
	// A corrupted cursor must be an error, not a silent Start: restarting a consumer from the
	// beginning of the stream is a redelivery storm, and it would look like a working system.
	for _, bad := range []string{"", "17", "17:", ":17", "abc:1", "17:abc", "17:-1", "-1:17"} {
		if got, err := ParsePosition(bad); err == nil {
			t.Errorf("ParsePosition(%q) returned %+v; a malformed cursor must fail closed", bad, got)
		}
	}
}

func TestPositionOrdering(t *testing.T) {
	a := Position{CommitID: 10, Seq: 5}
	sameTxLater := Position{CommitID: 10, Seq: 6}
	laterTxLowerSeq := Position{CommitID: 11, Seq: 1}

	if !a.Before(sameTxLater) {
		t.Error("within one transaction, order is by seq")
	}
	// The discriminator: commit id dominates. A later transaction with a *lower* sequence
	// number is still later in the stream, which is the whole reason seq alone cannot be the
	// cursor.
	if !a.Before(laterTxLowerSeq) {
		t.Error("across transactions, order is by commit id first")
	}
	if laterTxLowerSeq.Before(a) {
		t.Error("ordering is not antisymmetric")
	}
	if a.Before(a) {
		t.Error("Before must be strict")
	}
	if !Start.Before(Position{CommitID: 3, Seq: 1}) {
		t.Error("the zero value must precede every real event, or a fresh consumer skips one")
	}
}

func TestDecideReap(t *testing.T) {
	live := TombstoneState{Exists: true, Announced: Position{CommitID: 100, Seq: 42}}
	relay := []string{"cadre-relay"}

	// deleted is what a caller reports after a correct DELETE. Named rather than repeated in
	// every case, since only the two cases about the deletion count vary it.
	deleted := Deletion{rows: 1}

	cases := []struct {
		name          string
		state         TombstoneState
		required      []string
		confirmations []Confirmation
		deleted       Deletion
		want          ReapVerdict
		wantMissing   []string
	}{
		{
			name:          "confirmed by the only required consumer",
			state:         live,
			required:      relay,
			confirmations: []Confirmation{{Confirmer: "cadre-relay", AnnouncedSeq: 42}},
			want:          ReapAllowed,
		},
		{
			name:     "never tombstoned: the unsafe path stays refused",
			state:    TombstoneState{},
			required: relay,
			want:     ReapNotTombstoned,
		},
		{
			name:     "already reaped",
			state:    TombstoneState{Exists: true, Announced: Position{Seq: 42}, Reaped: true},
			required: relay,
			want:     ReapAlreadyReaped,
		},
		{
			name:        "nobody confirmed",
			state:       live,
			required:    relay,
			want:        ReapUnconfirmed,
			wantMissing: []string{"cadre-relay"},
		},
		{
			// The reason confirmations carry an announcement: work done for a superseded
			// tombstone says nothing about this one.
			name:          "confirmed against a different announcement does not count",
			state:         live,
			required:      relay,
			confirmations: []Confirmation{{Confirmer: "cadre-relay", AnnouncedSeq: 41}},
			want:          ReapUnconfirmed,
			wantMissing:   []string{"cadre-relay"},
		},
		{
			name:          "an unrelated consumer's confirmation does not substitute",
			state:         live,
			required:      relay,
			confirmations: []Confirmation{{Confirmer: "some-other-service", AnnouncedSeq: 42}},
			want:          ReapUnconfirmed,
			wantMissing:   []string{"cadre-relay"},
		},
		{
			name:          "several required, some missing, reported sorted",
			state:         live,
			required:      []string{"cadre-relay", "archive-gc", "billing"},
			confirmations: []Confirmation{{Confirmer: "billing", AnnouncedSeq: 42}},
			want:          ReapUnconfirmed,
			wantMissing:   []string{"archive-gc", "cadre-relay"},
		},
		{
			name:          "a duplicated requirement is reported once",
			state:         live,
			required:      []string{"cadre-relay", "cadre-relay"},
			confirmations: nil,
			want:          ReapUnconfirmed,
			wantMissing:   []string{"cadre-relay"},
		},
		{
			// Fail closed. "Nobody has to confirm" reads as "this is safe" and means "we did
			// not check", and §10.1.2's five unenforced references make an unchecked hard
			// delete the operation that destroys an archive key with no error.
			name:     "an empty required set is refused rather than treated as satisfied",
			state:    live,
			required: nil,
			want:     ReapNoConfirmersRequired,
		},
		{
			// `resource.reaped` means "the row is gone". A caller whose DELETE matched nothing
			// has not made that true, and a consumer acting on the event would drop the
			// dependents of a live principal.
			name:          "a delete that affected no rows is refused even when everyone confirmed",
			state:         live,
			required:      relay,
			confirmations: []Confirmation{{Confirmer: "cadre-relay", AnnouncedSeq: 42}},
			deleted:       Deletion{rows: -1}, // -1 stands for "reported zero"; see the loop below
			want:          ReapDeletionUnproven,
		},
		{
			name:          "a delete that affected several rows took something unannounced",
			state:         live,
			required:      relay,
			confirmations: []Confirmation{{Confirmer: "cadre-relay", AnnouncedSeq: 42}},
			deleted:       Deletion{rows: 2},
			want:          ReapDeletionUnproven,
		},
		{
			// Already-reaped is diagnosed before the deletion count, because a second reap of
			// the same resource always reports zero rows and "already reaped" is the cause
			// while "deleted nothing" is only its symptom.
			name:     "already reaped outranks the deletion count",
			state:    TombstoneState{Exists: true, Announced: Position{Seq: 42}, Reaped: true},
			required: relay,
			deleted:  Deletion{rows: -1},
			want:     ReapAlreadyReaped,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// The zero value means "this case is not about the deletion count", so it stands
			// for a correct single-row delete; -1 is how a case asks for a reported zero.
			reported := tc.deleted
			switch reported {
			case Deletion{}:
				reported = deleted
			case Deletion{rows: -1}:
				reported = Deletion{rows: 0}
			}
			verdict, missing := DecideReap(tc.state, tc.required, tc.confirmations, reported)
			if verdict != tc.want {
				t.Errorf("verdict %q, want %q", verdict, tc.want)
			}
			if verdict.OK() != (tc.want == ReapAllowed) {
				t.Errorf("OK() disagrees with the verdict %q", verdict)
			}
			if len(missing) != len(tc.wantMissing) {
				t.Fatalf("missing %v, want %v", missing, tc.wantMissing)
			}
			for i := range missing {
				if missing[i] != tc.wantMissing[i] {
					t.Fatalf("missing %v, want %v", missing, tc.wantMissing)
				}
			}
		})
	}
}

func TestReapRefusalRetryability(t *testing.T) {
	// Only a lagging consumer is retryable. Retrying the other three turns a clean refusal into
	// a hot loop against a database the relay shares.
	retryable := map[ReapVerdict]bool{
		ReapUnconfirmed:          true,
		ReapNotTombstoned:        false,
		ReapAlreadyReaped:        false,
		ReapNoConfirmersRequired: false,
		ReapDeletionUnproven:     false,
	}
	for verdict, want := range retryable {
		refusal := &ReapRefusal{Subject: Subject{Kind: KindMachine, ID: "m_1"}, Verdict: verdict}
		if refusal.Retryable() != want {
			t.Errorf("%q retryable=%v, want %v", verdict, refusal.Retryable(), want)
		}
		var target *ReapRefusal
		if !errors.As(error(refusal), &target) {
			t.Errorf("%q does not unwrap to *ReapRefusal", verdict)
		}
		if !strings.Contains(refusal.Error(), "machine:m_1") {
			t.Errorf("the refusal message %q does not name the subject", refusal.Error())
		}
	}

	withMissing := &ReapRefusal{
		Subject: Subject{Kind: KindUser, ID: "u_1"}, Verdict: ReapUnconfirmed,
		Missing: []string{"cadre-relay"},
	}
	if !strings.Contains(withMissing.Error(), "waiting on cadre-relay") {
		t.Errorf("an unconfirmed refusal must name who it waits on; got %q", withMissing.Error())
	}
}

// --- the JSON the consumer parses ----------------------------------------------------------

// `announcedSeq` must reach the consumer as a decimal string.
//
// The consumer is JavaScript, `seq` is a BIGSERIAL, and `JSON.parse` silently rounds a number
// above 2^53-1. A rounded value would leave the one field whose whole job is to be compared for
// equality against an announcement comparing unequal to it -- a reap that can never be
// correlated with its tombstone, with nothing reporting the loss. The relay already reads
// `commit_id` and `epoch` as text for the same reason.
func TestAnnouncedSeqIsCarriedAsAString(t *testing.T) {
	// Above 2^53-1, so a JSON number would not survive the round trip through a JS consumer.
	const beyondSafe = int64(1)<<53 + 7

	encoded, err := json.Marshal(Detail{AnnouncedSeq: SeqRef(beyondSafe)})
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	want := `{"announcedSeq":"9007199254740999"}`
	if string(encoded) != want {
		t.Errorf("Detail encodes as %s, want %s -- a JSON number is rounded by the consumer's "+
			"JSON.parse, so the link between a reap and its announcement silently stops matching",
			encoded, want)
	}

	var decoded Detail
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}
	if decoded.AnnouncedSeq != SeqRef(beyondSafe) {
		t.Errorf("round trip produced %d, want %d", decoded.AnnouncedSeq, beyondSafe)
	}

	// Absent rather than "0" when there is no announcement to name, so every other event type is
	// unchanged on the wire.
	empty, err := json.Marshal(Detail{ActorUserID: "usr_1"})
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	if strings.Contains(string(empty), "announcedSeq") {
		t.Errorf("an event with no announcement carries %s", empty)
	}
}

// Rows written before the encoding changed carry a JSON number, and an outbox has no delete
// path: a consumer that cannot read an old row is worse than one that reads it as what it is.
func TestAnnouncedSeqAcceptsTheOlderNumericSpelling(t *testing.T) {
	var decoded Detail
	if err := json.Unmarshal([]byte(`{"announcedSeq":42}`), &decoded); err != nil {
		t.Fatalf("a pre-existing outbox row is now undecodable: %v", err)
	}
	if decoded.AnnouncedSeq != 42 {
		t.Errorf("decoded %d, want 42", decoded.AnnouncedSeq)
	}
	// And nonsense is still refused rather than silently read as zero, which would claim the
	// event completes announcement 0.
	for _, spelling := range []string{
		`{"announcedSeq":"not a number"}`,
		`{"announcedSeq":"1e3"}`,
		`{"announcedSeq":1e3}`,  // a float form: truncating it would invent an announcement
		`{"announcedSeq":"-1"}`, // seq starts at 1, so this names nothing
		`{"announcedSeq":-1}`,
		`{"announcedSeq":true}`,
	} {
		if err := json.Unmarshal([]byte(spelling), &decoded); err == nil {
			t.Errorf("%s decoded successfully", spelling)
		}
	}

	// An escaped spelling is still valid JSON for the same string, and a decoder that refuses
	// valid JSON is a consumer that cannot read its own stream.
	var escaped Detail
	if err := json.Unmarshal([]byte(`{"announcedSeq":"42"}`), &escaped); err != nil {
		t.Errorf("an escaped but valid spelling was refused: %v", err)
	} else if escaped.AnnouncedSeq != 42 {
		t.Errorf("decoded %d, want 42", escaped.AnnouncedSeq)
	}
}

// The epoch is a BIGINT and the consumer has no integer type. Refused at the writing end, where
// the message names the reason, rather than left to surface as a floor the relay reads as NaN.
func TestAnEpochBeyondTheConsumersRangeIsRefused(t *testing.T) {
	err := validateAppend(appendSpec{
		Type: EventEpochBumped, Subject: Subject{Kind: KindUser, ID: "usr_1"},
		Reason: ReasonSuspended, Epoch: MaxSafeEpoch + 1,
	})
	if err == nil {
		t.Fatal("an epoch above the safe-integer range was accepted; a JavaScript consumer would " +
			"round it, and a floor that rounds down is a revocation that stops holding")
	}
	if !strings.Contains(err.Error(), "JavaScript") {
		t.Errorf("the refusal does not explain itself: %v", err)
	}
	// And the boundary itself is still usable.
	if err := validateAppend(appendSpec{
		Type: EventEpochBumped, Subject: Subject{Kind: KindUser, ID: "usr_1"},
		Reason: ReasonSuspended, Epoch: MaxSafeEpoch,
	}); err != nil {
		t.Errorf("the largest representable epoch was refused: %v", err)
	}
}

// The constructor validates the schema for the same reason internal/writergen's does: it is
// interpolated into every statement, and an empty-string check is not that validation.
func TestNewStoreRefusesASchemaItCannotSafelyInterpolate(t *testing.T) {
	for _, name := range []string{
		"", "public", "information_schema", "pg_catalog", `api; DROP TABLE "User"`, `api"`, "API",
	} {
		t.Run(name, func(t *testing.T) {
			defer func() {
				if recover() == nil {
					t.Errorf("NewStore accepted schema %q", name)
				}
			}()
			_ = NewStore(name)
		})
	}
	if NewStore("api") == nil {
		t.Error("NewStore rejected a valid schema")
	}
}
