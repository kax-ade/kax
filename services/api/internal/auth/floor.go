package auth

import (
	"context"
	"fmt"

	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// LifecycleFloor reads §4.3's revocation floor from `authorization_epoch`, the table
// internal/lifecycle already owns.
//
// This is the same revocation rule the relay enforces, applied at the other end. The relay
// derives its floor from `cadre-api`'s outbox stream (`lifecycle-outbox.ts`) because it cannot
// read the table; `cadre-api` reads the table directly, which is both cheaper and exact -- it
// has no consumer lag to account for.
//
// The query is a primary-key lookup on a table that is empty until something is revoked, so
// the cost on the hot path is one index probe that usually misses. The verifier only reaches
// it after the signature and every claim rule have passed, so an anonymous caller cannot turn
// a guarded route into a database amplifier.
type LifecycleFloor struct {
	store *lifecycle.Store
	// reader is the pool to query on. The read-only one in production: nothing here writes,
	// and a floor lookup that could write would be a token check with a side effect.
	reader lifecycle.Querier
}

// NewLifecycleFloor wires the store to a pool.
//
// Both arguments are required rather than defaulted, because every plausible default is wrong:
// a nil store would mean "no revocations" for a deployment that configured one, which is the
// failure mode where revocation silently stops working.
func NewLifecycleFloor(store *lifecycle.Store, reader lifecycle.Querier) *LifecycleFloor {
	if store == nil || reader == nil {
		panic("auth.NewLifecycleFloor: a lifecycle store and a reader are required")
	}
	return &LifecycleFloor{store: store, reader: reader}
}

// FloorFor returns the principal's current epoch, or 0 when it has never been bumped.
//
// The zero is not an error swallowed into a default: lifecycle.Store.CurrentEpoch returns 0
// for a principal with no row, and migration 00002 CHECKs `epoch > 0`, so "no row" and "epoch
// 0" are the same statement -- nothing has been revoked for this principal. A genuine read
// failure comes back as an error and the verifier fails closed on it.
func (f *LifecycleFloor) FloorFor(ctx context.Context, kind tokens.Kind, id string) (int64, error) {
	subject, err := lifecycleSubject(kind, id)
	if err != nil {
		return 0, err
	}
	return f.store.CurrentEpoch(ctx, f.reader, subject)
}

// DeviceFloor is a device's current epoch (#869). See EpochFloor.DeviceFloor.
func (f *LifecycleFloor) DeviceFloor(ctx context.Context, deviceID string) (int64, error) {
	return f.store.CurrentEpoch(ctx, f.reader, lifecycle.Subject{Kind: lifecycle.KindDevice, ID: deviceID})
}

// Suspended reports whether a principal may not be issued a token (#747): a suspended user, or a
// machine whose owner is suspended. On the reader pool, for the mint path that has no write
// transaction (`POST /auth/verify`).
func (f *LifecycleFloor) Suspended(ctx context.Context, kind tokens.Kind, id string) (bool, error) {
	subject, err := lifecycleSubject(kind, id)
	if err != nil {
		return false, err
	}
	return f.store.Suspended(ctx, f.reader, subject.Kind, subject.ID)
}

// lifecycleSubject maps a token principal onto a lifecycle subject.
//
// Written as a switch rather than a string conversion even though the two vocabularies spell
// `user` and `machine` identically today. The conversion would compile for a third token kind
// and produce a lookup against a `principal_kind` the lifecycle package does not recognise --
// which would answer "no floor" for a principal that has one, i.e. a revocation that silently
// does nothing. A new kind should fail here instead.
func lifecycleSubject(kind tokens.Kind, id string) (lifecycle.Subject, error) {
	switch kind {
	case tokens.KindUser:
		return lifecycle.Subject{Kind: lifecycle.KindUser, ID: id}, nil
	case tokens.KindMachine:
		return lifecycle.Subject{Kind: lifecycle.KindMachine, ID: id}, nil
	default:
		return lifecycle.Subject{}, fmt.Errorf("auth: %q is not a principal kind with an epoch", kind)
	}
}
