// Package orgsink joins `cadre-api`'s org routes to `cadre-relay`'s live layer.
//
// # Why this is a package and not four lines in main
//
// It is the entire translation between two vocabularies that must not drift: `server.OrgEventSink`
// is what the 31 org routes call when a decision leaves the request (authorization matrix class
// 14 -- "derived and propagated authorization"), and `relay.OrgMessage` is the wire form that
// carries it to the other binary. Both halves already have their own tests; what has none, if this
// lives in `func run()`, is the mapping -- and the mapping is where a `role` can be dropped, an
// audience widened, or an ordering lost.
//
// It exists as a separate package rather than as a method on either side for an import reason that
// is worth stating so nobody undoes it: `internal/relay` must not import `internal/server`. The
// relay binary links none of the api's route surface, and a dependency edge in that direction would
// also make the relay's own tests unable to reach the api's -- so the two ends stay ignorant of each
// other and this package knows both.
//
// # What it does *not* do
//
// It does not decide the audience, the role, or the order. Those are the handler's, computed on the
// transaction that made the decision (see `internal/server/org_writes.go`), and this package copies
// them verbatim. The one field it supplies is the payload's `type`, which the api's OrgEvent does
// not carry and the client's parser requires.
package orgsink

import (
	"context"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/org"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/relay"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/server"
)

// Sink is `server.OrgEventSink` over `relay.OrgPublisher`.
//
// Every method is nil-safe and none of them blocks: the publisher queues and a separate goroutine
// drains, which is what keeps the 2026-08-14 architecture §5's rule -- no synchronous call from
// `cadre-api` to `cadre-relay` on a hot path -- true even of the Redis hop that replaced it. A
// handler that has just committed a membership change hands the decision over and returns.
type Sink struct {
	publisher *relay.OrgPublisher
}

// New wraps a publisher. A nil publisher, or one built with no bus, is a sink that drops -- the
// development deployment with no Redis, which Health reports and `/health` surfaces as
// `checks.orgbus: "disabled"`.
func New(publisher *relay.OrgPublisher) *Sink { return &Sink{publisher: publisher} }

// Org carries a workspace-shaped change to the users entitled to learn about it.
//
// `userIDs` is copied verbatim and never re-derived from the workspace: which users are told is
// itself an authorization decision the handler made, and re-deriving it here would let the two
// disagree -- with this side, the one that reaches sockets, winning.
func (s *Sink) Org(_ context.Context, event server.OrgEvent, userIDs []string) {
	if s == nil {
		return
	}
	s.publisher.Publish(relay.OrgMessage{
		Kind: relay.OrgKindOrg,
		Event: &relay.OrgEvent{
			// The one synthesised field. `server.OrgEvent` omits it because the api's own JSON never
			// carries it; the relay frame's payload is the protocol's `OrgEvent`, whose discriminant
			// this is, and a client rejects the frame without it.
			Type:        "org",
			Change:      event.Change,
			WorkspaceID: event.WorkspaceID,
			ProjectID:   event.ProjectID,
			CheckoutID:  event.CheckoutID,
		},
		UserIDs: userIDs,
	})
}

// Share tells a machine's daemon what role a user holds on it.
//
// Not advisory: issue #103 established that the daemon treats this as authoritative and never
// re-checks with the relay, which is why the public key and display name travel with it -- a daemon
// that received a role and no key would have been told about somebody it has no way to talk to.
func (s *Sink) Share(_ context.Context, share server.MachineShare) {
	if s == nil {
		return
	}
	s.publisher.Publish(relay.OrgMessage{
		Kind: relay.OrgKindShare,
		Share: &relay.MachineShareInfo{
			MachineID:   share.MachineID,
			UserID:      share.UserID,
			Role:        share.Role,
			PublicKey:   share.PublicKey,
			Devices:     toRelayDevices(share.Devices),
			DisplayName: share.DisplayName,
		},
	})
}

// toRelayDevices copies the grantee's live device set across the vocabulary boundary.
//
// The one place `org.DeviceKey` and `relay.DeviceKey` meet, and the reason they are allowed to be
// two declarations: the packages become two binaries and neither may import the other's server
// surface, so a member added to one and not the other stops *this* function compiling rather than
// travelling as a silently dropped field. A nil set copies to nil -- the fan-out never emits for a
// user who has none (see writeWorkspaceMember), so nil here means the caller built the value wrong,
// and inventing an empty slice would hide that behind a well-formed frame.
func toRelayDevices(devices []org.DeviceKey) []relay.DeviceKey {
	if devices == nil {
		return nil
	}
	out := make([]relay.DeviceKey, 0, len(devices))
	for _, device := range devices {
		out = append(out, relay.DeviceKey{DeviceID: device.DeviceID, PublicKey: device.PublicKey})
	}
	return out
}

// ShareRevoked is the retraction half, and it is an event rather than an omission for the reason
// issue #103 gives: a bare delete of the daemon's entry would leave its `?? "collaborator"` fallback
// free to *promote* a revoked observer.
func (s *Sink) ShareRevoked(_ context.Context, machineID, userID string) {
	if s == nil {
		return
	}
	s.publisher.Publish(relay.OrgMessage{
		Kind:    relay.OrgKindShareRevoked,
		Revoked: &relay.ShareRevoked{MachineID: machineID, UserID: userID},
	})
}

// Health is the carrier's state as `/health` needs it. Nil-safe, so the binary can wire the
// reporter before it knows whether a carrier was configured.
func (s *Sink) Health() server.OrgBusHealth {
	if s == nil {
		return server.OrgBusHealth{}
	}
	status := s.publisher.Status()
	return server.OrgBusHealth{Configured: status.Configured, Failing: status.Failing}
}
