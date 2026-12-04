package registry

// Who the caller is, what they may do, and the grammar every value out of a URL is held to before
// it reaches a query or an object key.
//
// # Authentication is internal/auth's, unchanged
//
// The bearer is verified by `auth.RequireUserFrom`, which is the same gate `cadre-api` and
// `cadre-relay` stand behind: it parses `Bearer `, verifies the signature, the issuer, the audience
// and the revocation floor, and **refuses a machine token** -- §4.1's rule that a route must never
// have to remember to check the kind. Every write route here is a *person* publishing or
// withdrawing a package, so there is no route in this service that admits the wider gate.
//
// Nothing in this file re-implements any of that. What is here is the part §4.3 adds: which
// authenticated person may act on which id.
//
// # Authorization, and why both refusals are one answer
//
// §4.3: "Refusals are byte-identical across 'no such plugin' and 'not yours'." The two functions
// below therefore return a **bool**, not a reason -- a caller that could tell "the publisher is not
// claimed" from "the publisher is somebody else's" would be holding the very distinction the
// property forbids putting on the wire, and would eventually put it there in a log line, a status
// code or a message. There is one refusal in routes.go (`writeRefusal`) and everything that is not
// permission lands on it.
//
// The cost is real and is worth naming: an owner who mistypes a version gets the same 404 as a
// stranger. That is the trade §4.3 makes, and it is the one internal/server/org_test.go's
// TestTheRefusalsAreByteIdentical makes on forty routes for the same reason -- a caller who can tell
// two refusals apart can enumerate ids.

import (
	"context"
	"regexp"
)

// authority answers §4.3's two authorization questions over the store.
type authority struct{ store *Store }

// mayPublish reports whether userID owns the publisher namespace of pluginID.
//
// The check is on the **publisher**, not on the plugin: a first publish creates the plugin row, so
// there is nothing to own yet, and the namespace is what the id's prefix commits it to. That also
// makes the answer the same before and after a plugin exists, which is what keeps the two refusals
// identical.
//
// An unclaimed namespace, an id with no namespace at all, and a namespace somebody else owns are one
// answer -- see the file header.
func (a authority) mayPublish(ctx context.Context, userID, pluginID string) (bool, error) {
	if userID == "" {
		return false, nil
	}
	name, ok := publisherOf(pluginID)
	if !ok {
		return false, nil
	}
	publisher, err := a.store.FindPublisher(ctx, name)
	if notFound(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if publisher.OwnerUserID == erasedAccount || publisher.OwnerUserID != userID {
		return false, nil
	}
	return accountExists(ctx, a.store.reader, userID)
}

// workflowPublisherOwner resolves the live owner for a verified GitHub workflow. The publisher
// must be claimed by a person who can still act as its owner, and a
// CADRE_REGISTRY_TRUSTED_PUBLISHERS entry must grant it to this repository, ref and workflow.
//
// Requiring the claim is what keeps the mapping from creating a namespace nobody owns. Without it,
// a workflow could publish `cadre.x` into an unclaimed `cadre`, and whoever claimed `cadre` next
// would own -- and could yank -- everything CI had published. One answer for "no such publisher"
// and "not granted", as for mayPublish.
func (a authority) workflowPublisherOwner(ctx context.Context, trusted *TrustedPublishing, id TrustedIdentity, pluginID string) (string, error) {
	if trusted == nil {
		return "", nil
	}
	name, ok := publisherOf(pluginID)
	if !ok || !trusted.Authorizes(id, name) {
		return "", nil
	}
	publisher, err := a.store.FindPublisher(ctx, name)
	if notFound(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if publisher.OwnerUserID == erasedAccount {
		return "", nil
	}
	exists, err := accountExists(ctx, a.store.reader, publisher.OwnerUserID)
	if err != nil || !exists {
		return "", err
	}
	return publisher.OwnerUserID, nil
}

// mayAdminister reports whether userID may yank or unpublish under pluginID: its publisher's owner,
// or an administrator.
//
// The owner is checked first. A user with no row is not an admin -- `IsAdmin`
// fails closed, which is the answer for an account deleted between the token being minted and this
// read.
func (a authority) mayAdminister(ctx context.Context, userID, pluginID string) (bool, error) {
	owner, err := a.mayPublish(ctx, userID, pluginID)
	if err != nil || owner {
		return owner, err
	}
	if userID == "" {
		return false, nil
	}
	return a.store.IsAdmin(ctx, userID)
}

// ---------------------------------------------------------------------------------------------
// The grammars
// ---------------------------------------------------------------------------------------------

// The patterns `PluginId`, `PluginVersion` and the publisher half of an id keep, transcribed from
// `packages/protocol/src/plugins.ts` (lines 20 and 31-35).
//
// # Why a route validates what a schema already will
//
// The manifest inside a published archive is checked against the emitted artifact
// (`ValidateManifest`), and that is the authority on what a manifest may say. It is not the
// authority on what a **URL** may say, and these values come out of a URL:
//
//   - `{id}` and `{version}` are bound into SQL parameters, which is safe, and into an S3 object
//     key, which is not safe by itself -- a `/` or a `..` there addresses another plugin's prefix.
//     `http.ServeMux` unescapes a path segment before `PathValue` returns it, so `%2f` arrives as a
//     separator unless something refuses it. These patterns are that something.
//   - Every read route builds a query from them before any manifest exists to check.
//
// Anchored, and with no `(?s)`-style multiline surprise: Go's `^`/`$` match at line boundaries only
// under the `m` flag, which is off, so `regexp.MatchString` on `acme.widgets\n../etc` is false.
var (
	// pluginID is `PluginId`: one or two dot-separated segments of lower-case alphanumerics and
	// dashes, each starting with an alphanumeric and at most 64 characters.
	pluginID = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}(?:\.[a-z0-9][a-z0-9-]{0,63})?$`)

	// publisherName is one such segment: the half of an id before the dot, which is what
	// `POST /publishers` claims. Held to the *same* grammar rather than a looser one, because the
	// name becomes the prefix of every id it owns -- a name `PluginId` cannot spell would be a
	// namespace nothing could be published under.
	publisherName = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

	// pluginVersion is `PluginVersion`: semver with an optional prerelease and **no build
	// metadata**. Not the general semver grammar, and the difference is the protocol's own decision
	// (plugins.ts:22-30): the Rust `semver` crate the daemon compares with refuses leading zeros, and
	// a version zod admits that Rust cannot parse would be a package the Store lists and no daemon
	// can load.
	pluginVersion = regexp.MustCompile(
		`^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)` +
			`(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)` +
			`(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$`)
)

// maxVersionLength is `PluginVersion`'s `.max(64)`. Applied separately because the pattern's
// prerelease tail is otherwise open-ended, which is the reason zod bounds it there too.
const maxVersionLength = 64

func validPluginID(value string) bool { return pluginID.MatchString(value) }

func validPluginVersion(value string) bool {
	return len(value) <= maxVersionLength && pluginVersion.MatchString(value)
}

func validPublisherName(value string) bool { return publisherName.MatchString(value) }
