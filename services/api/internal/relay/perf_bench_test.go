package relay

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"testing"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
)

func buildBenchFrameEnvelope(ciphertextLen int) []byte {
	ct := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("A"), ciphertextLen))
	nonce := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("N"), 24))
	sessionID := "sess-0123456789abcdef"
	target := "user-0123456789abcdef"
	frame := RelayFrame{
		Type:         "relay.frame",
		Scope:        ScopeSession,
		MachineID:    "mach-0123456789abcdef",
		SessionID:    &sessionID,
		Nonce:        nonce,
		TargetUserID: &target,
		Ciphertext:   ct,
	}
	return event("frame", frame)
}

func BenchmarkRelayFrameForward_1KiB(b *testing.B) {
	raw := buildBenchFrameEnvelope(1024)
	sender := "user-sender-123"
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		env, err := decodeEnvelopeBorrowed(raw)
		if err != nil {
			b.Fatal(err)
		}
		frame, err := decodeWireFrame(env.Data, true)
		if err != nil {
			b.Fatal(err)
		}
		frame.SenderUserID = &sender
		frame.TargetUserID = nil
		out := frame.encodeEvent()
		if len(out) == 0 {
			b.Fatal("empty")
		}
	}
}

func BenchmarkRelayFrameForward_64KiB(b *testing.B) {
	raw := buildBenchFrameEnvelope(64 * 1024)
	sender := "user-sender-123"
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		env, err := decodeEnvelopeBorrowed(raw)
		if err != nil {
			b.Fatal(err)
		}
		frame, err := decodeWireFrame(env.Data, true)
		if err != nil {
			b.Fatal(err)
		}
		frame.SenderUserID = &sender
		frame.TargetUserID = nil
		out := frame.encodeEvent()
		if len(out) == 0 {
			b.Fatal("empty")
		}
	}
}

func TestWireFrameParity(t *testing.T) {
	cases := []string{
		`{"type":"relay.frame","scope":"machine","machineId":"m1","nonce":"abc","ciphertext":"xyz"}`,
		`{"type":"relay.frame","scope":"session","machineId":"m1","sessionId":"s1","nonce":"n<1>&2","senderUserId":"u1","targetUserId":"u2","ciphertext":"c\"\\<>"}`,
		`{"type":"relay.frame","scope":"session","machineId":"m1","sessionId":"s1","nonce":"abc","ciphertext":"xyz","extra":"stripped","scope":"session"}`,
		`{"\u0074ype":"relay.frame","scope":"machine","machineId":"m1","nonce":"a","ciphertext":"b"}`,
	}
	for i, raw := range cases {
		ref, err := DecodeFrame(json.RawMessage(raw))
		if err != nil {
			t.Fatalf("case %d: DecodeFrame failed: %v", i, err)
		}
		wf, err := decodeWireFrame(json.RawMessage(raw), false)
		if err != nil {
			t.Fatalf("case %d: decodeWireFrame failed: %v", i, err)
		}
		want := event("frame", ref)
		got := wf.encodeEvent()
		if !bytes.Equal(want, got) {
			t.Fatalf("case %d mismatch:\nwant: %s\ngot:  %s", i, want, got)
		}
	}
	bad := []string{
		`null`,
		`[]`,
		`{"type":"relay.frame","scope":"session","machineId":"m1","nonce":"a","ciphertext":"b"}`,
		`{"type":"relay.frame","scope":"machine","machineId":"m1","nonce":"","ciphertext":"b"}`,
		`{"type":"relay.frame","scope":"machine","machineId":"m1","nonce":"a","ciphertext":""}`,
		`{"type":"relay.frame","scope":"machine","machineId":"m1","nonce":"a","ciphertext":"b","targetUserId":null}`,
		`{"TYPE":"relay.frame","scope":"machine","machineId":"m1","nonce":"a","ciphertext":"b"}`,
	}
	for i, raw := range bad {
		_, errRef := DecodeFrame(json.RawMessage(raw))
		_, errWire := decodeWireFrame(json.RawMessage(raw), false)
		if (errRef == nil) != (errWire == nil) {
			t.Fatalf("bad case %d: DecodeFrame err=%v, decodeWireFrame err=%v", i, errRef, errWire)
		}
	}
}

func BenchmarkHubEmitSingleRoom(b *testing.B) {
	hub := NewHub()
	conns := make([]*Conn, 4)
	for i := range conns {
		c := &Conn{
			id:          fmt.Sprintf("c-%d", i),
			rooms:       make(map[string]struct{}),
			attachments: make(map[string]attachment),
			out:         make(chan []byte, OutboundQueueDepth),
			done:        make(chan struct{}),
		}
		// Keep out drained in a background consumer or just discard on non-blocking send
		close(c.done) // send returns immediately on closed done — isolates hub locking + target fanout
		hub.join(c, "session:s1")
		conns[i] = c
	}
	payload := []byte(`{"type":"frame","data":{}}`)
	b.ReportAllocs()
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			hub.emit(payload, "session:s1")
		}
	})
}

func BenchmarkHubEmitScoped(b *testing.B) {
	hub := NewHub()
	for i := 0; i < 4; i++ {
		c := &Conn{
			id:          fmt.Sprintf("c-%d", i),
			rooms:       make(map[string]struct{}),
			attachments: make(map[string]attachment),
			out:         make(chan []byte, OutboundQueueDepth),
			done:        make(chan struct{}),
		}
		close(c.done)
		hub.joinAttachment(c, "session:s1", "mach-1", 1)
	}
	payload := []byte(`{"type":"frame","data":{}}`)
	b.ReportAllocs()
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			hub.emitScoped(payload, "session:s1", "mach-1")
		}
	})
}

func BenchmarkRelaySealed_200Grants(b *testing.B) {
	relayKey, _, err := GenerateGrantKey()
	if err != nil {
		b.Fatal(err)
	}
	machineKey, _, err := GenerateGrantKey()
	if err != nil {
		b.Fatal(err)
	}
	pub1, _, _ := ed25519.GenerateKey(rand.Reader)
	pub2, _, _ := ed25519.GenerateKey(rand.Reader)
	dev1 := DeviceKey{DeviceID: "dev-1", PublicKey: base64.StdEncoding.EncodeToString(pub1)}
	dev2 := DeviceKey{DeviceID: "dev-2", PublicKey: base64.StdEncoding.EncodeToString(pub2)}

	scopeKey := bytes.Repeat([]byte{0x42}, 32)
	held := make([]KeyGrant, 200)
	for i := range held {
		boxed, nonce, ok := machineKey.sealTo(scopeKey, relayKey.PublicKey())
		if !ok {
			b.Fatal("seal failed")
		}
		sid := fmt.Sprintf("sess-%03d", i)
		held[i] = KeyGrant{
			MachineID:       "mach-1",
			Scope:           string(ScopeSession),
			SessionID:       &sid,
			GranteeUserID:   RelayGranteeUserID,
			GranteeDeviceID: relayKey.DeviceID(),
			BoxedKey:        boxed,
			Nonce:           nonce,
			SenderPubKey:    machineKey.PublicKey(),
		}
	}

	fixture := Fixture{
		Machines: []FixtureMachine{{
			ID:          "mach-1",
			OwnerUserID: "user-1",
			WorkspaceID: "ws-1",
			PublicKey:   machineKey.PublicKey(),
		}},
		Users: []FixtureUser{{
			ID:          "user-1",
			DisplayName: "Bench User",
			Devices:     []DeviceKey{dev1, dev2},
		}},
	}
	store := NewFixtureStore(fixture)
	grants := newFixtureRegistryStore(fixture)
	for _, g := range held {
		_ = grants.UpsertKeyGrant(context.Background(), "mach-1", g)
	}
	routes := &MachineRoutes{deps: &machineDeps{
		Store:    store,
		Grants:   grants,
		GrantKey: relayKey,
	}}
	principal := auth.Principal{Kind: "user", ID: "user-1"}
	ctx := context.Background()

	// Sanity check once
	res, err := routes.relaySealed(ctx, "mach-1", principal, nil)
	if err != nil || len(res) != 400 {
		b.Fatalf("expected 400 resealed grants, got %d (err=%v)", len(res), err)
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		out, err := routes.relaySealed(ctx, "mach-1", principal, nil)
		if err != nil || len(out) != 400 {
			b.Fatalf("got %d err=%v", len(out), err)
		}
	}
}

var _ = json.RawMessage{}
