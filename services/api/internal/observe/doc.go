// Package observe is what both Go binaries share for being operated: structured JSON logs, a
// request id on every HTTP exchange, one access-log line per request, and a Prometheus text
// endpoint (#749).
//
// # Why it exists
//
// The TypeScript relay emitted two pino records per request with an `x-request-id` a bug report
// could quote. The Go services shipped without a successor, so a tester reporting "I could not
// connect at 14:02" left an operator nothing to look at. This package is that successor.
//
// # Request ids
//
// Middleware honours an inbound `X-Request-Id` when it is short and made of safe characters, and
// mints one otherwise. The id is set on the response header before the handler runs -- so it is on
// a 101 upgrade and a 429 alike -- carried in the request context, stamped on every log record
// emitted with that context (see NewLogger), and added as `requestId` to any JSON error body
// (status >= 400). The body field exists because the desktop webview reads the relay
// cross-origin and neither service emits CORS headers, so a response *header* may be invisible to
// the client while the body is not.
//
// # The privacy rule
//
// Written here because this is the package that decides what a request leaves behind:
//
//   - **No request or response body is ever logged.** The relay cannot read transcript content
//     anyway (it is end-to-end encrypted), and the bodies it *can* read are credentials, sealed
//     key material or proof-of-work solutions.
//   - **No query string and no raw path.** The access line carries the ServeMux *pattern*
//     (`/workspaces/{id}` rather than the id), and never `?token=` -- `GET /auth/verify?token=`
//     is a URL this service emails.
//   - **No email address, token, IP address or display name** on any per-request or per-socket
//     line. A principal appears as its kind and a truncated SHA-256 of its id (HashID), which an
//     operator holding a user id can recompute to search, and which says nothing to someone holding
//     only the log. The one place an address is logged is the relay's connection-cap refusal
//     warning (internal/relay/sockets.go): sampled, never per request, and there because telling
//     "one abuser" from "everyone behind one proxy" is what an operator reading it needs. Some
//     older operational lines elsewhere in the relay still carry a raw principal id (an opaque
//     cuid, never an email); the runbook tells an operator to search for both forms.
//   - **Free text is the remaining hazard.** An error message must never interpolate a credential,
//     a DSN or a ciphertext; internal/db.redactError is the pattern.
//
// # Metrics
//
// Hand-rolled Prometheus text exposition (format 0.0.4) rather than client_golang, for the reason
// go.mod gives for every dependency it does not take: counters, histograms and a text writer are a
// few hundred lines, and the official client would add a dozen transitive modules to a binary
// whose `require` block is five lines long. Served on a separate listener (CADRE_METRICS_ADDR)
// that no proxy routes and compose does not publish; see Serve.
package observe
