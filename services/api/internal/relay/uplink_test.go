package relay

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
)

// The uplink payload rules, at the level jsonmembers.go exists for.
//
// Everything here is a rule zod applies and `encoding/json` does not, or a default whose absence
// would change what a client sees. The reason each is a test rather than a comment is that all of
// them are *silent* when wrong: a `state` that defaulted to `alive` instead of `dead` would show a
// dead session as attachable, and a `sessionId` matched case-insensitively would admit a payload
// the TypeScript relay drops.

func TestDecodeRegistrySession(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name  string
		raw   string
		want  *RegistrySession
		state string
	}{
		{
			name: "a complete session survives verbatim",
			raw: `{"sessionId":"s-1","machineId":"m-1","state":"occupied","status":"running",
			       "encryptedMeta":"blob","updatedAt":"2026-08-15T10:00:00.000Z"}`,
			want: &RegistrySession{
				SessionID: "s-1", MachineID: "m-1", State: SessionStateOccupied,
				Status: SessionStatusRunning, EncryptedMeta: "blob", UpdatedAt: "2026-08-15T10:00:00.000Z",
			},
		},
		{
			name: "an absent state defaults to dead, never to alive",
			raw: `{"sessionId":"s-1","machineId":"m-1","status":"running","encryptedMeta":"",
			       "updatedAt":"2026-08-15T10:00:00.000Z"}`,
			state: SessionStateDead,
		},
		{
			name: "a legacy human-started class on a running session maps to occupied",
			raw: `{"sessionId":"s-1","machineId":"m-1","class":"human-started","status":"running",
			       "encryptedMeta":"","updatedAt":"2026-08-15T10:00:00.000Z"}`,
			state: SessionStateOccupied,
		},
		{
			name: "a legacy app-managed class on a running session maps to alive",
			raw: `{"sessionId":"s-1","machineId":"m-1","class":"app-managed","status":"running",
			       "encryptedMeta":"","updatedAt":"2026-08-15T10:00:00.000Z"}`,
			state: SessionStateAlive,
		},
		{
			name: "a legacy class on an ended session is dead whichever class it was",
			raw: `{"sessionId":"s-1","machineId":"m-1","class":"human-started","status":"ended",
			       "encryptedMeta":"","updatedAt":"2026-08-15T10:00:00.000Z"}`,
			state: SessionStateDead,
		},
		{
			name: "an unknown status is refused rather than carried",
			raw: `{"sessionId":"s-1","machineId":"m-1","status":"paused","encryptedMeta":"",
			       "updatedAt":"2026-08-15T10:00:00.000Z"}`,
		},
		{
			name: "an unknown state is refused",
			raw: `{"sessionId":"s-1","machineId":"m-1","state":"zombie","status":"running",
			       "encryptedMeta":"","updatedAt":"2026-08-15T10:00:00.000Z"}`,
		},
		{
			name: "an updatedAt that is not a timestamp is refused: it is what orders a machine's sessions",
			raw:  `{"sessionId":"s-1","machineId":"m-1","status":"running","encryptedMeta":"","updatedAt":"yesterday"}`,
		},
		{
			name: "an empty sessionId is refused",
			raw:  `{"sessionId":"","machineId":"m-1","status":"running","encryptedMeta":"","updatedAt":"2026-08-15T10:00:00.000Z"}`,
		},
		{
			name: "a member spelled with the wrong case is not the member",
			raw:  `{"SessionId":"s-1","machineId":"m-1","status":"running","encryptedMeta":"","updatedAt":"2026-08-15T10:00:00.000Z"}`,
		},
		{
			name: "a null member is not an absent one",
			raw:  `{"sessionId":null,"machineId":"m-1","status":"running","encryptedMeta":"","updatedAt":"2026-08-15T10:00:00.000Z"}`,
		},
	}

	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			t.Parallel()
			got, err := DecodeRegistrySession(json.RawMessage(testCase.raw))
			if testCase.want == nil && testCase.state == "" {
				if err == nil {
					t.Fatalf("expected a refusal, got %+v", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected refusal: %v", err)
			}
			if testCase.want != nil && got != *testCase.want {
				t.Fatalf("got %+v, want %+v", got, *testCase.want)
			}
			if testCase.state != "" && got.State != testCase.state {
				t.Fatalf("state = %q, want %q", got.State, testCase.state)
			}
		})
	}
}

// `adapters` absent and `adapters: []` are different messages, and conflating them tells every
// client that a daemon which predates mode advertisement can run nothing.
func TestAnAbsentAdapterListIsNotAnEmptyOne(t *testing.T) {
	t.Parallel()
	silent, err := DecodeUplinkMessage(json.RawMessage(`{"type":"uplink.hello","sessions":[]}`))
	if err != nil {
		t.Fatalf("a hello with no advertisement was refused: %v", err)
	}
	if silent.Adapters != nil {
		t.Fatalf("an absent adapters became %v", silent.Adapters)
	}
	if len(silent.Capabilities) != 0 || silent.Capabilities == nil {
		t.Fatalf("capabilities = %v, want the schema's default of []", silent.Capabilities)
	}

	explicit, err := DecodeUplinkMessage(json.RawMessage(`{"type":"uplink.hello","sessions":[],"adapters":[]}`))
	if err != nil {
		t.Fatalf("a hello advertising no adapters was refused: %v", err)
	}
	if explicit.Adapters == nil {
		t.Fatalf("an explicit empty adapters became absent")
	}

	// ...and what reaches the wire preserves the difference: an omitted key, not `[]`.
	encoded, err := json.Marshal(toMachineInfo(Machine{ID: "m-1"}, MachineAdvertisement{}, true, ""))
	if err != nil {
		t.Fatalf("cannot encode a MachineInfo: %v", err)
	}
	var members map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &members); err != nil {
		t.Fatalf("cannot read the encoded MachineInfo: %v", err)
	}
	if _, present := members["adapters"]; present {
		t.Fatalf("an unadvertised adapters reached the wire: %s", encoded)
	}
	if string(members["capabilities"]) != "[]" {
		t.Errorf("capabilities reached the wire as %s, want []", members["capabilities"])
	}
}

// The same absent/empty distinction one field over, and it matters more for models than for
// adapters: a machine's model lists are harvested from sessions rather than probed, so *every*
// freshly started daemon sends no `models` at all. A relay that turned that into `[]` would tell
// each client that a machine which has simply not run a session yet can run no model.
func TestAnAbsentModelListIsNotAnEmptyOne(t *testing.T) {
	t.Parallel()
	silent, err := DecodeUplinkMessage(json.RawMessage(`{"type":"uplink.hello","sessions":[]}`))
	if err != nil {
		t.Fatalf("a hello with no models was refused: %v", err)
	}
	if silent.Models != nil {
		t.Fatalf("an absent models became %v", silent.Models)
	}

	explicit, err := DecodeUplinkMessage(json.RawMessage(`{"type":"uplink.hello","sessions":[],"models":[]}`))
	if err != nil {
		t.Fatalf("a hello advertising no models was refused: %v", err)
	}
	if explicit.Models == nil {
		t.Fatalf("an explicit empty models became absent")
	}

	encoded, err := json.Marshal(toMachineInfo(Machine{ID: "m-1"}, MachineAdvertisement{}, true, ""))
	if err != nil {
		t.Fatalf("cannot encode a MachineInfo: %v", err)
	}
	var members map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &members); err != nil {
		t.Fatalf("cannot read the encoded MachineInfo: %v", err)
	}
	if _, present := members["models"]; present {
		t.Fatalf("an unadvertised models reached the wire: %s", encoded)
	}
}

// The relay forwards a model list and interprets none of it: which models a machine can run is a
// question only that machine can answer.
func TestAModelListIsCopiedOntoMachineInfoVerbatim(t *testing.T) {
	t.Parallel()
	hello := `{"type":"uplink.hello","sessions":[],"capabilities":["claude"],"models":[
		{"vendor":"claude","id":"opus","label":"Opus","description":"Best","source":"vendor"},
		{"vendor":"claude","id":"mine","label":"mine","source":"custom"}
	]}`
	message, err := DecodeUplinkMessage(json.RawMessage(hello))
	if err != nil {
		t.Fatalf("a hello carrying models was refused: %v", err)
	}
	if len(message.Models) != 2 {
		t.Fatalf("models = %+v, want two", message.Models)
	}
	if message.Models[0].Description == nil || *message.Models[0].Description != "Best" {
		t.Errorf("the description did not survive: %+v", message.Models[0])
	}
	// Absent stays absent: an empty string would render as a blank line under the model's name.
	if message.Models[1].Description != nil {
		t.Errorf("an absent description became %q", *message.Models[1].Description)
	}
	if message.Models[1].Source != ModelSourceCustom {
		t.Errorf("source = %q, want custom", message.Models[1].Source)
	}

	info := toMachineInfo(
		Machine{ID: "m-1"},
		MachineAdvertisement{Capabilities: message.Capabilities, Models: message.Models},
		true,
		"",
	)
	if len(info.Models) != 2 || info.Models[0].ID != "opus" {
		t.Fatalf("MachineInfo.models = %+v", info.Models)
	}
}

// A malformed entry fails the whole hello rather than being copied on to clients as a spawnable
// option. The same choice the vendor list makes, for the same reason: this is a closed contract both
// ends ship together, not a hint a newer peer may extend.
func TestAMalformedModelIsRefused(t *testing.T) {
	t.Parallel()
	for name, hello := range map[string]string{
		"unknown vendor": `{"type":"uplink.hello","sessions":[],"models":[{"vendor":"claud","id":"a","label":"a","source":"vendor"}]}`,
		"no id":          `{"type":"uplink.hello","sessions":[],"models":[{"vendor":"claude","label":"a","source":"vendor"}]}`,
		"empty label":    `{"type":"uplink.hello","sessions":[],"models":[{"vendor":"claude","id":"a","label":"","source":"vendor"}]}`,
		"unknown source": `{"type":"uplink.hello","sessions":[],"models":[{"vendor":"claude","id":"a","label":"a","source":"guessed"}]}`,
		"not an object":  `{"type":"uplink.hello","sessions":[],"models":["opus"]}`,
	} {
		if _, err := DecodeUplinkMessage(json.RawMessage(hello)); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
}

func TestDecodeUplinkMessage(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		raw  string
		kind UplinkKind
		bad  bool
	}{
		{name: "a hello", raw: `{"type":"uplink.hello","sessions":[]}`, kind: UplinkHelloKind},
		{
			name: "a hello carrying a lease",
			raw:  `{"type":"uplink.hello","sessions":[],"fenceEpoch":3,"writerId":"w-a"}`,
			kind: UplinkHelloKind,
		},
		{
			name: "a lease epoch of 0 is refused: the schema's positive() bound, and 0 is the relay's sentinel",
			raw:  `{"type":"uplink.hello","sessions":[],"fenceEpoch":0,"writerId":"w-a"}`,
			bad:  true,
		},
		{
			name: "a lease epoch beyond int32 is refused at the edge rather than failing an INSERT",
			raw:  `{"type":"uplink.hello","sessions":[],"fenceEpoch":2147483648,"writerId":"w-a"}`,
			bad:  true,
		},
		{
			name: "an unknown vendor fails the whole hello",
			raw:  `{"type":"uplink.hello","sessions":[],"capabilities":["goose"]}`,
			bad:  true,
		},
		{
			// `gemini` joined the closed `Vendor` enum with the ACP client adapter (design D11).
			// The relay copies the value; what matters here is that it is *known*, or a machine
			// advertising it would be dropped from every client's machine list.
			name: "an acp vendor is a known capability",
			raw:  `{"type":"uplink.hello","sessions":[],"capabilities":["gemini"]}`,
			kind: UplinkHelloKind,
		},
		{
			name: "an unknown adapter mode fails the whole hello",
			raw:  `{"type":"uplink.hello","sessions":[],"adapters":[{"vendor":"claude","mode":"telepathy"}]}`,
			bad:  true,
		},
		{
			name: "one bad session fails the whole hello rather than being skipped",
			raw:  `{"type":"uplink.hello","sessions":[{"sessionId":"s-1"}]}`,
			bad:  true,
		},
		{name: "a removal", raw: `{"type":"uplink.session.removed","sessionId":"s-1"}`, kind: UplinkSessionRemovedKind},
		{
			name: "presence",
			raw:  `{"type":"uplink.presence","sessionId":"s-1","viewers":[{"userId":"u","name":"n"}]}`,
			kind: UplinkPresenceKind,
		},
		{
			name: "a key grant",
			raw: `{"type":"uplink.key.grant","grant":{"scope":"machine","machineId":"m-1",` +
				`"granteeUserId":"u-1","boxedKey":"k","nonce":"n","senderPublicKey":"p"}}`,
			kind: UplinkKeyGrantKind,
		},
		{
			// A grant is the one message here whose failure is invisible on every client: a
			// grantee that never receives it simply cannot open an archive. So a malformed one is
			// refused rather than half-applied.
			name: "a key grant missing its boxed key",
			raw: `{"type":"uplink.key.grant","grant":{"scope":"machine","machineId":"m-1",` +
				`"granteeUserId":"u-1","nonce":"n","senderPublicKey":"p"}}`,
			bad: true,
		},
		{
			name: "a key grant with a scope outside the vocabulary",
			raw: `{"type":"uplink.key.grant","grant":{"scope":"workspace","machineId":"m-1",` +
				`"granteeUserId":"u-1","boxedKey":"k","nonce":"n","senderPublicKey":"p"}}`,
			bad: true,
		},
		{name: "a type from a newer relay", raw: `{"type":"uplink.something.new"}`, bad: true},
		{name: "not an object", raw: `[]`, bad: true},
	}

	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			t.Parallel()
			got, err := DecodeUplinkMessage(json.RawMessage(testCase.raw))
			if testCase.bad {
				if err == nil {
					t.Fatalf("expected a refusal, got %+v", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected refusal: %v", err)
			}
			if got.Kind != testCase.kind {
				t.Fatalf("kind = %q, want %q", got.Kind, testCase.kind)
			}
		})
	}
}

// A daemon does not get to declare its local viewers relay-authenticated.
func TestADaemonCannotClaimItsViewersAreVerified(t *testing.T) {
	t.Parallel()
	message, err := DecodeUplinkMessage(json.RawMessage(
		`{"type":"uplink.presence","sessionId":"s-1","viewers":[{"userId":"u","name":"n","verified":true}]}`))
	if err != nil {
		t.Fatalf("unexpected refusal: %v", err)
	}
	if len(message.Viewers) != 1 || message.Viewers[0].Verified != nil {
		t.Fatalf("a daemon's `verified` survived the decode: %+v", message.Viewers)
	}
}

// The memo is the whole reason `ownerNames` is a type, so it gets a case: a person's machines are
// nearly always all theirs, and a per-row read would issue one identical statement per machine in
// the roster. Counted rather than asserted by inspection -- a memo that quietly stopped working
// would be invisible in every other test here, because the answers would all still be right.
func TestOneOwnerIsResolvedOncePerBatch(t *testing.T) {
	t.Parallel()
	store := &countingNames{names: map[string]string{"u-1": "Ada"}}
	owners := newOwnerNames(store)
	ctx := context.Background()

	for range 3 {
		if name := owners.of(ctx, Machine{ID: "m", OwnerUserID: "u-1"}); name != "Ada" {
			t.Fatalf("ownerName = %q, want Ada", name)
		}
	}
	if store.calls != 1 {
		t.Errorf("resolved one owner with %d reads, want 1", store.calls)
	}

	// A *failed* read is memoized too, and for the same reason: retrying per row turns one missing
	// user into one query per machine. Cheap to get wrong, since the answer is identical either way.
	for range 3 {
		if name := owners.of(ctx, Machine{ID: "m", OwnerUserID: "u-gone"}); name != "" {
			t.Fatalf("an unreadable owner resolved to %q, want empty", name)
		}
	}
	if store.calls != 2 {
		t.Errorf("an unreadable owner took %d reads in total, want 2", store.calls)
	}

	// A machine with no owner at all asks nothing.
	if name := owners.of(ctx, Machine{ID: "m"}); name != "" || store.calls != 2 {
		t.Errorf("an unowned machine resolved to %q after %d reads, want empty after 2", name, store.calls)
	}
}

// countingNames is a Store that answers display names and counts the asking. The embedded interface
// is nil: every other method would panic, which is the point -- `ownerNames` must touch exactly one.
type countingNames struct {
	Store
	names map[string]string
	calls int
}

func (c *countingNames) FindUserDisplayName(_ context.Context, userID string) (string, error) {
	c.calls++
	if name, ok := c.names[userID]; ok {
		return name, nil
	}
	return "", fmt.Errorf("%w: user %q", ErrNotFound, userID)
}

// `origin` (`ModelOrigin`, an open enum) says which side of the vendor listed a model. The relay
// carries it verbatim -- including a value this build has never heard of -- drops one that is not
// a string rather than refusing the hello, and leaves it absent when the daemon did not send it.
func TestAModelOriginIsCarriedVerbatim(t *testing.T) {
	t.Parallel()
	hello := `{"type":"uplink.hello","sessions":[],"capabilities":["claude"],"models":[
		{"vendor":"claude","id":"sonnet","label":"Sonnet","source":"vendor","origin":"cli"},
		{"vendor":"claude","id":"claude-fable-5-1","label":"Fable","source":"vendor","origin":"endpoint"},
		{"vendor":"claude","id":"future","label":"future","source":"vendor","origin":"gateway"},
		{"vendor":"claude","id":"odd","label":"odd","source":"vendor","origin":7},
		{"vendor":"claude","id":"old","label":"old","source":"vendor"}
	]}`
	message, err := DecodeUplinkMessage(json.RawMessage(hello))
	if err != nil {
		t.Fatalf("a hello carrying model origins was refused: %v", err)
	}
	want := []string{"cli", "endpoint", "gateway", "", ""}
	for i, model := range message.Models {
		got := ""
		if model.Origin != nil {
			got = *model.Origin
		}
		if got != want[i] {
			t.Fatalf("models[%d].origin = %q, want %q", i, got, want[i])
		}
	}
	encoded, err := json.Marshal(message.Models[4])
	if err != nil {
		t.Fatalf("cannot encode a model: %v", err)
	}
	var members map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &members); err != nil {
		t.Fatalf("cannot read the encoded model: %v", err)
	}
	if _, present := members["origin"]; present {
		t.Fatalf("an absent origin reached the wire: %s", encoded)
	}
}
