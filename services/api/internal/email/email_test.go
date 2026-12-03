package email

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"mime/quotedprintable"
	"net"
	"strings"
	"sync"
	"testing"
	"time"
)

/*
Two implementations, two kinds of test.

The console one is compared against the relay's line *character for character*, because that is
its whole contract: it is the transport a deployment gets by default, and the only place a
verification link exists when it is in use.

The SMTP one is tested against a real socket speaking real SMTP, not against a mock of
`net/smtp`. What can go wrong here is the *conversation* and the *message* -- an AUTH before
STARTTLS, a bare LF in a header, a `MAIL FROM` carrying a display name, a body that was never
terminated -- and none of those are visible to a fake that only records method calls.
*/

// --- the console transport ---------------------------------------------------------------------

// The line `email.ts` produces, for the same message. Typed out rather than derived, because a
// helper shared between the assertion and the implementation would agree with itself.
func TestConsoleTransportWritesTheRelaysLine(t *testing.T) {
	var lines []string
	transport := &ConsoleTransport{Log: func(line string) { lines = append(lines, line) }}

	err := transport.Send(context.Background(), Message{
		To:      "a@b.co",
		Subject: "Verify your email",
		Text:    "https://cadre.example/verify?token=abc123",
	})
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	want := `[email:console] to=a@b.co subject="Verify your email" text="https://cadre.example/verify?token=abc123"`
	if len(lines) != 1 || lines[0] != want {
		t.Errorf("logged %q\n want %q", lines, want)
	}
}

// The characters that make the two implementations disagree if either is careless.
//
// `&` is the one that matters and it is not hypothetical: `json.Marshal` HTML-escapes it into
// `&` by default, so a verification URL with two query parameters would be logged as a link
// that does not work when it is pasted out of the log. `JSON.stringify` does not do that.
func TestConsoleTransportQuotesLikeJSONStringify(t *testing.T) {
	var line string
	transport := &ConsoleTransport{Log: func(l string) { line = l }}
	if err := transport.Send(context.Background(), Message{
		To:      "a@b.co",
		Subject: "Ver\"ify\" & <verify>",
		Text:    "line one\nline two\ttabbed & 密码",
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}

	// JSON.stringify('Ver"ify" & <verify>')            === '"Ver\\"ify\\" & <verify>"'
	// JSON.stringify('line one\nline two\ttabbed & 密码') === '"line one\\nline two\\ttabbed & 密码"'
	want := "[email:console] to=a@b.co " +
		`subject="Ver\"ify\" & <verify>" ` +
		`text="line one\nline two\ttabbed & 密码"`
	if line != want {
		t.Errorf("logged %q\n want %q", line, want)
	}
	// Stated separately because it is the specific regression: a link is one string on one line.
	if strings.Contains(line, "\n") {
		t.Error("the line contains a raw newline, so a log reader sees two records for one message")
	}
	// `json.Marshal` escapes `&` to `&` unless HTML escaping is turned off, and
	// `JSON.stringify` does not. A verification URL logged that way is not clickable.
	if strings.Contains(line, "u0026") {
		t.Error("`&` was HTML-escaped; a verification URL logged this way is not clickable")
	}
}

// The fallback has to be reachable without wiring: a nil logger must not panic, because the one
// deployment that hits this path is the one that configured nothing.
func TestConsoleTransportWorksWithNoLoggerConfigured(t *testing.T) {
	if err := NewConsoleTransport(nil).Send(context.Background(), Message{To: "a@b.co"}); err != nil {
		t.Fatalf("Send with no logger: %v", err)
	}
}

// --- the SMTP transport --------------------------------------------------------------------------

// fakeSMTP is a minimal SMTP server: enough of RFC 5321 for `net/smtp` to complete a session, and
// nothing more. It records the conversation and the message body so a test can assert on both.
type fakeSMTP struct {
	listener net.Listener
	// extensions are the EHLO capability lines, without the `250-` prefix. Varying them is how
	// the AUTH and STARTTLS branches are reached.
	extensions []string
	// rejectAt, when non-empty, makes the server answer 550 to the first command with that
	// prefix -- the failure paths that must not be reported as a delivery.
	rejectAt string
	// rejectMessage answers the terminating dot with 554 instead of 250: the server took the
	// whole message and then refused it, which is the rejection a careless client reports as a
	// successful send.
	rejectMessage bool

	mu       sync.Mutex
	commands []string
	body     string
	done     chan struct{}
}

func startFakeSMTP(t *testing.T, extensions []string, rejectAt string) *fakeSMTP {
	return startFakeSMTPServer(t, extensions, rejectAt, false)
}

func startFakeSMTPServer(t *testing.T, extensions []string, rejectAt string, rejectMessage bool) *fakeSMTP {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	server := &fakeSMTP{
		listener: listener, extensions: extensions, rejectAt: rejectAt,
		rejectMessage: rejectMessage, done: make(chan struct{}),
	}
	t.Cleanup(func() { _ = listener.Close() })
	go server.serve()
	return server
}

func (s *fakeSMTP) url(user, password string) string {
	if user == "" {
		return "smtp://" + s.listener.Addr().String()
	}
	return fmt.Sprintf("smtp://%s:%s@%s", user, password, s.listener.Addr().String())
}

func (s *fakeSMTP) serve() {
	defer close(s.done)
	conn, err := s.listener.Accept()
	if err != nil {
		return
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(30 * time.Second))

	reader := bufio.NewReader(conn)
	write := func(line string) { _, _ = io.WriteString(conn, line+"\r\n") }
	write("220 fake.smtp ESMTP")

	inData := false
	var body strings.Builder
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return
		}
		line = strings.TrimRight(line, "\r\n")

		if inData {
			if line == "." {
				inData = false
				s.mu.Lock()
				s.body = body.String()
				s.mu.Unlock()
				if s.rejectMessage {
					write("554 5.7.1 message refused by the test")
					continue
				}
				write("250 2.0.0 Ok: queued")
				continue
			}
			// Undo the dot-stuffing `textproto.DotWriter` applies, so the recorded body is the
			// message as written.
			body.WriteString(strings.TrimPrefix(line, ".") + "\r\n")
			continue
		}

		s.mu.Lock()
		s.commands = append(s.commands, line)
		s.mu.Unlock()

		if s.rejectAt != "" && strings.HasPrefix(strings.ToUpper(line), s.rejectAt) {
			write("550 5.0.0 refused by the test")
			continue
		}
		switch upper := strings.ToUpper(line); {
		case strings.HasPrefix(upper, "EHLO"):
			write("250-fake.smtp")
			for i, extension := range s.extensions {
				if i == len(s.extensions)-1 {
					write("250 " + extension)
				} else {
					write("250-" + extension)
				}
			}
			if len(s.extensions) == 0 {
				write("250 HELP")
			}
		case strings.HasPrefix(upper, "AUTH"):
			write("235 2.7.0 Authentication successful")
		case strings.HasPrefix(upper, "MAIL FROM"), strings.HasPrefix(upper, "RCPT TO"):
			write("250 2.1.0 Ok")
		case upper == "DATA":
			inData = true
			write("354 End data with <CR><LF>.<CR><LF>")
		case upper == "QUIT":
			write("221 2.0.0 Bye")
			return
		default:
			write("250 2.0.0 Ok")
		}
	}
}

func (s *fakeSMTP) transcript(t *testing.T) ([]string, string) {
	t.Helper()
	select {
	case <-s.done:
	case <-time.After(10 * time.Second):
		t.Fatal("the fake SMTP server never finished a session")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.commands...), s.body
}

// A deterministic transport: the clock and the Message-ID are pinned so the rendered bytes can be
// compared exactly rather than pattern-matched.
func pinned(t *testing.T, transport *SMTPTransport) *SMTPTransport {
	t.Helper()
	transport.now = func() time.Time { return time.Date(2026, 8, 15, 12, 0, 0, 0, time.UTC) }
	transport.messageID = func() (string, error) { return "fixed-message-id", nil }
	return transport
}

func TestSMTPTransportSendsAnRFC5322Message(t *testing.T) {
	server := startFakeSMTP(t, nil, "")
	transport, err := NewSMTPTransport(SMTPConfig{URL: server.url("", ""), From: "CADRE <cadre@relay.example>"})
	if err != nil {
		t.Fatalf("NewSMTPTransport: %v", err)
	}
	pinned(t, transport)

	link := "https://cadre.example/verify?token=abc123"
	if err := transport.Send(context.Background(), Message{
		To: "user@example.com", Subject: "Verify your email", Text: link,
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	commands, body := server.transcript(t)

	// The envelope carries the *bare* address. `MAIL FROM:<CADRE <cadre@relay.example>>` is not a
	// thing, and a server that took it would bounce the message later instead of refusing it now.
	if !containsPrefix(commands, "MAIL FROM:<cadre@relay.example>") {
		t.Errorf("no `MAIL FROM:<cadre@relay.example>` in the conversation: %q", commands)
	}
	if !containsPrefix(commands, "RCPT TO:<user@example.com>") {
		t.Errorf("no `RCPT TO:<user@example.com>` in the conversation: %q", commands)
	}

	// The header keeps the display name; the two are not the same field and this is the one place
	// the difference is visible.
	for _, header := range []string{
		"From: CADRE <cadre@relay.example>\r\n",
		"To: user@example.com\r\n",
		"Subject: Verify your email\r\n",
		"Date: Sat, 15 Aug 2026 12:00:00 +0000\r\n",
		"Message-ID: <fixed-message-id@relay.example>\r\n",
		"MIME-Version: 1.0\r\n",
		"Content-Type: text/plain; charset=\"utf-8\"\r\n",
		"Content-Transfer-Encoding: quoted-printable\r\n",
	} {
		if !strings.Contains(body, header) {
			t.Errorf("the message is missing the header %q\n---\n%s", header, body)
		}
	}
	// Headers end with a blank line, then the body. A message with no separator is one long
	// header block and renders as nothing.
	headers, text, found := strings.Cut(body, "\r\n\r\n")
	if !found {
		t.Fatalf("the message has no header/body separator:\n%s", body)
	}
	if strings.Contains(strings.ReplaceAll(headers, "\r\n", ""), "\n") {
		t.Error("a header contains a bare LF; some servers reject the message and others truncate it")
	}
	decoded, err := io.ReadAll(quotedprintable.NewReader(strings.NewReader(text)))
	if err != nil {
		t.Fatalf("the body is not decodable quoted-printable: %v", err)
	}
	if strings.TrimSpace(string(decoded)) != link {
		t.Errorf("body decodes to %q, want the verification link %q", strings.TrimSpace(string(decoded)), link)
	}
}

// The rendered bytes must not depend on map iteration order, or a wire-level assertion flakes and
// a DKIM signature added by a proxy in front of this becomes unstable.
func TestSMTPTransportRendersTheSameBytesEveryTime(t *testing.T) {
	transport, err := NewSMTPTransport(SMTPConfig{URL: "smtp://mail.example:587", From: "cadre@relay.example"})
	if err != nil {
		t.Fatalf("NewSMTPTransport: %v", err)
	}
	pinned(t, transport)

	message := Message{To: "user@example.com", Subject: "Verify your email", Text: "link"}
	first, err := transport.renderMessage(message)
	if err != nil {
		t.Fatalf("renderMessage: %v", err)
	}
	for range 20 {
		again, err := transport.renderMessage(message)
		if err != nil {
			t.Fatalf("renderMessage: %v", err)
		}
		if string(again) != string(first) {
			t.Fatalf("two renderings of one message differ:\n%s\n---\n%s", first, again)
		}
	}
}

// A non-ASCII subject must be RFC 2047 encoded rather than written raw, which is an 8-bit header
// and grounds for rejection.
func TestSMTPTransportEncodesANonASCIISubject(t *testing.T) {
	transport, err := NewSMTPTransport(SMTPConfig{URL: "smtp://mail.example:587", From: "cadre@relay.example"})
	if err != nil {
		t.Fatalf("NewSMTPTransport: %v", err)
	}
	pinned(t, transport)

	rendered, err := transport.renderMessage(Message{To: "u@e.co", Subject: "验证你的邮箱", Text: "link"})
	if err != nil {
		t.Fatalf("renderMessage: %v", err)
	}
	if strings.Contains(string(rendered), "验证你的邮箱") {
		t.Error("the subject was written as raw UTF-8; it must be RFC 2047 encoded")
	}
	if !strings.Contains(string(rendered), "Subject: =?utf-8?") {
		t.Errorf("no encoded-word subject in:\n%s", rendered)
	}
}

// An HTML alternative, with the parts in the order a client reads preference from.
func TestSMTPTransportSendsAMultipartAlternativeWhenHTMLIsSet(t *testing.T) {
	transport, err := NewSMTPTransport(SMTPConfig{URL: "smtp://mail.example:587", From: "cadre@relay.example"})
	if err != nil {
		t.Fatalf("NewSMTPTransport: %v", err)
	}
	pinned(t, transport)

	rendered, err := transport.renderMessage(Message{
		To: "u@e.co", Subject: "s", Text: "plain body", HTML: "<p>rich body</p>",
	})
	if err != nil {
		t.Fatalf("renderMessage: %v", err)
	}
	message := string(rendered)
	if !strings.Contains(message, "Content-Type: multipart/alternative; boundary=") {
		t.Errorf("not a multipart/alternative:\n%s", message)
	}
	plainAt := strings.Index(message, `text/plain; charset="utf-8"`)
	htmlAt := strings.Index(message, `text/html; charset="utf-8"`)
	if plainAt < 0 || htmlAt < 0 {
		t.Fatalf("a part is missing:\n%s", message)
	}
	if plainAt > htmlAt {
		t.Error("the HTML part precedes the text part; multipart/alternative is in increasing " +
			"order of preference, so this shows the fallback to clients that can render HTML")
	}
}

// STARTTLS before AUTH, always. Reversed, the credential goes over the wire in the clear.
//
// The server here advertises AUTH and *not* STARTTLS, which is what makes this observable without
// a certificate: `net/smtp` then refuses to send PLAIN at all, because the connection is neither
// encrypted nor localhost by its definition -- and a transport that had built its own AUTH
// command would have sent it.
func TestSMTPTransportWillNotSendCredentialsOverAnUnencryptedConnection(t *testing.T) {
	server := startFakeSMTP(t, []string{"AUTH PLAIN"}, "")
	// A hostname that is not 127.0.0.1/localhost, resolved to the listener through the address:
	// `net/smtp`'s localhost exemption is the reason the loopback URL would *pass*.
	address := server.listener.Addr().(*net.TCPAddr)
	transport, err := NewSMTPTransport(SMTPConfig{
		URL:  fmt.Sprintf("smtp://user:hunter2@%s:%d", "mail.test.invalid", address.Port),
		From: "cadre@relay.example",
	})
	if err != nil {
		t.Fatalf("NewSMTPTransport: %v", err)
	}
	pinned(t, transport)
	// Point the dial at the listener while keeping the non-local hostname for the auth decision.
	transport.addr = address.String()

	err = transport.Send(context.Background(), Message{To: "u@e.co", Subject: "s", Text: "t"})
	if err == nil {
		t.Fatal("the send succeeded, so a password was offered over an unencrypted connection")
	}
	if !strings.Contains(err.Error(), "unencrypted") {
		t.Errorf("error is %v, want net/smtp's refusal to send an unencrypted password", err)
	}
	commands, _ := server.transcript(t)
	for _, command := range commands {
		if strings.HasPrefix(strings.ToUpper(command), "AUTH") {
			t.Fatalf("an AUTH command reached an unencrypted server: %q", commands)
		}
	}
}

// The failure that must never be reported as a delivery: the server takes the message and then
// refuses it at the terminating dot.
func TestSMTPTransportReportsARejectedRecipient(t *testing.T) {
	server := startFakeSMTP(t, nil, "RCPT TO")
	transport, err := NewSMTPTransport(SMTPConfig{URL: server.url("", ""), From: "cadre@relay.example"})
	if err != nil {
		t.Fatalf("NewSMTPTransport: %v", err)
	}
	pinned(t, transport)

	err = transport.Send(context.Background(), Message{To: "nobody@example.com", Subject: "s", Text: "t"})
	if err == nil {
		t.Fatal("a rejected recipient was reported as a successful send")
	}
	if !strings.Contains(err.Error(), "nobody@example.com") {
		t.Errorf("error %v does not name the rejected recipient, which is the one thing an "+
			"operator can act on", err)
	}
}

// A server that accepts the connection and then says nothing. Without a deadline this hangs a
// request goroutine forever, because `net/smtp` sets none.
func TestSMTPTransportGivesUpOnASilentServer(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		// Never greets, never closes.
		<-time.After(30 * time.Second)
		_ = conn.Close()
	}()

	transport, err := NewSMTPTransport(SMTPConfig{
		URL: "smtp://" + listener.Addr().String(), From: "cadre@relay.example", Timeout: 300 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewSMTPTransport: %v", err)
	}

	started := time.Now()
	if err := transport.Send(context.Background(), Message{To: "u@e.co", Subject: "s", Text: "t"}); err == nil {
		t.Fatal("a silent server was reported as a successful send")
	}
	if elapsed := time.Since(started); elapsed > 10*time.Second {
		t.Errorf("the send took %s to give up; the configured bound was 300ms", elapsed)
	}
}

// The caller's context is the other bound, and it must win when it is the shorter one.
func TestSMTPTransportHonoursACancelledContext(t *testing.T) {
	server := startFakeSMTP(t, nil, "")
	transport, err := NewSMTPTransport(SMTPConfig{URL: server.url("", ""), From: "cadre@relay.example"})
	if err != nil {
		t.Fatalf("NewSMTPTransport: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	if err := transport.Send(ctx, Message{To: "u@e.co", Subject: "s", Text: "t"}); err == nil {
		t.Fatal("a send on a cancelled context succeeded")
	} else if !errors.Is(err, context.Canceled) {
		t.Errorf("error is %v, want one wrapping context.Canceled", err)
	}
}

func TestSMTPTransportClosesAnOpenConnectionOnCancellation(t *testing.T) {
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	if err := listener.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}
	transport, err := NewSMTPTransport(SMTPConfig{
		URL: "smtp://" + listener.Addr().String(), From: "cadre@relay.example",
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sent := make(chan error, 1)
	go func() {
		sent <- transport.Send(ctx, Message{To: "u@e.co", Subject: "s", Text: "t"})
	}()
	conn, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(conn, "220 relay.example ESMTP\r\n"); err != nil {
		t.Fatal(err)
	}
	line, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil || !strings.HasPrefix(line, "EHLO ") {
		t.Fatalf("SMTP greeting command = %q, err = %v", line, err)
	}
	cancel()
	select {
	case err := <-sent:
		if err == nil {
			t.Fatal("cancelled send succeeded")
		}
	case <-time.After(time.Second):
		t.Fatal("cancellation did not interrupt the SMTP reply read")
	}
}

// Construction-time validation, because this is built at boot and a typo must fail there rather
// than at the first registration.
func TestNewSMTPTransportRejectsAnUnusableConfiguration(t *testing.T) {
	for name, config := range map[string]SMTPConfig{
		"a scheme that is not smtp": {URL: "https://mail.example", From: "a@b.co"},
		"no host":                   {URL: "smtp:mail", From: "a@b.co"},
		"an unparseable from":       {URL: "smtp://mail.example:587", From: "not an address"},
	} {
		if _, err := NewSMTPTransport(config); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
}

// The default ports, which decide whether a URL with no port reaches the submission port or the
// implicit-TLS one.
func TestNewSMTPTransportDefaultsThePortByScheme(t *testing.T) {
	for url, want := range map[string]string{
		"smtp://mail.example":       "mail.example:587",
		"smtps://mail.example":      "mail.example:465",
		"smtp://mail.example:2525":  "mail.example:2525",
		"smtps://mail.example:2465": "mail.example:2465",
	} {
		transport, err := NewSMTPTransport(SMTPConfig{URL: url, From: "a@b.co"})
		if err != nil {
			t.Fatalf("NewSMTPTransport(%q): %v", url, err)
		}
		if transport.addr != want {
			t.Errorf("%q dials %q, want %q", url, transport.addr, want)
		}
	}
}

// Both types satisfy the interface the routes hold, which is the whole point of there being two.
var (
	_ Transport = (*ConsoleTransport)(nil)
	_ Transport = (*SMTPTransport)(nil)
)

func containsPrefix(lines []string, prefix string) bool {
	for _, line := range lines {
		if strings.HasPrefix(line, prefix) {
			return true
		}
	}
	return false
}

// Header injection through the one value a stranger controls.
//
// `To` is an address somebody typed into a registration form. `internal/config` never sees it and
// the route's zod-equivalent validation refuses a newline -- but "another layer checks it" is the
// reasoning that puts a `Bcc:` in somebody's verification mail, so the renderer refuses it too.
//
// Refused rather than sanitised: stripping the break turns
// `victim@example.com<CRLF>Bcc: attacker@example.com` into one nonsense address, which the server
// rejects at RCPT and an operator then has to decode from an SMTP error. Nothing legitimate is
// lost -- an address with a newline in it is not an address.
func TestSMTPTransportRefusesARecipientCarryingALineBreak(t *testing.T) {
	transport, err := NewSMTPTransport(SMTPConfig{URL: "smtp://mail.example:587", From: "cadre@relay.example"})
	if err != nil {
		t.Fatalf("NewSMTPTransport: %v", err)
	}
	pinned(t, transport)

	for name, recipient := range map[string]string{
		"CRLF":    "victim@example.com\r\nBcc: attacker@example.com",
		"bare LF": "victim@example.com\nBcc: attacker@example.com",
		"bare CR": "victim@example.com\rBcc: attacker@example.com",
	} {
		rendered, err := transport.renderMessage(Message{To: recipient, Subject: "s", Text: "t"})
		if !errors.Is(err, ErrHeaderInjection) {
			t.Errorf("%s: error is %v, want ErrHeaderInjection", name, err)
		}
		if len(rendered) != 0 {
			t.Errorf("%s: a message was rendered despite the refusal:\n%s", name, rendered)
		}
	}
}

// The subject reaches the same check and is *not* refused, because RFC 2047 encoding has already
// neutralised it: a break inside an encoded word is `=0D=0A`, which decodes back into the subject
// text and can never start a header. Measured rather than assumed -- the first version of this
// test expected a refusal and the encoder had already made it unnecessary.
//
// The property asserted is therefore the one that matters either way: no injected header line.
func TestSMTPTransportCannotBeMadeToWriteAnExtraHeaderThroughTheSubject(t *testing.T) {
	transport, err := NewSMTPTransport(SMTPConfig{URL: "smtp://mail.example:587", From: "cadre@relay.example"})
	if err != nil {
		t.Fatalf("NewSMTPTransport: %v", err)
	}
	pinned(t, transport)

	rendered, err := transport.renderMessage(Message{
		To: "u@e.co", Subject: "s\r\nBcc: attacker@example.com", Text: "t",
	})
	if err != nil {
		t.Fatalf("renderMessage: %v", err)
	}
	headers, _, found := strings.Cut(string(rendered), CRLF+CRLF)
	if !found {
		t.Fatalf("no header/body separator:\n%s", rendered)
	}
	for _, line := range strings.Split(headers, CRLF) {
		if strings.HasPrefix(strings.ToLower(line), "bcc:") {
			t.Errorf("an injected header line reached the message:\n%s", headers)
		}
	}
	if !strings.Contains(headers, "Subject: =?utf-8?q?") {
		t.Errorf("the subject was not encoded, so the break was written raw:\n%s", headers)
	}
}

// The body is not a header and must not be refused for containing newlines -- a multi-line mail is
// the ordinary case, and quoted-printable plus dot-stuffing is what makes it safe.
func TestSMTPTransportAcceptsAMultiLineBody(t *testing.T) {
	transport, err := NewSMTPTransport(SMTPConfig{URL: "smtp://mail.example:587", From: "cadre@relay.example"})
	if err != nil {
		t.Fatalf("NewSMTPTransport: %v", err)
	}
	pinned(t, transport)

	rendered, err := transport.renderMessage(Message{
		To: "u@e.co", Subject: "s", Text: "first line\n.second line starting with a dot\nthird",
	})
	if err != nil {
		t.Fatalf("a multi-line body was refused: %v", err)
	}
	_, body, _ := strings.Cut(string(rendered), CRLF+CRLF)
	decoded, err := io.ReadAll(quotedprintable.NewReader(strings.NewReader(body)))
	if err != nil {
		t.Fatalf("the body is not decodable quoted-printable: %v", err)
	}
	if !strings.Contains(string(decoded), ".second line starting with a dot") {
		t.Errorf("the body lost a line:\n%s", decoded)
	}
}

// The rejection that is easiest to report as a success: the server accepts DATA, reads the whole
// message, and refuses it at the terminating dot.
//
// SMTP's verdict on a message arrives as the response to the `.`, which `textproto.DotWriter`
// delivers as the error from `Close`. A client that writes the body, closes, and returns nil has
// told its caller the mail was sent when the server said the opposite -- and for a verification
// mail that is a user waiting for a link that was refused.
func TestSMTPTransportReportsAMessageRefusedAtTheTerminatingDot(t *testing.T) {
	server := startFakeSMTPServer(t, nil, "", true)
	transport, err := NewSMTPTransport(SMTPConfig{URL: server.url("", ""), From: "cadre@relay.example"})
	if err != nil {
		t.Fatalf("NewSMTPTransport: %v", err)
	}
	pinned(t, transport)

	if err := transport.Send(context.Background(), Message{To: "u@e.co", Subject: "s", Text: "t"}); err == nil {
		t.Fatal("a message the server refused was reported as a successful send")
	}
}

// Credentials configured, and a server that offers no AUTH at all.
//
// Found by review. The first version skipped authentication when the extension was absent and
// sent the message anyway, which is the shape of misconfiguration that looks healthy: a
// deployment believes it authenticates to its mail server and does not, and nothing says so
// until somebody reads a header. Refusing is the only answer that is true -- and it is a *send*
// failure rather than a boot failure, because whether a server offers AUTH is not knowable until
// the EHLO.
func TestSMTPTransportRefusesToSendWhenAuthIsConfiguredAndUnavailable(t *testing.T) {
	server := startFakeSMTP(t, []string{"8BITMIME", "SIZE 10240000"}, "")
	transport, err := NewSMTPTransport(SMTPConfig{URL: server.url("user", "hunter2"), From: "cadre@relay.example"})
	if err != nil {
		t.Fatalf("NewSMTPTransport: %v", err)
	}
	pinned(t, transport)

	err = transport.Send(context.Background(), Message{To: "u@e.co", Subject: "s", Text: "t"})
	if err == nil {
		t.Fatal("the message was sent unauthenticated through a server that offers no AUTH, " +
			"while the configuration says it authenticates")
	}
	if !strings.Contains(err.Error(), "AUTH") {
		t.Errorf("error is %v, want one naming the missing AUTH extension", err)
	}
	if strings.Contains(err.Error(), "hunter2") {
		t.Errorf("the SMTP password is in an error that reaches a log: %v", err)
	}
	commands, body := server.transcript(t)
	if body != "" {
		t.Errorf("a message body was delivered despite the refusal:\n%s", body)
	}
	for _, command := range commands {
		if strings.HasPrefix(strings.ToUpper(command), "MAIL FROM") {
			t.Errorf("the conversation reached MAIL FROM after the refusal: %q", commands)
		}
	}
}
