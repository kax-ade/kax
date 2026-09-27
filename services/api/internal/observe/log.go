package observe

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"log/slog"
	"net"
	"strings"
)

// Settings is the observability configuration both binaries read from the environment.
type Settings struct {
	// Level is the minimum level logged. CADRE_LOG_LEVEL: debug, info (default), warn, error.
	Level slog.Level
	// MetricsAddr is the internal listener for /metrics and /ready. CADRE_METRICS_ADDR; empty
	// serves neither there (the public /ready is unaffected). See Serve.
	MetricsAddr string
}

// LoadSettings reads Settings. An unparseable value is an error rather than a default, matching
// the configuration loaders: a typo in a log level should stop the boot, not silently log at info.
func LoadSettings(getenv func(string) string) (Settings, error) {
	settings := Settings{Level: slog.LevelInfo, MetricsAddr: strings.TrimSpace(getenv("CADRE_METRICS_ADDR"))}
	if raw := strings.TrimSpace(getenv("CADRE_LOG_LEVEL")); raw != "" {
		if err := settings.Level.UnmarshalText([]byte(raw)); err != nil {
			return Settings{}, fmt.Errorf("CADRE_LOG_LEVEL=%q is not a level (debug, info, warn, error)", raw)
		}
	}
	if settings.MetricsAddr != "" {
		if _, _, err := net.SplitHostPort(settings.MetricsAddr); err != nil {
			return Settings{}, fmt.Errorf("CADRE_METRICS_ADDR=%q is not host:port (e.g. :9464)", settings.MetricsAddr)
		}
	}
	return settings, nil
}

// NewLogger is the one logger configuration a binary hands every subsystem: JSON, one object per
// line, to w, with `service` on every record and `request_id` on every record whose context
// carries one.
//
// No timestamp is removed: unlike the old prefix logger, a JSON line is usually shipped somewhere
// that does not stamp it, and `time` is what an operator searches by when a tester says "14:02".
func NewLogger(w io.Writer, service string, level slog.Leveler) *slog.Logger {
	handler := slog.NewJSONHandler(w, &slog.HandlerOptions{Level: level})
	return slog.New(contextHandler{handler}).With("service", service)
}

// StdLogger adapts a structured logger to the *log.Logger a few call sites still take (the startup
// line's Printf, the console mail transport). Each Printf becomes one JSON record at level.
func StdLogger(logger *slog.Logger, level slog.Level) *log.Logger {
	return slog.NewLogLogger(logger.Handler(), level)
}

// contextHandler adds the request id from the record's context. It wraps rather than replaces so
// the JSON encoding, level filtering and attribute groups stay the standard library's.
type contextHandler struct{ slog.Handler }

func (h contextHandler) Handle(ctx context.Context, record slog.Record) error {
	if id := RequestID(ctx); id != "" {
		record.AddAttrs(slog.String("request_id", id))
	}
	return h.Handler.Handle(ctx, record)
}

func (h contextHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	return contextHandler{h.Handler.WithAttrs(attrs)}
}

func (h contextHandler) WithGroup(name string) slog.Handler {
	return contextHandler{h.Handler.WithGroup(name)}
}

// HashID is how a principal id appears in a log line: the first 12 hex digits of
// SHA-256("cadre-principal:" + id). Recomputable by an operator who has the id --
//
//	printf 'cadre-principal:%s' "$USER_ID" | sha256sum | cut -c1-12
//
// -- and opaque to someone who has only the log. Not a secret-keyed hash on purpose: the point is
// searchability without putting account identifiers in a log shipped to a third party, and a key
// would make the operator's own search depend on a secret. Empty in, empty out.
func HashID(id string) string {
	if id == "" {
		return ""
	}
	sum := sha256.Sum256([]byte("cadre-principal:" + id))
	return hex.EncodeToString(sum[:6])
}
