package org

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

// UserAvatar is one person's stored profile picture.
//
// A user who has set none is `ErrNotFound` rather than a zero value, so a route cannot serve an
// empty body with a `Content-Type` and an ETag of `""` by forgetting to check. Migration 00010's
// all-or-none constraint is what makes "the trio is set" a single condition rather than three.
type UserAvatar struct {
	Data []byte
	// Mime is the `Content-Type` the bytes were accepted under -- sniffed from the bytes at upload,
	// never taken from what the uploader declared.
	Mime string
	// Version is the hex SHA-256 of Data. Serves as the strong ETag and as the token on
	// `PresenceViewer`, which is what lets the response be cached immutably.
	Version string
}

// UserAvatar reads one person's picture, on the read-only pool.
//
// # Any authenticated caller may read any user's avatar by id
//
// Narrower than `GET /users`, which is a *directory* and is scoped to shared workspaces (§C-6) --
// enumeration is the thing that needed narrowing there. This is a lookup by an id the caller already
// holds, and every route that hands out a user id hands out the display name beside it: a presence
// roster, an @-mention, a share list. Somebody who can name the id can already name the person, so
// serving their face to them is not a disclosure the tenancy boundary was protecting. Stated here
// rather than left implicit, because the alternative -- resolving visibility per avatar -- would put
// a lattice read in front of every `<img>` on the screen.
func (r *Repository) UserAvatar(ctx context.Context, userID string) (UserAvatar, error) {
	var avatar UserAvatar
	var data []byte
	var mime, version sql.NullString
	err := r.reader.QueryRowContext(ctx,
		`SELECT "avatarData", "avatarMime", "avatarVersion" FROM public."User" WHERE "id" = $1`,
		userID).Scan(&data, &mime, &version)
	if errors.Is(err, sql.ErrNoRows) {
		return UserAvatar{}, fmt.Errorf("%w: no user %q", ErrNotFound, userID)
	}
	if err != nil {
		return UserAvatar{}, fmt.Errorf("org: reading the avatar of user %q: %w", userID, err)
	}
	// A user with no picture and a user id nothing matches are the same answer on purpose: the route
	// serves 404 for both, so the response does not report whether an account exists.
	//
	// Empty strings are refused as well as NULL ones, which the all-or-none constraint alone does not
	// cover: a row with bytes and `avatarMime = ''` would otherwise be served with a blank
	// `Content-Type` and an `ETag: ""` that every conditional request matches. Migration 00010 now
	// forbids writing such a row; this is the read that does not depend on having done so.
	if len(data) == 0 || !mime.Valid || !version.Valid || mime.String == "" || version.String == "" {
		return UserAvatar{}, fmt.Errorf("%w: user %q has no avatar", ErrNotFound, userID)
	}
	avatar.Data, avatar.Mime, avatar.Version = data, mime.String, version.String
	return avatar, nil
}
