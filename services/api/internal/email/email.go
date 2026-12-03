// Package email is `cadre-api`'s outbound mail, and it is a transcription of
// `packages/relay/src/email.ts` rather than a fresh design.
//
// # Why it exists
//
// One route needs it: `POST /auth/register` in a deployment with
// `REQUIRE_EMAIL_VERIFICATION=true`, which mails a confirmation link. Before this package that
// route was *withdrawn* here — 501, the same answer as any route this service does not serve —
// because the alternatives were to create verified accounts in a verifying deployment (a security
// regression smuggled in by a routing change) or unverifiable ones (an account nobody can ever
// log into). With a transport, the route can do the true thing instead.
//
// # Two implementations, and the console one is the default
//
// Exactly as the relay: {@link ConsoleTransport} logs the message and {@link SMTPTransport}
// delivers it, and a deployment that has configured no mail at all gets the console one and
// **starts**. That default is load-bearing in both directions:
//
//   - a service that refused to boot without SMTP would take the JWKS, `/health` and the recovery
//     routes down to complain about a register route it may not even be routed;
//   - a service that quietly dropped the message would leave a user waiting forever for a link
//     that was never sent and never recorded.
//
// So the fallback is *loud*. The line format is the relay's, character for character, because a
// verification link that appears in one service's logs and not the other's is a support problem
// somebody hits at 2am — and `EMAIL_TRANSPORT=console` in a verifying deployment is a supported
// configuration (see internal/config, which requires the variable to be *stated* in that mode
// precisely so nobody arrives there by default).
//
// # Stdlib SMTP, no dependency
//
// `net/smtp` is frozen but complete for this: EHLO, STARTTLS, AUTH and DATA. What it does not
// give is the *message*, so this package renders RFC 5322 itself — see renderMessage, where each
// header is there for a stated reason rather than by imitation.
package email

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net"
	"net/mail"
	"net/smtp"
	"net/textproto"
	"net/url"
	"strings"
	"time"
)

// Message is `EmailMessage` (email.ts): one message to one recipient.
//
// One recipient, not a list, because that is the interface the relay exposes and every caller
// either side of the cutover sends exactly one. A `[]string` here would be a fan-out nothing
// needs and a bcc leak waiting to be written.
type Message struct {
	To      string
	Subject string
	Text    string
	// HTML is optional. Empty means the message is text only, which is what the verification
	// mail sends; a non-empty value produces a `multipart/alternative` with the text part first.
	HTML string
}

// Transport is `EmailTransport`.
//
// `context.Context` is the one deliberate addition to the relay's shape: an SMTP send is a
// network round trip to a third party, and the relay's `Promise<void>` has no way to bound it.
// The caller's request context bounds it here.
type Transport interface {
	Send(ctx context.Context, message Message) error
}

// ConsoleTransport prints the message instead of sending it. The default, and the fallback for
// any deployment that has configured no mail.
//
// # The line, and why it is copied to the character
//
// `[email:console] to=<addr> subject=<json> text=<json>` — `to` bare, the other two JSON-quoted,
// which is what `email.ts` produces. An operator grepping `email:console` across both services
// during a cutover must find the same shape from either, and a verification link that is
// formatted differently in the two logs is a link somebody's log query misses.
//
// JSON quoting matters beyond cosmetics: the text is a URL with a token in it, and an unquoted
// newline in a `subject` would put the rest of the message on its own log line where it reads as
// a separate record.
//
// # This writes a live credential to the log, on purpose
//
// Stated rather than left to be discovered, because it is exactly what it looks like: the body of
// a verification mail is `…/verify?token=<raw token>`, and anyone who can read this log can
// redeem that link for the next 24 hours and confirm somebody else's address. It is the relay's
// behaviour and it is the *point* of a transport whose job is to print the mail — a version that
// redacted the token would be a console transport that cannot be used to complete a signup, which
// is the only reason to run one.
//
// What keeps it from being an accident is upstream: `internal/config` refuses to start a
// deployment with `REQUIRE_EMAIL_VERIFICATION=true` unless `EMAIL_TRANSPORT` is *stated*, so
// nobody reaches console-mode verification by defaulting into it. Choosing `console` there is
// choosing this.
type ConsoleTransport struct {
	// Log receives one formatted line. Nil means the standard logger, which is where
	// `cadre-api` sends everything else.
	Log func(line string)
}

// NewConsoleTransport writes to `logger`, or to the standard logger when it is nil.
func NewConsoleTransport(logger *log.Logger) *ConsoleTransport {
	if logger == nil {
		return &ConsoleTransport{}
	}
	return &ConsoleTransport{Log: func(line string) { logger.Print(line) }}
}

func (t *ConsoleTransport) Send(_ context.Context, message Message) error {
	line := fmt.Sprintf("[email:console] to=%s subject=%s text=%s",
		message.To, jsonString(message.Subject), jsonString(message.Text))
	if t.Log != nil {
		t.Log(line)
		return nil
	}
	log.Print(line)
	return nil
}

// jsonString is `JSON.stringify` for a string.
//
// `encoding/json` rather than `strconv.Quote`, which is close but not the same: Go's quoting
// escapes with `\x` and `\u` on different boundaries than JavaScript's. HTML escaping is turned
// **off** — `json.Marshal` would otherwise render `&` as `&`, and the one string that goes
// through here is a URL, where a mangled query separator is a link that does not work when
// somebody pastes it out of the log.
func jsonString(value string) string {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		// Unreachable: a Go string always marshals. Quoted rather than dropped so a caller can
		// still see what was being sent.
		return fmt.Sprintf("%q", value)
	}
	return strings.TrimRight(buffer.String(), "\n")
}

// SMTPConfig is `SmtpConfig` plus the two bounds the relay's transport does not express.
type SMTPConfig struct {
	// URL is `smtp://` (opportunistic STARTTLS) or `smtps://` (implicit TLS), with optional
	// `user:password@`. Validated by internal/config before it reaches here.
	URL string
	// From is `EMAIL_FROM`, either bare (`a@b.co`) or with a display name (`CADRE <a@b.co>`).
	From string
	// Timeout bounds one whole send: dial, handshake, and the SMTP conversation. Zero means
	// DefaultTimeout. A caller's context still applies and whichever is shorter wins.
	Timeout time.Duration
}

// DefaultTimeout bounds an SMTP send that nothing else bounds.
//
// A mail server that accepts a connection and then stops talking is the failure this exists for:
// `net/smtp` sets no deadlines at all, so without one, a send inherits only the caller's context
// — and the register route's send happens *after* its transaction has committed, so a hung
// server would hold a request goroutine open with nothing to roll back.
const DefaultTimeout = 30 * time.Second

// Default ports, matching nodemailer's, which is what the relay uses. `smtps` is implicit TLS on
// 465 and `smtp` is submission on 587; neither is 25, because nothing here is an MTA relaying
// between servers.
const (
	defaultSMTPPort  = "587"
	defaultSMTPSPort = "465"
)

// SMTPTransport delivers over SMTP. Built once at startup; safe for concurrent use, since it
// holds no connection between sends.
type SMTPTransport struct {
	addr        string // host:port
	host        string // for TLS ServerName and EHLO
	implicitTLS bool
	auth        smtp.Auth
	// from is the header value as configured, envelopeFrom the bare address SMTP wants.
	from         string
	envelopeFrom string
	timeout      time.Duration
	// now and messageID are seams: a rendered message otherwise carries a clock and 16 random
	// bytes, and a test cannot compare bytes with either in them.
	now       func() time.Time
	messageID func() (string, error)
}

// NewSMTPTransport parses the URL and resolves the sender, or fails.
//
// Fails rather than deferring to the first send, because this is built at boot from configuration
// and a mail server that is only discovered to be unreachable-by-typo when the first user
// registers is the class of defect internal/config exists to remove.
func NewSMTPTransport(config SMTPConfig) (*SMTPTransport, error) {
	parsed, err := url.Parse(config.URL)
	if err != nil {
		// The URL can carry a password, so neither it nor the parser's message (which quotes it)
		// is repeated.
		return nil, errors.New("email: SMTP_URL is not a parseable URL (value not shown)")
	}
	implicitTLS := false
	switch parsed.Scheme {
	case "smtp":
	case "smtps":
		implicitTLS = true
	default:
		return nil, fmt.Errorf("email: SMTP_URL has scheme %q, want smtp:// or smtps://", parsed.Scheme)
	}
	host := parsed.Hostname()
	if host == "" {
		return nil, errors.New("email: SMTP_URL names no host (value not shown)")
	}
	port := parsed.Port()
	if port == "" {
		port = defaultSMTPPort
		if implicitTLS {
			port = defaultSMTPSPort
		}
	}

	// The envelope sender is the bare address; the header keeps the display name. `MAIL FROM:
	// <CADRE <a@b.co>>` is not a thing, and a server that accepted it would bounce the message
	// later rather than refuse it now.
	address, err := mail.ParseAddress(config.From)
	if err != nil {
		return nil, fmt.Errorf("email: EMAIL_FROM=%q is not an address net/mail can parse: %w", config.From, err)
	}

	var auth smtp.Auth
	if parsed.User != nil {
		password, _ := parsed.User.Password()
		// PLAIN, and `net/smtp` refuses to send it over a connection that is neither TLS nor
		// localhost — which is the property that stops a `smtp://` URL with credentials from
		// leaking them to a server that declined to offer STARTTLS.
		auth = smtp.PlainAuth("", parsed.User.Username(), password, host)
	}

	timeout := config.Timeout
	if timeout <= 0 {
		timeout = DefaultTimeout
	}
	return &SMTPTransport{
		addr:         net.JoinHostPort(host, port),
		host:         host,
		implicitTLS:  implicitTLS,
		auth:         auth,
		from:         config.From,
		envelopeFrom: address.Address,
		timeout:      timeout,
		now:          time.Now,
		messageID:    randomMessageID,
	}, nil
}

// Send delivers one message.
//
// The conversation is the ordinary one and the order is not negotiable: STARTTLS before AUTH, or
// the credential goes over the wire in the clear. `net/smtp` will refuse PLAIN on an unencrypted
// non-localhost connection anyway; doing it in the right order means that refusal is a
// belt-and-braces check rather than the only thing standing there.
func (t *SMTPTransport) Send(ctx context.Context, message Message) error {
	if message.To == "" {
		return errors.New("email: no recipient")
	}
	body, err := t.renderMessage(message)
	if err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(ctx, t.timeout)
	defer cancel()

	conn, err := t.dial(ctx)
	if err != nil {
		return fmt.Errorf("email: cannot reach the SMTP server at %s: %w", t.addr, err)
	}
	// A deadline as well as the context: `net/smtp` takes no context at all, so without this the
	// conversation *after* the dial is unbounded. Derived from the context so the two cannot
	// disagree.
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	defer context.AfterFunc(ctx, func() { _ = conn.Close() })()

	client, err := smtp.NewClient(conn, t.host)
	if err != nil {
		_ = conn.Close()
		return fmt.Errorf("email: SMTP greeting failed: %w", err)
	}
	// Close, not Quit: Quit is attempted at the end of the happy path and this is what releases
	// the socket on every other path.
	defer func() { _ = client.Close() }()

	if !t.implicitTLS {
		if ok, _ := client.Extension("STARTTLS"); ok {
			if err := client.StartTLS(&tls.Config{ServerName: t.host, MinVersion: tls.VersionTLS12}); err != nil {
				return fmt.Errorf("email: STARTTLS failed: %w", err)
			}
		}
	}
	if t.auth != nil {
		// Configured credentials and a server that does not offer AUTH is a **refusal**, not a
		// branch to skip. Raised in review, and the first version did skip it: the message went
		// out unauthenticated while the deployment believed it was authenticating, which is the
		// class of misconfiguration that looks healthy right up until somebody reads a header.
		//
		// It cannot be a boot-time check, because whether a server offers AUTH is not knowable
		// until the EHLO -- and it is deliberately not silently downgraded, for the same reason
		// `net/smtp` refuses to send PLAIN over an unencrypted connection: a credential that is
		// configured must be used or the send must fail.
		if ok, _ := client.Extension("AUTH"); !ok {
			return fmt.Errorf("email: SMTP_URL carries credentials but %s offers no AUTH extension "+
				"after EHLO%s. Refusing to send unauthenticated mail through a server this "+
				"deployment believes it authenticates to: either drop the credentials from "+
				"SMTP_URL or fix the server", t.addr, starttlsHint(t.implicitTLS))
		}
		if err := client.Auth(t.auth); err != nil {
			// The error can quote the server's response but never the password.
			return fmt.Errorf("email: SMTP authentication failed: %w", err)
		}
	}
	if err := client.Mail(t.envelopeFrom); err != nil {
		return fmt.Errorf("email: MAIL FROM refused: %w", err)
	}
	if err := client.Rcpt(message.To); err != nil {
		// The recipient is in the error because a rejected recipient is the one SMTP failure an
		// operator can act on, and the address is already in the log line the console transport
		// would have written.
		return fmt.Errorf("email: RCPT TO %q refused: %w", message.To, err)
	}
	writer, err := client.Data()
	if err != nil {
		return fmt.Errorf("email: DATA refused: %w", err)
	}
	if _, err := writer.Write(body); err != nil {
		_ = writer.Close()
		return fmt.Errorf("email: writing the message failed: %w", err)
	}
	// The close is the terminating `.`, and its error is the server's *accept or reject* of the
	// whole message. Ignoring it would report a delivery the server refused.
	if err := writer.Close(); err != nil {
		return fmt.Errorf("email: the server rejected the message: %w", err)
	}
	return client.Quit()
}

func (t *SMTPTransport) dial(ctx context.Context) (net.Conn, error) {
	dialer := &net.Dialer{}
	if t.implicitTLS {
		tlsDialer := &tls.Dialer{
			NetDialer: dialer,
			Config:    &tls.Config{ServerName: t.host, MinVersion: tls.VersionTLS12},
		}
		return tlsDialer.DialContext(ctx, "tcp", t.addr)
	}
	return dialer.DialContext(ctx, "tcp", t.addr)
}

// renderMessage produces the RFC 5322 message `net/smtp` will not.
//
// Every header below is here for a reason, because the alternative to stating them is a message
// that is technically valid and lands in spam:
//
//   - `Date` and `Message-ID` are what a filter scores hardest on when they are missing. Neither
//     is required by SMTP; both are effectively required by the recipient.
//   - `Subject` goes through RFC 2047 encoding, which leaves ASCII untouched. A raw non-ASCII
//     subject is an 8-bit header, which a server may reject outright.
//   - `Content-Transfer-Encoding: quoted-printable` rather than `8bit`, which needs the server to
//     advertise 8BITMIME, or `base64`, which would make the body unreadable to anyone looking at
//     a raw message. QP also handles the 998-octet line limit, which a long verification URL can
//     otherwise cross.
//
// CRLF throughout: `textproto.DotWriter` (which `client.Data()` returns) converts bare newlines
// and does the dot-stuffing, but the headers are assembled here and a bare LF in a header is the
// kind of thing that works against one server and not the next.
//
// # Why the headers are a slice and not a `textproto.MIMEHeader`
//
// Two reasons, and the first was found by a test rather than reasoned about. `MIMEHeader.Set`
// **canonicalises the key**, which turns `Message-ID` into `Message-Id` and `MIME-Version` into
// `Mime-Version`. Both are legal -- header names are case-insensitive -- and both are also the
// spelling no other mailer emits, which is exactly the kind of small oddity a spam filter scores.
// Second, a map has no order: the message would have to be sorted to be reproducible, and
// alphabetical order is not the order a message is conventionally written in. A slice gives the
// canonical spelling and the canonical order, and is byte-stable for free.
func (t *SMTPTransport) renderMessage(message Message) ([]byte, error) {
	messageID, err := t.messageID()
	if err != nil {
		return nil, err
	}
	headers := []header{
		{"From", t.from},
		{"To", message.To},
		{"Subject", mime.QEncoding.Encode("utf-8", message.Subject)},
		{"Date", t.now().Format(time.RFC1123Z)},
		{"Message-ID", "<" + messageID + "@" + domainOf(t.envelopeFrom) + ">"},
		{"MIME-Version", "1.0"},
	}

	var body bytes.Buffer
	if message.HTML == "" {
		headers = append(headers,
			header{"Content-Type", `text/plain; charset="utf-8"`},
			header{"Content-Transfer-Encoding", "quoted-printable"})
		if err := writeQuotedPrintable(&body, message.Text); err != nil {
			return nil, err
		}
	} else {
		// `multipart/alternative`, text part first: the parts are in increasing order of
		// preference, so a client that renders HTML takes the last one and a plain-text client
		// takes the first. Reversing them is how an HTML-capable client ends up showing the
		// plain-text fallback.
		writer := multipart.NewWriter(&body)
		headers = append(headers,
			header{"Content-Type", `multipart/alternative; boundary="` + writer.Boundary() + `"`})
		for _, part := range []struct{ contentType, content string }{
			{`text/plain; charset="utf-8"`, message.Text},
			{`text/html; charset="utf-8"`, message.HTML},
		} {
			// A `MIMEHeader` is fine *here*: `Content-Type` and `Content-Transfer-Encoding` are
			// already their own canonical form, and `CreatePart` takes nothing else.
			partHeaders := textproto.MIMEHeader{}
			partHeaders.Set("Content-Type", part.contentType)
			partHeaders.Set("Content-Transfer-Encoding", "quoted-printable")
			partWriter, err := writer.CreatePart(partHeaders)
			if err != nil {
				return nil, fmt.Errorf("email: building the message: %w", err)
			}
			if err := writeQuotedPrintable(partWriter, part.content); err != nil {
				return nil, err
			}
		}
		if err := writer.Close(); err != nil {
			return nil, fmt.Errorf("email: closing the message: %w", err)
		}
	}

	var rendered bytes.Buffer
	for _, h := range headers {
		// A header value carrying a CR or LF is header injection: everything after it is read as
		// its own header, or as the body. Every value here is a constant, a config-validated
		// address or RFC 2047 output, with one exception -- `To` is an address a stranger typed
		// into a registration form -- so it is checked rather than assumed.
		//
		// Refused, not sanitised. Stripping the newline turns
		// `victim@example.com<CRLF>Bcc: attacker@example.com` into one nonsense address, which is
		// a message the server rejects at RCPT and an operator has to decode from an SMTP error.
		// Refusing says what happened, and there is no legitimate message this loses.
		if err := checkHeaderValue(h.name, h.value); err != nil {
			return nil, err
		}
		rendered.WriteString(h.name + ": " + h.value + CRLF)
	}
	rendered.WriteString(CRLF)
	rendered.Write(body.Bytes())
	return rendered.Bytes(), nil
}

// CRLF is the line ending every part of a message uses. Named so a bare newline cannot be typed
// by accident into a header block, where some servers accept it and others truncate the message.
const CRLF = "\r\n"

// ErrHeaderInjection reports a header value carrying a line break.
var ErrHeaderInjection = errors.New("email: a header value contains a line break")

func checkHeaderValue(name, value string) error {
	if strings.ContainsAny(value, "\r\n") {
		// The value is not quoted into the error: it is the thing being refused and it may be a
		// crafted string aimed at whatever reads the log.
		return fmt.Errorf("%w: %s (value not shown)", ErrHeaderInjection, name)
	}
	return nil
}

// header is one rendered header line, in the order it is written.
type header struct {
	name  string
	value string
}

func writeQuotedPrintable(destination io.Writer, content string) error {
	encoder := quotedprintable.NewWriter(destination)
	if _, err := encoder.Write([]byte(content)); err != nil {
		return fmt.Errorf("email: encoding the message body: %w", err)
	}
	if err := encoder.Close(); err != nil {
		return fmt.Errorf("email: encoding the message body: %w", err)
	}
	return nil
}

// domainOf is the right-hand side of an address, for the Message-ID.
//
// A Message-ID's domain should be one the sender controls, which the From domain is. Falls back
// to `cadre-api.invalid` — a reserved TLD that can never resolve — rather than to a plausible
// name, because an ID claiming a domain somebody else owns is worse than one that is obviously
// synthetic. Unreachable in practice: the address parsed.
func domainOf(address string) string {
	if at := strings.LastIndex(address, "@"); at >= 0 && at+1 < len(address) {
		return address[at+1:]
	}
	return "cadre-api.invalid"
}

func randomMessageID() (string, error) {
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("email: cannot mint a Message-ID: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

// starttlsHint names the most common cause of a missing AUTH extension, which is not a missing
// AUTH extension: many servers advertise it only *after* STARTTLS, so a connection that failed to
// upgrade sees the pre-TLS capability list.
func starttlsHint(implicitTLS bool) string {
	if implicitTLS {
		return ""
	}
	return " (many servers advertise AUTH only after STARTTLS, so check that the server offered " +
		"STARTTLS at all -- or use smtps:// for implicit TLS)"
}
