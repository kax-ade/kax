package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"image"
	// Registered for their side effects: `image.DecodeConfig` dispatches on the decoders in this
	// registry, and without them it answers ErrFormat for the three formats we accept. Config-only
	// decoding, so this reads headers and never allocates a pixel buffer.
	_ "image/jpeg"
	_ "image/png"
	"io"
	"net/http"
	"strconv"
	"strings"

	_ "golang.org/x/image/webp"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/accounts"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/auth"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/org"
)

/*
Profile pictures: two writes on `/auth/avatar` and one read on `/users/{userId}/avatar`.

# Why they are on this binary and not the relay

`public."User"` is identity, and §10.1 gives its *writer* generation to `cadre-api`. The relay reads
that table -- read-only, exactly as it reads `Machine` -- and its RegistryStore doc enumerates the
four tables it may write, `User` deliberately not among them. So the upload lives here, beside the
other `/auth/*` routes, and `/users/{userId}/avatar` joins `GET /users` in org.go's neighbourhood
under the same prefix partition.

The cost of that placement is stated on `Viewer.avatar` in the protocol and is real: this process
holds no client socket, so nothing here can announce a new picture. A watcher keeps drawing the old
one until the *uploader's* relay connection is re-established, because the token a roster carries is
the one captured when that connection joined -- see `userState.avatarVersion` in the relay. The
uploader's own client does not wait: it knows the version it just wrote.

# The bytes are trusted for their content, never for their label

`Content-Type` on the request is ignored. A route that believed it would happily store an HTML
document as `image/png` and then serve it back under a `Content-Type` a browser renders, which on a
same-origin deployment is stored XSS with an upload as its vector. So the mime is *sniffed* from the
leading bytes, and a request whose payload is not one of the three formats is refused whatever it
claims to be.

`image/svg+xml` is absent from that list for the same reason and is worth naming: an SVG is a
document with script in it, not a raster, and no amount of sniffing makes serving one safe.
*/

// maxAvatarBytes caps an upload at 256 KiB.
//
// The client downscales to a 128x128 PNG before it uploads, which lands around 20-40 KB, so this is
// not a limit a person meets by choosing a large photograph -- it is the ceiling that makes the
// worst case a number for a caller that skips the client. Kept in step with the
// `User_avatarData_size` check in migration 00010: the route refuses first, and the constraint is
// what stops a future writer that does not.
const maxAvatarBytes = 256 << 10

// avatarMagic maps a format's leading bytes to the `Content-Type` it is stored under.
//
// WebP's signature is split -- `RIFF????WEBP` -- so it is checked in sniffAvatarMime rather than as
// one prefix here.
var avatarMagic = []struct {
	magic []byte
	mime  string
}{
	{[]byte{0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A}, "image/png"},
	{[]byte{0xFF, 0xD8, 0xFF}, "image/jpeg"},
}

// sniffAvatarMime reports the `Content-Type` these bytes actually are, or "" for anything else.
//
// Deliberately not `http.DetectContentType`: that answers for thirty-odd types and falls back to
// `application/octet-stream` or, worse, `text/html` -- so a caller would have to allow-list its
// answer anyway, and the allow-list is the whole security property. Three formats, checked directly.
func sniffAvatarMime(data []byte) string {
	for _, candidate := range avatarMagic {
		if len(data) >= len(candidate.magic) && string(data[:len(candidate.magic)]) == string(candidate.magic) {
			return candidate.mime
		}
	}
	// `RIFF` + a 4-byte little-endian length + `WEBP`. The length is not validated: this is a format
	// check, not a decoder, and a truncated WebP is a broken image rather than a dangerous one.
	if len(data) >= 12 && string(data[0:4]) == "RIFF" && string(data[8:12]) == "WEBP" {
		return "image/webp"
	}
	return ""
}

// maxAvatarPixels caps the *decoded* size of an upload at 512x512.
//
// The byte cap above bounds the network and the column; it does not bound what a viewer's browser
// does with the bytes. Deflate reaches roughly 1000:1 on a uniform field, so a 256 KiB PNG can
// decode to a quarter of a gigabyte of RGBA -- and it is decoded by *everyone the uploader shares a
// session with*, several at once in the header, to paint a 20px circle. The client downscales to
// 128x128 before it uploads; nothing about that binds a caller who skips the client and PUTs
// straight to the route, which is the whole reason this is checked server-side.
//
// 512 rather than 128 so the rule is a safety ceiling and not a second copy of the client's
// preference: a future client that ships @2x or @4x avatars must not be refused by the relay.
const maxAvatarPixels = 512

// checkAvatarDimensions refuses an image whose header declares more pixels than we will serve.
//
// `DecodeConfig` reads the header only -- it does not allocate the pixel buffer -- so asking the
// question costs nothing like answering it would. It also re-confirms the format: a file whose
// magic says PNG but whose header will not parse is not something to hand to other people's
// browsers, and the sniff above is deliberately only twelve bytes deep.
func checkAvatarDimensions(data []byte) error {
	config, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return errRouteAvatarUnsupported
	}
	if config.Width > maxAvatarPixels || config.Height > maxAvatarPixels {
		return errRouteAvatarTooLarge
	}
	return nil
}

// avatarVersion is the token a client fetches by: hex SHA-256 of the bytes.
//
// Content-addressed rather than a counter, so re-uploading the same file is a no-op for every cache
// in the path. It is not a secret and does not need to be: it names a picture the caller is entitled
// to read, and it is only ever published beside the user id it belongs to.
func avatarVersion(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// errRouteAvatarUnsupported is "these bytes are not a PNG, JPEG or WebP".
//
// Distinct from errRouteBadRequest because the remedy differs and the client says so: a caller
// refused for the body's *size* should send a smaller picture, one refused for its *format* should
// send a different file.
var errRouteAvatarUnsupported = errors.New("unsupported image format")

// errRouteAvatarTooLarge is the "too big" refusal, answered 413 rather than 400.
//
// Two conditions reach it: more than maxAvatarBytes on the wire, and more than maxAvatarPixels once
// decoded. They are one answer because they are one remedy -- send a smaller picture -- and because
// distinguishing them would tell a caller which of our two ceilings they hit.
//
// The one place this package departs from "every refusal is 400", and deliberately: 413 is the
// answer with a documented meaning for exactly this condition. Note the client does *not* branch on
// it yet -- `putAvatar` throws a generic relayFailure and `AccountSettings` renders the message, so
// the reader is told "too large" only as well as that message reads. There is no ADVICE[413] in
// `relay/errors.ts`; an earlier version of this comment claimed there was.
var errRouteAvatarTooLarge = errors.New("avatar is too large")

// registerAvatarRoutes mounts the two writes, or refuses them.
//
// Registered on both branches for registerAccountWrites' reason: 501 must be indistinguishable from
// a deployment that has no write path, and leaving a pattern out would answer 405 instead.
func registerAvatarRoutes(mux *http.ServeMux, routes *AccountRoutes) {
	handlers := &avatarHandlers{routes: routes}
	guarded := func(pattern string, handler http.HandlerFunc) {
		mux.Handle(pattern, routes.Verifier.RequireUser(handler))
	}
	if routes.Writes == nil {
		guarded("PUT /auth/avatar", notServedHere)
		guarded("DELETE /auth/avatar", notServedHere)
		return
	}
	guarded("PUT /auth/avatar", handlers.putAvatar)
	guarded("DELETE /auth/avatar", handlers.deleteAvatar)
}

type avatarHandlers struct {
	routes *AccountRoutes
}

// avatarResponse is what both writes answer: the version a client should now render by.
//
// Empty on a delete, which is how "I have no picture" is spelled everywhere else in this feature --
// the same absence `Viewer.avatar` carries.
type avatarResponse struct {
	Version string `json:"version,omitempty"`
}

// putAvatar stores the caller's own picture.
//
//	auth (401) -> read <=256 KiB (413) -> sniff the format (400) -> UPDATE -> {version}
//
// **The subject is `principal.ID` and there is no route parameter for it.** `PUT /users/{id}/avatar`
// would need an authorization check, and that check would be "is this me", so the path says so
// instead: there is no id to get wrong. An admin setting somebody else's picture is not served here.
//
// The body is read *outside* the write callback and the failure carried in, exactly as
// registerDevice carries its parse error: nothing observable may happen before Writer.Do decides, or
// a pre-cutover caller could tell a real write route from a withdrawn one by feeding it a malformed
// body.
func (h *avatarHandlers) putAvatar(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	data, readErr := readAvatarBody(r)

	var response avatarResponse
	h.write(w, r, func(ctx context.Context, session *accounts.Session) error {
		if readErr != nil {
			return readErr
		}
		mime := sniffAvatarMime(data)
		if mime == "" {
			return errRouteAvatarUnsupported
		}
		// After the sniff, because a decoder should only ever see bytes we have already agreed to
		// accept the format of.
		if err := checkAvatarDimensions(data); err != nil {
			return err
		}
		version := avatarVersion(data)
		if err := session.WriteUserAvatar(ctx, principal.ID, data, mime, version); err != nil {
			return err
		}
		response = avatarResponse{Version: version}
		return nil
	}, func() { writeJSON(w, http.StatusOK, response) })
}

// deleteAvatar clears the caller's picture, reverting them to their initials.
//
// Idempotent and 200 either way; see accounts.Session.DeleteUserAvatar for why it does not report
// whether there was one.
func (h *avatarHandlers) deleteAvatar(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())

	h.write(w, r, func(ctx context.Context, session *accounts.Session) error {
		return session.DeleteUserAvatar(ctx, principal.ID)
	}, func() { writeJSON(w, http.StatusOK, avatarResponse{}) })
}

// readAvatarBody reads at most maxAvatarBytes+1 and refuses at the cap.
//
// `+1` rather than exactly the cap, because reading the cap cannot distinguish "256 KiB exactly" from
// "the first 256 KiB of something larger", and silently storing a truncated image is worse than
// refusing the request.
//
// An empty body takes the unsupported-format refusal rather than a third error: zero bytes are not a
// PNG, and one message for "what you sent is not an image" is one thing for a client to render.
func readAvatarBody(r *http.Request) ([]byte, error) {
	if r.Body == nil {
		return nil, errRouteAvatarUnsupported
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, maxAvatarBytes+1))
	if err != nil {
		return nil, errRouteBadRequest
	}
	if len(data) > maxAvatarBytes {
		return nil, errRouteAvatarTooLarge
	}
	return data, nil
}

// write is accountWriteHandlers.write plus the two avatar sentinels.
//
// A separate switch rather than a shared one because the sentinel set is the difference: putting 413
// into the account writes' switch would make it reachable from seven routes that never produce it.
func (h *avatarHandlers) write(w http.ResponseWriter, r *http.Request,
	fn func(context.Context, *accounts.Session) error, onSuccess func()) {
	err := h.routes.Writes.Do(r.Context(), fn)

	switch {
	case err == nil:
		onSuccess()
	// A vanished subject, the same answer and for the same reason as revokeDevice: the bearer named a
	// user the `User` table no longer has, which is a token that outlived its account rather than a
	// malformed request. Mapped here rather than left to the default so it is a 401 instead of a 500
	// claiming the server broke.
	case errors.Is(err, accounts.ErrNotFound):
		writeUnauthorized(w)
	case errors.Is(err, errRouteAvatarTooLarge):
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": err.Error()})
	case errors.Is(err, errRouteAvatarUnsupported):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	case errors.Is(err, errRouteBadRequest):
		writeBadRequest(w)
	case errors.Is(err, errRouteUnauthorized):
		writeUnauthorized(w)
	default:
		writeInternalError(w)
	}
}

// serveAvatar is `GET /users/{userId}/avatar`, mounted on the org routes for the reader pool.
//
//	auth (401) -> read the row (404) -> If-None-Match (304) -> the bytes
//
// # The caching is the point of the version token, and only when the URL carries it
//
// `immutable` for a year is safe **only if the URL is content-addressed**, and that is the caller's
// half of the bargain: a reader who knows the version from a roster asks for `?v=<version>`, and
// gets a response no cache ever has to revalidate, because a new picture is then a new URL.
//
// A request without that parameter -- or with a stale one -- is the same bytes with `no-cache`
// instead. Sending `immutable` on the bare `/users/{id}/avatar` was a real bug and not a pedantic
// one: a browser that cached it would keep serving last month's face from its own HTTP cache for a
// year, past every in-memory cache the client invalidated, and the one page that reads this route
// without a version is the person's own settings row -- the single surface that must never show a
// picture they have already replaced. Derived from the request rather than trusted to the client, so
// a future caller that forgets the parameter is merely uncached instead of wrong.
//
// `private` rather than `public`: the response is Bearer-authenticated, and a shared cache holding it
// would serve one tenant's bytes from another tenant's request. See org.Repository.UserAvatar for why
// any authenticated caller may read any id, which is a narrower claim than "these bytes are public".
func (h *orgHandlers) serveAvatar(w http.ResponseWriter, r *http.Request) {
	userID := strings.TrimSpace(r.PathValue("userId"))
	if userID == "" {
		writeNotFound(w)
		return
	}
	avatar, err := h.routes.Org.UserAvatar(r.Context(), userID)
	if errors.Is(err, org.ErrNotFound) {
		// The same 404 for "no such user" and "that user has no picture"; UserAvatar collapses them
		// so this route cannot become an account-existence oracle.
		writeNotFound(w)
		return
	}
	if err != nil {
		writeInternalError(w)
		return
	}

	etag := `"` + avatar.Version + `"`
	w.Header().Set("ETag", etag)
	// The version is a cache key and nothing else: it is never used to *select* bytes, so a stale
	// `?v=` serves the current picture rather than 404ing. That is what makes the parameter safe to
	// add to a client without a matching server release, and it is why the freshness below is the
	// only thing it decides.
	if r.URL.Query().Get("v") == avatar.Version {
		w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "private, no-cache")
	}
	// Belt and braces against a sniffing browser: the mime came from the magic bytes, and this says
	// not to second-guess it either.
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if matchesETag(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("Content-Type", avatar.Mime)
	w.Header().Set("Content-Length", strconv.Itoa(len(avatar.Data)))
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	w.WriteHeader(http.StatusOK)
	// Nothing to say to the caller if this fails -- the status line is already sent -- and nothing
	// worth logging: it is almost always a reader who navigated away mid-image.
	_, _ = w.Write(avatar.Data)
}

// matchesETag implements the `If-None-Match` comparison this route needs, and no more.
//
// RFC 9110 allows a comma-separated list and a `W/` weak prefix, and `*` matches anything. Strong
// comparison is correct here because the tag *is* the content hash -- two responses with the same tag
// are byte-identical by construction -- so a weak tag from a caller is compared on its opaque part
// rather than rejected.
func matchesETag(header, etag string) bool {
	header = strings.TrimSpace(header)
	if header == "" {
		return false
	}
	if header == "*" {
		return true
	}
	for _, candidate := range strings.Split(header, ",") {
		candidate = strings.TrimSpace(candidate)
		candidate = strings.TrimPrefix(candidate, "W/")
		if candidate == etag {
			return true
		}
	}
	return false
}
